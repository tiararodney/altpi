/**
 * Session orchestration tools: observe, drive, and spawn the process's other sessions through
 * `ctx.sessions`. Every tool stays out of the model's loadout until enabled (`defaultActive: false`):
 * enable them with `--tools +sessions_...` or the `defaultTools` setting. This first increment reads
 * session state; the driving and spawning tools follow.
 */

import { Type } from "typebox";
import type { AgentToolResult, ExtensionAPI, ExtensionToolContext } from "../../core/extensions/types.ts";
import type { HostedSessionInfo, SessionHostFacade } from "../../core/session-host.ts";

function requireSessions(ctx: ExtensionToolContext): SessionHostFacade {
	if (!ctx.sessions) throw new Error("This session runs without a session host (single-session mode).");
	return ctx.sessions;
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

export default function sessionsExtension(pi: ExtensionAPI): void {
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
}
