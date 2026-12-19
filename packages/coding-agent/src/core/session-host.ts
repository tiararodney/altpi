/**
 * SessionHost: owns concurrent sessions in one process.
 *
 * One `AgentSessionRuntime` per hosted session keeps each session's services, extension runner, and
 * MCP connections isolated, which is what per-session config (see `SessionConfig`) scopes. Switching
 * the UI between sessions rebinds it to another hosted session; nothing is torn down. `close()` and
 * `shutdown()` dispose one or all sessions with the normal teardown (abort, `session_shutdown`,
 * dispose). The owner that closes leaves its children running, flagged `orphaned`.
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import { resolvePath } from "../utils/paths.ts";
import type { AgentSessionEvent, PromptOptions } from "./agent-session.ts";
import {
	type AgentSessionRuntime,
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionRuntime,
	type RuntimeSessionOptions,
} from "./agent-session-runtime.ts";
import type { SessionStartEvent } from "./extensions/index.ts";
import type { SessionConfig } from "./session-config.ts";
import { SessionManager, type SessionOwner } from "./session-manager.ts";
import { getResourcePathKey } from "./source-info.ts";

export type HostedSessionStatus = "starting" | "running" | "idle" | "attention" | "error";

/**
 * Why a session needs the user or its owner: it settled after a turn ("finished, your move"), a
 * confirmation or input prompt is pending, its owner closed, or it failed to start.
 */
export type AttentionReason = "settled" | "prompt" | "orphaned" | "failed";

export type HostEvent =
	| { sessionId: string; kind: "status_changed"; from: HostedSessionStatus; to: HostedSessionStatus }
	| { sessionId: string; kind: "attention"; reason: AttentionReason }
	| { sessionId: string; kind: "session_event"; event: AgentSessionEvent };

export interface HostedSessionInfo {
	id: string;
	sessionFile?: string;
	cwd: string;
	name?: string;
	status: HostedSessionStatus;
	/** The session that spawned this one. Absent means the user owns it. */
	owner?: SessionOwner;
	orphaned: boolean;
	unreadCount: number;
}

export interface HostedSession {
	readonly id: string;
	/** The session's runtime. Throws while the session is still starting. */
	readonly runtime: AgentSessionRuntime;
	/** Snapshot for lists and UIs. */
	info(): HostedSessionInfo;
	prompt(text: string, options?: PromptOptions): Promise<void>;
	abort(): Promise<void>;
	/** Reset `unreadCount` and clear `attention` back to `idle`. */
	acknowledge(): void;
	/** Flag the session as needing attention, e.g. for a pending confirmation prompt. */
	attention(reason: AttentionReason): void;
}

/** Inputs for `SessionHost.create()`: a new session file with its config and owner seeded. */
export interface SpawnOptions {
	cwd?: string;
	sessionDir?: string;
	sessionConfig?: SessionConfig;
	parentSession?: string;
	owner?: SessionOwner;
	sessionId?: string;
	model?: Model<any>;
	thinkingLevel?: ThinkingLevel;
	tools?: string[];
	excludeTools?: string[];
	noTools?: "all" | "builtin";
}

export interface OpenOptions {
	sessionDir?: string;
	cwdOverride?: string;
}

/**
 * The session host surface extension contexts see as `ctx.sessions`: spawn, drive, and observe the
 * process's sessions without reaching into core internals. `create()` attributes new sessions to
 * the bound session as their owner.
 */
export interface SessionHostFacade {
	/** Create a session owned by the bound session, and return its snapshot. */
	create(options?: Omit<SpawnOptions, "owner">): Promise<HostedSessionInfo>;
	send(sessionId: string, text: string, options?: PromptOptions): Promise<void>;
	abort(sessionId: string): Promise<void>;
	close(sessionId: string): Promise<void>;
	list(): HostedSessionInfo[];
	get(sessionId: string): HostedSessionInfo | undefined;
	subscribe(listener: (event: HostEvent) => void): () => void;
}

export interface SessionHostOptions {
	agentDir: string;
	/** Creates the runtime (services and AgentSession) for one hosted session. */
	createRuntime: CreateAgentSessionRuntimeFactory;
}

export class SessionHost {
	private readonly agentDir: string;
	private readonly createRuntime: CreateAgentSessionRuntimeFactory;
	private readonly sessions = new Map<string, HostedSessionImpl>();
	private readonly idsByFile = new Map<string, string>();
	private readonly listeners = new Set<(event: HostEvent) => void>();
	private activeId: string | undefined;

	constructor(options: SessionHostOptions) {
		this.agentDir = resolvePath(options.agentDir);
		this.createRuntime = options.createRuntime;
	}

	/** Create a new hosted session. The session file is written with its first conversation entry. */
	async create(options: SpawnOptions = {}): Promise<HostedSession> {
		const cwd = resolvePath(options.cwd ?? process.cwd());
		const sessionManager = SessionManager.create(cwd, options.sessionDir, {
			id: options.sessionId,
			parentSession: options.parentSession,
			config: options.sessionConfig,
			owner: options.owner,
		});
		return this.spawn(sessionManager, {
			sessionStartEvent: { type: "session_start", reason: "new", previousSessionFile: options.parentSession },
			sessionOptions: {
				model: options.model,
				thinkingLevel: options.thinkingLevel,
				tools: options.tools,
				excludeTools: options.excludeTools,
				noTools: options.noTools,
			},
		});
	}

	/**
	 * Open a session file as a hosted session, or return the existing hosted session when the file
	 * is already hosted: one runtime per session file keeps it single-writer.
	 */
	async open(sessionPath: string, options: OpenOptions = {}): Promise<HostedSession> {
		const resolved = resolvePath(sessionPath);
		const existingId = this.idsByFile.get(getResourcePathKey(resolved));
		if (existingId) {
			const existing = this.sessions.get(existingId);
			if (existing) return existing;
		}
		const sessionManager = SessionManager.open(resolved, options.sessionDir, options.cwdOverride);
		return this.spawn(sessionManager, { sessionStartEvent: { type: "session_start", reason: "resume" } });
	}

	/** Close one session with the normal teardown. Its children keep running, flagged `orphaned`. */
	async close(id: string): Promise<void> {
		const entry = this.sessions.get(id);
		if (!entry) return;
		this.sessions.delete(id);
		const file = entry.info().sessionFile;
		if (file && this.idsByFile.get(getResourcePathKey(file)) === id) this.idsByFile.delete(getResourcePathKey(file));
		if (this.activeId === id) this.activeId = undefined;
		await entry.dispose();
		for (const other of this.sessions.values()) {
			if (other.info().owner?.sessionId === id) other.markOrphaned();
		}
	}

	/** Close every hosted session. */
	async shutdown(): Promise<void> {
		await Promise.all([...this.sessions.keys()].map((id) => this.close(id)));
	}

	list(): HostedSessionInfo[] {
		return [...this.sessions.values()].map((entry) => entry.info());
	}

	get(id: string): HostedSession | undefined {
		return this.sessions.get(id);
	}

	/** The foreground session for the attached UI. Switching counts as seeing its output. */
	switchTo(id: string): void {
		this.activeId = id;
		this.sessions.get(id)?.acknowledge();
	}

	active(): HostedSession | undefined {
		return this.activeId ? this.sessions.get(this.activeId) : undefined;
	}

	subscribe(listener: (event: HostEvent) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	isActive(id: string): boolean {
		return this.activeId === id;
	}

	/**
	 * The facade extensions of one hosted session see as `ctx.sessions`: `create()` attributes new
	 * sessions to it as their owner.
	 */
	facadeFor(sessionId: string): SessionHostFacade {
		return {
			create: async (options = {}) => {
				const session = await this.create({
					...options,
					owner: { kind: "session", sessionId, name: this.sessions.get(sessionId)?.info().name },
				});
				return session.info();
			},
			send: (id, text, options) => this.mustGet(id).prompt(text, options),
			abort: (id) => this.mustGet(id).abort(),
			close: (id) => this.close(id),
			list: () => this.list(),
			get: (id) => this.get(id)?.info(),
			subscribe: (listener) => this.subscribe(listener),
		};
	}

	private mustGet(id: string): HostedSession {
		const entry = this.sessions.get(id);
		if (!entry) throw new Error(`No hosted session "${id}".`);
		return entry;
	}

	emit(event: HostEvent): void {
		for (const listener of this.listeners) listener(event);
	}

	private async spawn(
		sessionManager: SessionManager,
		options: { sessionStartEvent?: SessionStartEvent; sessionOptions?: RuntimeSessionOptions },
	): Promise<HostedSession> {
		const id = sessionManager.getSessionId();
		const entry = new HostedSessionImpl(this, id, sessionManager);
		this.sessions.set(id, entry);
		const file = sessionManager.getSessionFile();
		if (file) this.idsByFile.set(getResourcePathKey(file), id);
		try {
			const runtime = await createAgentSessionRuntime(this.createRuntime, {
				cwd: sessionManager.getCwd(),
				agentDir: this.agentDir,
				sessionManager,
				sessionStartEvent: options.sessionStartEvent,
				sessionOptions: options.sessionOptions,
			});
			entry.attach(runtime);
		} catch (error) {
			entry.fail(error);
			throw error;
		}
		return entry;
	}
}

class HostedSessionImpl implements HostedSession {
	readonly id: string;
	private readonly host: SessionHost;
	private readonly sessionManager: SessionManager;
	private _runtime: AgentSessionRuntime | undefined;
	private unsubscribe?: () => void;
	private disposed = false;
	private _status: HostedSessionStatus = "starting";
	private _orphaned = false;
	private _unread = 0;

	constructor(host: SessionHost, id: string, sessionManager: SessionManager) {
		this.host = host;
		this.id = id;
		this.sessionManager = sessionManager;
	}

	get runtime(): AgentSessionRuntime {
		if (!this._runtime) throw new Error(`Session ${this.id} is still starting.`);
		return this._runtime;
	}

	info(): HostedSessionInfo {
		return {
			id: this.id,
			sessionFile: this.sessionManager.getSessionFile(),
			cwd: this.sessionManager.getCwd(),
			name: this.sessionManager.getSessionName(),
			status: this._status,
			owner: this.sessionManager.getHeader()?.owner,
			orphaned: this._orphaned,
			unreadCount: this._unread,
		};
	}

	async prompt(text: string, options?: PromptOptions): Promise<void> {
		// A new prompt acknowledges what the last turn left behind; `turn_start` takes over from there.
		if (this._status === "attention") this.setStatus("idle");
		await this.runtime.session.prompt(text, options);
	}

	async abort(): Promise<void> {
		await this.runtime.session.abort();
	}

	acknowledge(): void {
		this._unread = 0;
		if (this._status === "attention") this.setStatus("idle");
	}

	attention(reason: AttentionReason): void {
		this.setStatus("attention");
		this.host.emit({ sessionId: this.id, kind: "attention", reason });
	}

	markOrphaned(): void {
		this._orphaned = true;
		this.attention("orphaned");
	}

	attach(runtime: AgentSessionRuntime): void {
		if (this.disposed) {
			// Closed while starting; the runtime arrived after its entry was torn down.
			void runtime.dispose();
			return;
		}
		this._runtime = runtime;
		this.unsubscribe = runtime.session.subscribe(this.handleEvent);
		runtime.session.bindSessions(this.host.facadeFor(this.id));
		this.setStatus("idle");
	}

	fail(error: unknown): void {
		this.setStatus("error");
		this.host.emit({ sessionId: this.id, kind: "attention", reason: "failed" });
		void error;
	}

	async dispose(): Promise<void> {
		this.unsubscribe?.();
		this.unsubscribe = undefined;
		this.disposed = true;
		if (this._runtime) await this._runtime.dispose();
	}

	private readonly handleEvent = (event: AgentSessionEvent): void => {
		if (event.type === "turn_start") {
			this.setStatus("running");
		} else if (event.type === "agent_settled") {
			// The turn finished; its owner or the user should look and decide what is next.
			this.attention("settled");
		} else if (event.type === "message_end" && !this.host.isActive(this.id)) {
			this._unread++;
		}
		this.host.emit({ sessionId: this.id, kind: "session_event", event });
	};

	private setStatus(to: HostedSessionStatus): void {
		if (to === this._status) return;
		const from = this._status;
		this._status = to;
		this.host.emit({ sessionId: this.id, kind: "status_changed", from, to });
	}
}
