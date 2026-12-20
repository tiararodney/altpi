/**
 * Session orchestration tools: observe, drive, and spawn the process's other sessions through
 * `ctx.sessions`. Every tool stays out of the model's loadout until enabled (`defaultActive: false`):
 * enable them with `--tools +sessions_...` or the `defaultTools` setting. This first increment reads
 * session state; the driving and spawning tools follow.
 */

import { Type } from "typebox";
import type { AgentToolResult, ExtensionAPI, ExtensionToolContext } from "../../core/extensions/types.ts";
import { createCustomMessage } from "../../core/messages.ts";
import { mergeSessionConfigs, type SessionConfig } from "../../core/session-config.ts";
import type { HostEvent, HostedSessionInfo, SessionHostFacade } from "../../core/session-host.ts";
import { shortSessionId } from "../../core/session-host.ts";

function requireSessions(ctx: ExtensionToolContext): SessionHostFacade {
	if (!ctx.sessions) throw new Error("This session runs without a session host (single-session mode).");
	return ctx.sessions;
}

/** A session may drive the sessions it owns; `allowDrive` on the target widens that. */
function requireOwned(ctx: ExtensionToolContext, sessions: SessionHostFacade, sessionId: string): HostedSessionInfo {
	const info = sessions.get(sessionId);
	if (!info) throw new Error(`No session "${sessionId}".`);
	const self = ctx.sessionManager.getSessionId();
	if (info.owner?.sessionId === self) return info;
	if (sessions.configOf(sessionId)?.orchestrator?.allowDrive?.includes(self)) return info;
	throw new Error(`Session "${sessionId}" is not owned by this session.`);
}

function text(value: string): AgentToolResult {
	return { content: [{ type: "text", text: value }], details: {} };
}

function formatInfo(info: HostedSessionInfo): string {
	const parts: string[] = [info.status];
	if (info.owner) parts.push(`owner=${info.owner.name ?? info.owner.sessionId}`);
	if (info.identity) parts.push(`identity=${info.identity}`);
	if (info.orphaned) parts.push("orphaned");
	if (info.unreadCount > 0) parts.push(`unread=${info.unreadCount}`);
	return `${info.id} "${info.name ?? ""}" ${parts.join(" ")} cwd=${info.cwd}`;
}

function formatEvent(event: HostEvent): string {
	if (event.kind === "status_changed") return `${event.sessionId} status ${event.from} -> ${event.to}`;
	if (event.kind === "attention") return `${event.sessionId} attention ${event.reason}`;
	return `${event.sessionId} ${event.event.type}`;
}

export default function sessionsExtension(pi: ExtensionAPI): void {
	// Event ring for `sessions_wait`: a bounded log with absolute sequence numbers. Cursors are
	// sequence numbers per calling session. The push (below) advances the owner's cursor past an
	// injected event, so injection and sessions_wait never double-report it.
	const events: Array<{ seq: number; event: HostEvent }> = [];
	let eventSeq = 0;
	const waitCursors = new Map<string, number>();

	// The push: attention events of owned sessions become a custom message in this session's
	// conversation, like any other message.
	pi.on("session_start", (_event, ctx) => {
		const sessions = ctx.sessions;
		if (!sessions) return;
		const selfId = ctx.sessionManager.getSessionId();
		sessions.subscribe((event) => {
			if (event.kind === "session_event") return;
			const seq = ++eventSeq;
			events.push({ seq, event });
			if (events.length > 2048) events.shift();
			if (event.kind !== "attention" || event.sessionId === selfId) return;
			const info = sessions.get(event.sessionId);
			if (info?.owner?.sessionId !== selfId) return;
			if (sessions.configOf(event.sessionId)?.orchestrator?.notify === false) return;
			waitCursors.set(selfId, seq);
			// `autoWake` turns the notification into the wake: while this session is idle, the pushed
			// message starts a turn so the model sees it without polling.
			const autoWake = ctx.sessionManager.getSessionConfig()?.orchestrator?.autoWake === true;
			pi.sendMessage(
				createCustomMessage(
					"sessions",
					`${info.name ?? shortSessionId(info.id)} (${info.status}): ${event.reason}`,
					true,
					{ sessionId: event.sessionId, reason: event.reason },
					new Date().toISOString(),
				),
				{ triggerTurn: autoWake && ctx.isIdle() },
			);
		});
	});
	pi.registerTool({
		name: "sessions_list",
		label: "List sessions",
		description:
			"List the sessions running in this pi process with their status (starting, running, idle, attention, error), owner, identity, and unread counts.",
		parameters: Type.Object({}),
		exposure: "direct",
		defaultActive: false,
		execute: async (_toolCallId, _params, _signal, _onUpdate, ctx) => {
			const sessions = requireSessions(ctx).list();
			if (sessions.length === 0) return text("No sessions.");
			return text(sessions.map(formatInfo).join("\n"));
		},
	});

	pi.registerTool({
		name: "sessions_status",
		label: "Session status",
		description:
			"Show one session's status, owner, identity, and unread counts, or all of them when no session id is given.",
		parameters: Type.Object({
			sessionId: Type.Optional(Type.String({ description: "Session id from sessions_list" })),
		}),
		exposure: "direct",
		defaultActive: false,
		execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
			const sessions = requireSessions(ctx);
			if (params.sessionId === undefined) {
				const all = sessions.list();
				return text(all.length === 0 ? "No sessions." : all.map(formatInfo).join("\n"));
			}
			const info = sessions.get(params.sessionId);
			if (!info) return text(`No session "${params.sessionId}".`);
			const lines = [formatInfo(info), ...sessions.read(params.sessionId, 5)];
			return text(lines.join("\n"));
		},
	});

	pi.registerTool({
		name: "sessions_read",
		label: "Read session transcript",
		description: "Read the tail of another session's transcript as plain role: text lines, newest last.",
		parameters: Type.Object({
			sessionId: Type.String({ description: "Session id from sessions_list" }),
			limit: Type.Optional(Type.Number({ description: "Lines to return, newest last (default 20)" })),
		}),
		exposure: "direct",
		defaultActive: false,
		execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
			const sessions = requireSessions(ctx);
			if (!sessions.get(params.sessionId)) return text(`No session "${params.sessionId}".`);
			const lines = sessions.read(params.sessionId, params.limit);
			return text(lines.length === 0 ? "(no messages)" : lines.join("\n"));
		},
	});

	pi.registerTool({
		name: "sessions_spawn",
		label: "Spawn session",
		description:
			"Create (or acquire by identity) a session owned by this session and start it working. Scoping (tools, MCP servers, extensions, model) goes in sessionConfig, which is this session's config layer for the child.",
		parameters: Type.Object({
			prompt: Type.Optional(Type.String({ description: "First message; the child starts working on it" })),
			identity: Type.Optional(
				Type.String({ description: "Stable identity like user:bob; get-or-create, unique per host" }),
			),
			cwd: Type.Optional(Type.String({ description: "Working directory (default: this session's)" })),
			sessionConfig: Type.Optional(
				Type.Unknown({ description: "Session config block: mcpServers, extensions, options (tools, model, ...)" }),
			),
			notify: Type.Optional(
				Type.Boolean({ description: "Send this session's attention events to you (default true)" }),
			),
		}),
		exposure: "direct",
		defaultActive: false,
		execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
			const sessions = requireSessions(ctx);
			const selfId = ctx.sessionManager.getSessionId();
			const policy = ctx.sessionManager.getSessionConfig()?.orchestrator;
			// A child may spawn only when its owner's policy grants it.
			const parentId = ctx.sessionManager.getHeader()?.owner?.sessionId;
			if (parentId !== undefined && sessions.configOf(parentId)?.orchestrator?.childrenCanSpawn !== true) {
				throw new Error("This session may not spawn sessions; its owner's childrenCanSpawn is off.");
			}
			const children = sessions.list().filter((info) => info.owner?.sessionId === selfId).length;
			const maxChildren = policy?.maxChildren ?? 8;
			if (children >= maxChildren) {
				throw new Error(
					`Spawn budget reached (${children}/${maxChildren}). Close a session or raise config.orchestrator.maxChildren.`,
				);
			}
			// Tool arguments are wire input; normalizeSessionConfig checks the block at the trust boundary.
			const base = params.sessionConfig as SessionConfig | undefined;
			const withNotify: SessionConfig | undefined =
				params.notify === undefined
					? base
					: { ...base, orchestrator: { ...base?.orchestrator, notify: params.notify } };
			const info = await sessions.acquire({
				identity: params.identity,
				cwd: params.cwd,
				sessionConfig: mergeSessionConfigs(policy?.spawnScope, withNotify),
			});
			if (params.prompt) await sessions.send(info.id, params.prompt);
			return text(`Spawned ${formatInfo(info)}${params.prompt ? "\nStarted with the prompt." : ""}`);
		},
	});

	pi.registerTool({
		name: "sessions_send",
		label: "Send to session",
		description: "Queue a prompt in a session this session owns. Queuing while it works steers or follows it.",
		parameters: Type.Object({
			sessionId: Type.String({ description: "Session id from sessions_list" }),
			prompt: Type.String({ description: "Prompt to run in the session" }),
		}),
		exposure: "direct",
		defaultActive: false,
		execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
			const sessions = requireSessions(ctx);
			requireOwned(ctx, sessions, params.sessionId);
			await sessions.send(params.sessionId, params.prompt);
			return text(`Queued in ${params.sessionId}.`);
		},
	});

	pi.registerTool({
		name: "sessions_abort",
		label: "Abort session turn",
		description: "Abort the current turn of a session this session owns. The session keeps running.",
		parameters: Type.Object({ sessionId: Type.String({ description: "Session id from sessions_list" }) }),
		exposure: "direct",
		defaultActive: false,
		execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
			const sessions = requireSessions(ctx);
			requireOwned(ctx, sessions, params.sessionId);
			await sessions.abort(params.sessionId);
			return text(`Aborted ${params.sessionId}.`);
		},
	});

	pi.registerTool({
		name: "sessions_close",
		label: "Close session",
		description:
			"Close a session this session owns: it stops running with the normal teardown. Its session file stays.",
		parameters: Type.Object({ sessionId: Type.String({ description: "Session id from sessions_list" }) }),
		exposure: "direct",
		defaultActive: false,
		execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
			const sessions = requireSessions(ctx);
			requireOwned(ctx, sessions, params.sessionId);
			await sessions.close(params.sessionId);
			return text(`Closed ${params.sessionId}.`);
		},
	});

	pi.registerTool({
		name: "sessions_wait",
		label: "Wait for session events",
		description:
			"Long-poll for status changes and attention events of the given sessions (default: all except this one) since the previous wait. Returns when something happens or the timeout expires. Attention events already pushed into your conversation are not returned again.",
		parameters: Type.Object({
			sessionIds: Type.Optional(
				Type.Array(Type.String({ description: "Session ids to watch (default: all except this one)" })),
			),
			timeoutSeconds: Type.Optional(Type.Number({ description: "Timeout in seconds (default 30, max 300)" })),
		}),
		exposure: "direct",
		defaultActive: false,
		execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
			const sessions = requireSessions(ctx);
			const caller = ctx.sessionManager.getSessionId();
			const from = waitCursors.get(caller) ?? eventSeq;
			const timeoutMs = Math.min(Math.max(params.timeoutSeconds ?? 30, 1), 300) * 1000;
			const matching = () =>
				events.filter(
					({ seq, event }) =>
						seq > from &&
						event.sessionId !== caller &&
						(!params.sessionIds || params.sessionIds.includes(event.sessionId)),
				);
			let unsubscribe = (): void => {};
			let timer: NodeJS.Timeout | undefined;
			const hits = await new Promise<Array<{ seq: number; event: HostEvent }>>((resolve) => {
				const cleanup = (): void => {
					clearTimeout(timer);
					unsubscribe();
				};
				const check = (): void => {
					const found = matching();
					if (found.length > 0) {
						cleanup();
						resolve(found);
					}
				};
				timer = setTimeout(() => {
					cleanup();
					resolve(matching());
				}, timeoutMs);
				signal?.addEventListener(
					"abort",
					() => {
						cleanup();
						resolve(matching());
					},
					{ once: true },
				);
				unsubscribe = sessions.subscribe(check);
				check();
			});
			if (hits.length > 0) waitCursors.set(caller, hits[hits.length - 1].seq);
			if (hits.length === 0) return text("No events (timeout).");
			return text(hits.map(({ event }) => formatEvent(event)).join("\n"));
		},
	});
}
