/**
 * Per-session configuration: the `config` block of the session header.
 *
 * It is the highest-precedence configuration layer (user -> project -> session) for MCP servers,
 * extensions, and the session's runtime options. `mcpServers` uses the `mcp.json` shape; a session
 * entry without `command`, `url`, or `type` overrides only `enabled`, `exposure`, and `toolExposure`
 * of the entry below it (user or project), like a project override of a global server.
 *
 * The block comes from session files, which are wire input: `normalizeSessionConfig` coerces it to
 * the declared shape on read and keeps unknown fields so they round-trip through file rewrites.
 */

import { readFileSync } from "node:fs";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { stripBom } from "../utils/text.ts";
import { applyMcpServerConfigPatch, type McpServerConfigPatch } from "./mcp-servers.ts";

/** Session-layer `mcpServers` entries as written in the header: `mcp.json` entries, unvalidated. */
export type SessionMcpServers = Record<string, unknown>;

export interface SessionExtensionsConfig {
	/** Extra extension files or directories, resolved against the session working directory. */
	paths?: string[];
	/** Extensions to skip: a built-in's name (such as `mcp`), or an extension path as written or resolved. */
	disabled?: string[];
}

/** Session options persisted in the header, so resume and fork restore the session's scope. */
export interface SessionOptionsConfig {
	model?: string;
	thinkingLevel?: ThinkingLevel;
	tools?: string[];
	excludeTools?: string[];
	noTools?: "all" | "builtin";
}

/** Orchestration policy: how this session spawns children, and who may drive this one. */
export interface SessionOrchestratorConfig {
	/** Send attention events of one's children to this session's conversation. Default: true. */
	notify?: boolean;
	/** Wake this session's model with a short prompt when a child needs attention. Default: false. */
	autoWake?: boolean;
	/** Spawn budget for this session's children. Default: 8. */
	maxChildren?: number;
	/** Session config template merged into every child spawn. */
	spawnScope?: SessionConfig;
	/** Whether children of this session may spawn sessions themselves. Default: false. */
	childrenCanSpawn?: boolean;
	/** Owner session ids allowed to drive this session besides its owner. */
	allowDrive?: string[];
}

export interface SessionConfig {
	/** Session-layer `mcpServers`, overriding user and project entries by name. */
	mcpServers?: SessionMcpServers;
	/** Whether the `codemode` tool activates when `codemode` servers connect. Overrides lower layers. */
	autoEnableCodemode?: boolean;
	extensions?: SessionExtensionsConfig;
	options?: SessionOptionsConfig;
	orchestrator?: SessionOrchestratorConfig;
	/**
	 * False until the user confirms the config of a session file that arrived from elsewhere
	 * (`/import`); unconfirmed config is not applied. Absent counts as confirmed: locally created
	 * sessions are trusted, and imports mark their config unconfirmed explicitly.
	 */
	trusted?: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function coerceStringArray(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	return value.filter((item): item is string => typeof item === "string");
}

/**
 * Coerce one wire `config` block to `SessionConfig`: declared fields with the wrong type are
 * dropped, unknown fields are kept for round-tripping. Returns undefined when `raw` is not an object.
 */
export function normalizeSessionConfig(raw: unknown): SessionConfig | undefined {
	if (!isRecord(raw)) return undefined;
	const config: Record<string, unknown> = { ...raw };

	if (config.mcpServers !== undefined && !isRecord(config.mcpServers)) delete config.mcpServers;
	if (config.autoEnableCodemode !== undefined && typeof config.autoEnableCodemode !== "boolean") {
		delete config.autoEnableCodemode;
	}
	if (config.trusted !== undefined && typeof config.trusted !== "boolean") delete config.trusted;

	if (config.extensions !== undefined) {
		if (!isRecord(config.extensions)) {
			delete config.extensions;
		} else {
			const extensions: Record<string, unknown> = { ...config.extensions };
			for (const key of ["paths", "disabled"]) {
				if (extensions[key] === undefined) continue;
				const coerced = coerceStringArray(extensions[key]);
				if (coerced === undefined) delete extensions[key];
				else extensions[key] = coerced;
			}
			config.extensions = extensions;
		}
	}

	if (config.options !== undefined) {
		if (!isRecord(config.options)) {
			delete config.options;
		} else {
			const options: Record<string, unknown> = { ...config.options };
			for (const key of ["model", "thinkingLevel"]) {
				if (options[key] !== undefined && typeof options[key] !== "string") delete options[key];
			}
			for (const key of ["tools", "excludeTools"]) {
				if (options[key] === undefined) continue;
				const coerced = coerceStringArray(options[key]);
				if (coerced === undefined) delete options[key];
				else options[key] = coerced;
			}
			if (options.noTools !== undefined && options.noTools !== "all" && options.noTools !== "builtin") {
				delete options.noTools;
			}
			config.options = options;
		}
	}

	if (config.orchestrator !== undefined) {
		if (!isRecord(config.orchestrator)) {
			delete config.orchestrator;
		} else {
			const orchestrator: Record<string, unknown> = { ...config.orchestrator };
			for (const key of ["notify", "autoWake", "childrenCanSpawn"]) {
				if (orchestrator[key] !== undefined && typeof orchestrator[key] !== "boolean") delete orchestrator[key];
			}
			if (orchestrator.maxChildren !== undefined && typeof orchestrator.maxChildren !== "number") {
				delete orchestrator.maxChildren;
			}
			const allowDrive = coerceStringArray(orchestrator.allowDrive);
			if (allowDrive === undefined) delete orchestrator.allowDrive;
			else orchestrator.allowDrive = allowDrive;
			if (orchestrator.spawnScope !== undefined) {
				const scope = normalizeSessionConfig(orchestrator.spawnScope);
				if (scope === undefined) delete orchestrator.spawnScope;
				else orchestrator.spawnScope = scope;
			}
			config.orchestrator = orchestrator as SessionOrchestratorConfig;
		}
	}

	// The cast holds: the declared fields were coerced above, and unknown fields keep their wire shape.
	return config as SessionConfig;
}

/**
 * Patch one session-layer `mcpServers` entry with the semantics of `updateMcpServerConfig`: `enabled:
 * true` and `exposure: "codemode"` are the defaults and remove the key. With `override`, a missing
 * entry becomes an override-only entry; without it, a missing entry throws. Returns the new config.
 */
export function patchSessionMcpServerConfig(
	config: SessionConfig | undefined,
	name: string,
	patch: McpServerConfigPatch,
	options: { override?: boolean } = {},
): SessionConfig {
	const servers: SessionMcpServers = { ...(config?.mcpServers ?? {}) };
	let entry = servers[name];
	if (entry === undefined && options.override) {
		entry = {};
		servers[name] = entry;
	}
	if (!isRecord(entry)) throw new Error(`Session config does not define MCP server "${name}"`);
	const server = { ...entry };
	servers[name] = server;
	applyMcpServerConfigPatch(server, patch);
	return { ...config, mcpServers: servers };
}

/**
 * Merge one `mcp.json`-shaped file's `mcpServers` into the config layer, replacing entries by name.
 * Throws when the file is unreadable or has the wrong shape.
 */
export function mergeMcpConfigFile(config: SessionConfig | undefined, filePath: string): SessionConfig {
	let parsed: unknown;
	try {
		parsed = JSON.parse(stripBom(readFileSync(filePath, "utf8")));
	} catch (error) {
		throw new Error(`${filePath}: ${error instanceof Error ? error.message : String(error)}`);
	}
	if (!isRecord(parsed) || (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers))) {
		throw new Error(`${filePath}: expected an object with an "mcpServers" object`);
	}
	const servers = isRecord(parsed.mcpServers) ? parsed.mcpServers : {};
	return { ...config, mcpServers: { ...(config?.mcpServers ?? {}), ...servers } };
}

/** Add extension paths to the config layer as written, keeping existing entries and deduplicating. */
export function mergeSessionExtensionPaths(config: SessionConfig | undefined, paths: readonly string[]): SessionConfig {
	const merged = [...(config?.extensions?.paths ?? [])];
	for (const path of paths) {
		if (!merged.includes(path)) merged.push(path);
	}
	return { ...config, extensions: { ...config?.extensions, paths: merged } };
}

/**
 * Merge a spawn scope under a spawn's own config: the overlay wins per key, `mcpServers` merge by
 * name, and `extensions` lists concatenate. Returns either when the other is absent.
 */
export function mergeSessionConfigs(
	base: SessionConfig | undefined,
	overlay: SessionConfig | undefined,
): SessionConfig | undefined {
	if (!base) return overlay;
	if (!overlay) return base;
	const extensions =
		base.extensions || overlay.extensions
			? {
					paths: [...new Set([...(base.extensions?.paths ?? []), ...(overlay.extensions?.paths ?? [])])],
					disabled: [...new Set([...(base.extensions?.disabled ?? []), ...(overlay.extensions?.disabled ?? [])])],
				}
			: undefined;
	return {
		...base,
		...overlay,
		...(base.mcpServers || overlay.mcpServers ? { mcpServers: { ...base.mcpServers, ...overlay.mcpServers } } : {}),
		...(extensions ? { extensions } : {}),
		options: overlay.options ? { ...base.options, ...overlay.options } : base.options,
		orchestrator: overlay.orchestrator ? { ...base.orchestrator, ...overlay.orchestrator } : base.orchestrator,
	};
}

/**
 * Mark a foreign session's config unconfirmed (`trusted: false`), so it is not applied until the user
 * applies it with `/session-config`. A config that carries its own `trusted` value is returned as is.
 */
export function markSessionConfigUnconfirmed(config: SessionConfig | undefined): SessionConfig | undefined {
	if (!config || config.trusted !== undefined) return config;
	return { ...config, trusted: false };
}

/** The session's options to apply, or undefined while its config is unconfirmed (`trusted: false`). */
export function getApplicableSessionOptions(config: SessionConfig | undefined): SessionOptionsConfig | undefined {
	return config && config.trusted !== false ? config.options : undefined;
}
