/**
 * `/session-config`: shows the session's configuration layer (the session header's `config` block)
 * and applies a foreign session's unconfirmed config. MCP entries are edited with `/mcp`, which
 * saves session-scope changes to the same block.
 */

import type { ExtensionAPI, ExtensionCommandContext } from "../../core/extensions/types.ts";
import type { SessionConfig } from "../../core/session-config.ts";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** One line per item of a raw `mcpServers` entry: where it connects, then its settings. */
function describeServerEntry(entry: unknown): string {
	if (!isRecord(entry)) return "invalid entry";
	const target =
		typeof entry.url === "string"
			? entry.url
			: typeof entry.command === "string"
				? [entry.command, ...(Array.isArray(entry.args) ? entry.args.map(String) : [])].join(" ")
				: "override of a lower layer";
	const parts = [target];
	if (entry.enabled === false) parts.push("disabled");
	if (typeof entry.exposure === "string") parts.push(entry.exposure);
	return parts.join(" · ");
}

/** The config block as a short listing for dialogs and notifications. */
export function describeSessionConfig(config: SessionConfig): string {
	const lines: string[] = [];
	const servers = Object.entries(config.mcpServers ?? {});
	if (servers.length > 0) {
		lines.push("MCP servers:");
		for (const [name, entry] of servers) lines.push(`  ${name}: ${describeServerEntry(entry)}`);
	}
	const extensions = config.extensions;
	if (extensions?.paths?.length) lines.push(`Extension paths: ${extensions.paths.join(", ")}`);
	if (extensions?.disabled?.length) lines.push(`Disabled extensions: ${extensions.disabled.join(", ")}`);
	const options = config.options;
	if (options) {
		const parts = Object.entries(options).map(
			([key, value]) => `${key}=${Array.isArray(value) ? value.join(",") : String(value)}`,
		);
		if (parts.length > 0) lines.push(`Options: ${parts.join(" ")}`);
	}
	if (lines.length === 0) lines.push("(empty)");
	return lines.join("\n");
}

const USAGE = "Usage: /session-config [apply]";

async function applySessionConfig(ctx: ExtensionCommandContext, config: SessionConfig, summary: string): Promise<void> {
	ctx.sessionManager.setSessionConfig({ ...config, trusted: true });
	ctx.ui.notify(`${summary}\n\nSession configuration applied; reloading resources.`, "info");
	await ctx.reload();
}

export default function sessionConfigExtension(pi: ExtensionAPI): void {
	pi.registerCommand("session-config", {
		description: "Show and manage this session's configuration layer (MCP servers, extensions, options)",
		handler: async (args, ctx) => {
			if (args.trim() !== "" && args.trim() !== "apply") {
				ctx.ui.notify(USAGE, "warning");
				return;
			}
			const config = ctx.sessionManager.getSessionConfig();
			if (!config) {
				ctx.ui.notify(
					"This session has no configuration layer. Create one with --session-mcp-config or --session-extensions, or change MCP settings with /mcp.",
					"info",
				);
				return;
			}
			const summary = describeSessionConfig(config);
			if (config.trusted === false) {
				if (args.trim() === "apply") {
					await applySessionConfig(ctx, config, summary);
					return;
				}
				if (ctx.hasUI && ctx.mode === "tui") {
					const confirmed = await ctx.ui.confirm(
						"Apply session configuration",
						`${summary}\n\nThis session file arrived from another source. Apply its configuration to this session?`,
					);
					if (confirmed) await applySessionConfig(ctx, config, summary);
					else ctx.ui.notify("Session configuration left unconfirmed; it is not applied.", "info");
					return;
				}
				ctx.ui.notify(
					`${summary}\n\nNot applied: the session file arrived from another source. Run /session-config apply to apply it.`,
					"warning",
				);
				return;
			}
			ctx.ui.notify(
				`${summary}\n\nEdit MCP entries with /mcp. Everything else lives in the config block of the session header.`,
				"info",
			);
		},
	});
}
