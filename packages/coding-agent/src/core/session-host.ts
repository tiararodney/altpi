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
import type { ProjectTrustContext, SessionStartEvent } from "./extensions/index.ts";
import type { SessionConfig } from "./session-config.ts";
import { SessionManager, type SessionOwner } from "./session-manager.ts";
import { getResourcePathKey } from "./source-info.ts";

export type HostedSessionStatus = "starting" | "running" | "idle" | "attention" | "error";

/**
 * Short display id: the id's tail. Session ids are uuidv7 (time-ordered), so heads collide for
 * sessions created in the same instant while tails stay unique.
 */
export function shortSessionId(id: string): string {
	return id.slice(-8);
}

/**
 * Why a session needs the user or its owner: it settled after a turn ("finished, your move"), a
 * confirmation or input prompt is pending, its owner closed, or it failed to start.
 */
export type AttentionReason = "settled" | "prompt" | "notice" | "orphaned" | "failed";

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
	/** Stable identity of who this session is, e.g. `user:bob@host-a`. */
	identity?: string;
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
	/** Transcript tail as plain `role: text` lines, newest last. */
	read(limit?: number): string[];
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
	/** Stable identity of who the session is, e.g. `user:bob@host-a`. Unique per host process. */
	identity?: string;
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
	/** The session of an identity (running, else its file, else a new one), owned by the bound session. */
	acquire(options?: Omit<SpawnOptions, "owner">): Promise<HostedSessionInfo>;
	send(sessionId: string, text: string, options?: PromptOptions): Promise<void>;
	abort(sessionId: string): Promise<void>;
	close(sessionId: string): Promise<void>;
	list(): HostedSessionInfo[];
	get(sessionId: string): HostedSessionInfo | undefined;
	/** The session's config layer (normalized), for policy checks like `config.orchestrator`. */
	configOf(sessionId: string): SessionConfig | undefined;
	/** Transcript tail as plain `role: text` lines, newest last. */
	read(sessionId: string, limit?: number): string[];
	subscribe(listener: (event: HostEvent) => void): () => void;
}

export interface SessionHostOptions {
	agentDir: string;
	/** Creates the runtime (services and AgentSession) for one hosted session. */
	createRuntime: CreateAgentSessionRuntimeFactory;
	/** Project trust prompt for spawned sessions, from the app that owns the UI. */
	projectTrustContextFactory?: (cwd: string) => ProjectTrustContext;
	/**
	 * Where a session whose stored cwd is missing continues (the app's current cwd). Default:
	 * `process.cwd()`.
	 */
	currentCwd?: () => string;
}

export class SessionHost {
	private readonly agentDir: string;
	private readonly createRuntime: CreateAgentSessionRuntimeFactory;
	private projectTrustContextFactory: ((cwd: string) => ProjectTrustContext) | undefined;
	private currentCwd: () => string;
	private readonly sessions = new Map<string, HostedSessionImpl>();
	private readonly idsByFile = new Map<string, string>();
	private readonly idsByIdentity = new Map<string, string>();
	private readonly listeners = new Set<(event: HostEvent) => void>();
	private activeId: string | undefined;

	constructor(options: SessionHostOptions) {
		this.agentDir = resolvePath(options.agentDir);
		this.createRuntime = options.createRuntime;
		this.projectTrustContextFactory = options.projectTrustContextFactory;
		this.currentCwd = options.currentCwd ?? (() => process.cwd());
	}

	/** Set the project trust prompt for spawned sessions, from the app that owns the UI. */
	setProjectTrustContextFactory(factory: (cwd: string) => ProjectTrustContext): void {
		this.projectTrustContextFactory = factory;
	}

	/** Set where a session whose stored cwd is missing continues, from the app that owns the UI. */
	setCurrentCwd(currentCwd: () => string): void {
		this.currentCwd = currentCwd;
	}

	/**
	 * Register an existing runtime as a hosted session, for a session the app started before the
	 * host existed (the startup session). Closing it later disposes the runtime.
	 */
	adopt(runtime: AgentSessionRuntime): HostedSession {
		// A wrapper-internal replacement (/fork, /import) left an entry of this runtime stale; the
		// session it knew is gone (its session_shutdown fired), so drop it before registering.
		for (const entry of [...this.sessions.values()]) {
			if (entry.servesRuntime(runtime)) this.unregister(entry);
		}
		const id = runtime.session.sessionManager.getSessionId();
		const existing = this.sessions.get(id);
		if (existing) return existing;
		const entry = this.register(runtime.session.sessionManager);
		entry.attach(runtime);
		return entry;
	}

	/**
	 * Create a new hosted session. The session file is written with its first conversation entry.
	 * Throws when `options.identity` is already running or exists as a session file: identities are
	 * unique, use `acquire()` for get-or-create.
	 */
	async create(options: SpawnOptions = {}): Promise<HostedSession> {
		if (options.identity !== undefined) this.assertIdentityFree(options.identity, options);
		const cwd = resolvePath(options.cwd ?? process.cwd());
		const sessionManager = SessionManager.create(cwd, options.sessionDir, {
			id: options.sessionId,
			parentSession: options.parentSession,
			config: options.sessionConfig,
			owner: options.owner,
			identity: options.identity,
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

	/**
	 * The session of an identity: the running one, else its session file, else a new session. This is
	 * the "one session per user" primitive for deployments that key sessions by identity.
	 */
	async acquire(options: SpawnOptions = {}): Promise<HostedSession> {
		const identity = options.identity;
		if (identity !== undefined) {
			const running = this.findByIdentity(identity);
			if (running) return running;
			const cwd = resolvePath(options.cwd ?? process.cwd());
			const file = SessionManager.findByIdentity(cwd, identity, options.sessionDir);
			if (file) return this.open(file, { sessionDir: options.sessionDir });
		}
		return this.create(options);
	}

	/** The running session with this identity, if any. */
	findByIdentity(identity: string): HostedSession | undefined {
		const id = this.idsByIdentity.get(identity);
		return id ? this.sessions.get(id) : undefined;
	}

	/** Close one session with the normal teardown. Its children keep running, flagged `orphaned`. */
	async close(id: string): Promise<void> {
		const entry = this.sessions.get(id);
		if (!entry) return;
		this.unregister(entry);
		await entry.dispose();
		for (const other of this.sessions.values()) {
			if (other.info().owner?.sessionId === id) other.markOrphaned();
		}
	}

	private unregister(entry: HostedSessionImpl): void {
		this.sessions.delete(entry.id);
		const file = entry.info().sessionFile;
		if (file && this.idsByFile.get(getResourcePathKey(file)) === entry.id)
			this.idsByFile.delete(getResourcePathKey(file));
		const identity = entry.info().identity;
		if (identity && this.idsByIdentity.get(identity) === entry.id) this.idsByIdentity.delete(identity);
		if (this.activeId === entry.id) this.activeId = undefined;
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
		const owner = (): SessionOwner => ({
			kind: "session",
			sessionId,
			name: this.sessions.get(sessionId)?.info().name,
		});
		return {
			create: async (options = {}) => (await this.create({ ...options, owner: owner() })).info(),
			acquire: async (options = {}) => (await this.acquire({ ...options, owner: owner() })).info(),
			send: (id, text, options) => this.mustGet(id).prompt(text, options),
			abort: (id) => this.mustGet(id).abort(),
			close: (id) => this.close(id),
			list: () => this.list(),
			get: (id) => this.get(id)?.info(),
			configOf: (id) => this.mustGet(id).runtime.session.sessionManager.getSessionConfig(),
			read: (id, limit) => this.mustGet(id).read(limit),
			subscribe: (listener) => this.subscribe(listener),
		};
	}

	private mustGet(id: string): HostedSession {
		const entry = this.sessions.get(id);
		if (!entry) throw new Error(`No hosted session "${id}".`);
		return entry;
	}

	private assertIdentityFree(identity: string, options: { cwd?: string; sessionDir?: string }): void {
		if (this.idsByIdentity.has(identity)) {
			throw new Error(`A session with identity "${identity}" is already running; use acquire().`);
		}
		const file = SessionManager.findByIdentity(
			resolvePath(options.cwd ?? process.cwd()),
			identity,
			options.sessionDir,
		);
		if (file) {
			throw new Error(`A session with identity "${identity}" already exists at ${file}; use acquire().`);
		}
	}

	emit(event: HostEvent): void {
		for (const listener of this.listeners) listener(event);
	}

	private async spawn(
		sessionManager: SessionManager,
		options: { sessionStartEvent?: SessionStartEvent; sessionOptions?: RuntimeSessionOptions },
	): Promise<HostedSession> {
		const entry = this.register(sessionManager);
		try {
			const runtime = await createAgentSessionRuntime(this.createRuntime, {
				cwd: sessionManager.getCwd(),
				currentCwd: this.currentCwd(),
				agentDir: this.agentDir,
				sessionManager,
				sessionStartEvent: options.sessionStartEvent,
				sessionOptions: options.sessionOptions,
				projectTrustContext: this.projectTrustContextFactory?.(sessionManager.getCwd()),
			});
			entry.attach(runtime);
		} catch (error) {
			entry.fail(error);
			// A failed spawn leaves no live session; drop it so its file and identity stay acquirable.
			this.unregister(entry);
			throw error;
		}
		return entry;
	}

	private register(sessionManager: SessionManager): HostedSessionImpl {
		const id = sessionManager.getSessionId();
		const entry = new HostedSessionImpl(this, id, sessionManager);
		this.sessions.set(id, entry);
		const identity = sessionManager.getHeader()?.identity;
		if (identity) this.idsByIdentity.set(identity, id);
		const file = sessionManager.getSessionFile();
		if (file) this.idsByFile.set(getResourcePathKey(file), id);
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

	/** Whether this entry still wraps the given runtime. */
	servesRuntime(runtime: AgentSessionRuntime): boolean {
		return this._runtime === runtime;
	}

	info(): HostedSessionInfo {
		return {
			id: this.id,
			sessionFile: this.sessionManager.getSessionFile(),
			cwd: this.sessionManager.getCwd(),
			name: this.sessionManager.getSessionName(),
			status: this._status,
			owner: this.sessionManager.getHeader()?.owner,
			identity: this.sessionManager.getHeader()?.identity,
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

	read(limit = 20): string[] {
		const lines: string[] = [];
		for (const entry of this.sessionManager.getEntries()) {
			if (entry.type !== "message") continue;
			const message = entry.message;
			if (message.role !== "user" && message.role !== "assistant") continue;
			const content = message.content;
			const text =
				typeof content === "string"
					? content
					: content
							.filter((block) => block.type === "text")
							.map((block) => block.text)
							.join(" ");
			lines.push(`${message.role}: ${text}`);
		}
		return lines.slice(-limit);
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
		// An adopted session may already be mid-turn when the host registers it.
		this.setStatus(runtime.session.isIdle ? "idle" : "running");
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
