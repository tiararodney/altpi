import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	getApplicableSessionOptions,
	markSessionConfigUnconfirmed,
	mergeMcpConfigFile,
	mergeSessionConfigs,
	mergeSessionExtensionPaths,
	normalizeSessionConfig,
	patchSessionMcpServerConfig,
	type SessionConfig,
} from "../../src/core/session-config.ts";
import { loadEntriesFromFile, type SessionHeader, SessionManager } from "../../src/core/session-manager.ts";
import { loadMcpConfig } from "../../src/extensions/mcp/config.ts";
import { userMsg } from "../utilities.ts";

describe("session config in the header", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "session-config-test-"));
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("newSession seeds the header config", () => {
		const config: SessionConfig = {
			mcpServers: { docs: { url: "https://example.com/mcp" } },
			options: { tools: ["read"] },
		};
		const session = SessionManager.inMemory(join(tempDir, "project"), { config });
		expect(session.getSessionConfig()).toEqual(config);
	});

	it("setSessionConfig replaces the block and undefined removes it", () => {
		const session = SessionManager.inMemory(join(tempDir, "project"));
		session.setSessionConfig({ autoEnableCodemode: false });
		expect(session.getSessionConfig()).toEqual({ autoEnableCodemode: false });
		session.setSessionConfig(undefined);
		expect(session.getSessionConfig()).toBeUndefined();
		expect(session.getHeader()?.config).toBeUndefined();
	});

	it("keeps the session file uncreated until the first conversation entry, with the config in its header", () => {
		const session = SessionManager.create(tempDir, tempDir);
		session.setSessionConfig({ options: { model: "test/model" } });
		const file = session.getSessionFile();
		expect(file).toBeDefined();
		expect(existsSync(file as string)).toBe(false);

		session.appendMessage(userMsg("hello"));
		expect(existsSync(file as string)).toBe(true);
		const header = loadEntriesFromFile(file as string)[0] as SessionHeader;
		expect(header.config).toEqual({ options: { model: "test/model" } });
	});

	it("setSessionConfig rewrites the persisted file", () => {
		const session = SessionManager.create(tempDir, tempDir);
		session.appendMessage(userMsg("hello"));
		session.setSessionConfig({ mcpServers: { docs: { enabled: false } } });

		const header = loadEntriesFromFile(session.getSessionFile() as string)[0] as SessionHeader;
		expect(header.config).toEqual({ mcpServers: { docs: { enabled: false } } });
		const reopened = SessionManager.open(session.getSessionFile() as string, tempDir);
		expect(reopened.getSessionConfig()).toEqual({ mcpServers: { docs: { enabled: false } } });
	});

	it("forkFrom carries the config to the forked header", () => {
		const config: SessionConfig = { extensions: { paths: ["./ext.ts"], disabled: ["codemode"] } };
		const source = SessionManager.create(tempDir, join(tempDir, "src"));
		source.appendMessage(userMsg("hello"));
		source.setSessionConfig(config);

		const forked = SessionManager.forkFrom(source.getSessionFile() as string, tempDir, join(tempDir, "dst"));
		expect(forked.getSessionConfig()).toEqual(config);
	});

	it("createBranchedSession carries the config to the new header", () => {
		const config: SessionConfig = { autoEnableCodemode: false };
		const session = SessionManager.create(tempDir, tempDir);
		session.appendMessage(userMsg("hello"));
		session.setSessionConfig(config);

		session.createBranchedSession(session.getLeafId() as string);
		expect(session.getSessionConfig()).toEqual(config);
	});

	it("SessionManager.patchMcpServerConfig patches and saves", () => {
		const session = SessionManager.create(tempDir, tempDir);
		session.appendMessage(userMsg("hello"));
		session.patchMcpServerConfig("docs", { enabled: false }, { override: true });

		expect(session.getSessionConfig()).toEqual({ mcpServers: { docs: { enabled: false } } });
		const header = loadEntriesFromFile(session.getSessionFile() as string)[0] as SessionHeader;
		expect(header.config).toEqual({ mcpServers: { docs: { enabled: false } } });
	});
});

describe("patchSessionMcpServerConfig", () => {
	it("throws for a missing entry without override", () => {
		expect(() => patchSessionMcpServerConfig(undefined, "docs", { enabled: false })).toThrow(
			'Session config does not define MCP server "docs"',
		);
	});

	it("creates an override-only entry with override", () => {
		expect(patchSessionMcpServerConfig(undefined, "docs", { enabled: false }, { override: true })).toEqual({
			mcpServers: { docs: { enabled: false } },
		});
	});

	it("removes keys that hold their defaults on a full entry", () => {
		const config: SessionConfig = {
			mcpServers: { docs: { command: "srv", enabled: false, exposure: "direct" } },
		};
		expect(patchSessionMcpServerConfig(config, "docs", { enabled: true, exposure: "codemode" })).toEqual({
			mcpServers: { docs: { command: "srv" } },
		});
	});

	it("keeps default values on an override-only entry", () => {
		const config: SessionConfig = { mcpServers: { docs: { enabled: false } } };
		expect(patchSessionMcpServerConfig(config, "docs", { enabled: true })).toEqual({
			mcpServers: { docs: { enabled: true } },
		});
	});
});

describe("normalizeSessionConfig", () => {
	it("returns undefined for non-objects", () => {
		expect(normalizeSessionConfig("config")).toBeUndefined();
		expect(normalizeSessionConfig(undefined)).toBeUndefined();
		expect(normalizeSessionConfig([1, 2])).toBeUndefined();
	});

	it("drops declared fields with the wrong type and coerces string arrays", () => {
		const raw = {
			mcpServers: "not-a-record",
			autoEnableCodemode: "yes",
			trusted: 1,
			extensions: { paths: ["a", 3], disabled: 7, note: "kept" },
			options: { model: 5, tools: ["read", null], noTools: "everything" },
		};
		expect(normalizeSessionConfig(raw)).toEqual({
			extensions: { paths: ["a"], note: "kept" },
			options: { tools: ["read"] },
		});
	});

	it("coerces the orchestrator policy block and keeps its spawn scope", () => {
		expect(
			normalizeSessionConfig({
				orchestrator: {
					notify: true,
					maxChildren: 4,
					allowDrive: ["a", 2],
					childrenCanSpawn: "yes",
					spawnScope: { options: { tools: ["read"] }, junk: 1 },
				},
			}),
		).toEqual({
			orchestrator: {
				notify: true,
				maxChildren: 4,
				allowDrive: ["a"],
				spawnScope: { options: { tools: ["read"] }, junk: 1 },
			},
		});
	});

	it("keeps unknown fields for round-tripping", () => {
		const raw = { future: { anything: 1 }, options: { model: "test/model" } };
		expect(normalizeSessionConfig(raw)).toEqual(raw);
	});
});

describe("session layer in loadMcpConfig", () => {
	let agentDir: string;
	let cwd: string;
	const sessionFile = "/sessions/project/2026-01-01_test.jsonl";

	beforeEach(() => {
		const root = mkdtempSync(join(tmpdir(), "mcp-session-config-test-"));
		agentDir = join(root, "agent");
		cwd = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(join(cwd, ".pi"), { recursive: true });
	});

	afterEach(() => {
		rmSync(join(agentDir, ".."), { recursive: true, force: true });
	});

	function writeJson(path: string, value: unknown): void {
		writeFileSync(path, JSON.stringify(value));
	}

	it("a session entry replaces the entry below it by name", () => {
		writeJson(join(agentDir, "mcp.json"), { mcpServers: { tools: { command: "srv" } } });
		const { servers, errors } = loadMcpConfig({
			agentDir,
			cwd,
			projectTrusted: true,
			sessionConfig: { mcpServers: { tools: { url: "https://example.com/mcp" } } },
			sessionFile,
		});
		expect(errors).toEqual([]);
		expect(servers).toHaveLength(1);
		expect(servers[0].config).toMatchObject({ url: "https://example.com/mcp" });
		expect(servers[0].scope).toBe("session");
		expect(servers[0].source).toBe(sessionFile);
	});

	it("a session override changes only enabled, exposure, and toolExposure of the entry below", () => {
		writeJson(join(agentDir, "mcp.json"), { mcpServers: { tools: { command: "srv" } } });
		writeJson(join(cwd, ".pi", "mcp.json"), { mcpServers: { tools: { enabled: false } } });
		const { servers, errors } = loadMcpConfig({
			agentDir,
			cwd,
			projectTrusted: true,
			sessionConfig: { mcpServers: { tools: { exposure: "direct" } } },
			sessionFile,
		});
		expect(errors).toEqual([]);
		expect(servers[0].config).toMatchObject({ command: "srv", enabled: false, exposure: "direct" });
		expect(servers[0].scope).toBe("session");
		expect(servers[0].override).toBe(sessionFile);
	});

	it("an untrusted session config is not applied", () => {
		writeJson(join(agentDir, "mcp.json"), { mcpServers: { tools: { command: "srv" } } });
		const { servers } = loadMcpConfig({
			agentDir,
			cwd,
			projectTrusted: true,
			sessionConfig: {
				trusted: false,
				mcpServers: { tools: { enabled: false }, extra: { command: "other" } },
			},
			sessionFile,
		});
		expect(servers).toHaveLength(1);
		expect(servers[0].scope).toBe("global");
		expect(servers[0].config).toMatchObject({ command: "srv" });
	});

	it("the session autoEnableCodemode wins over lower layers", () => {
		writeJson(join(agentDir, "mcp.json"), { autoEnableCodemode: true });
		const loaded = loadMcpConfig({
			agentDir,
			cwd,
			projectTrusted: true,
			sessionConfig: { autoEnableCodemode: false },
		});
		expect(loaded.autoEnableCodemode).toBe(false);
	});

	it("rejects auth in session entries", () => {
		const { servers, errors } = loadMcpConfig({
			agentDir,
			cwd,
			projectTrusted: true,
			sessionConfig: {
				mcpServers: { remote: { url: "https://example.com/mcp", auth: { provider: "p" } } },
			},
			sessionFile,
		});
		expect(servers).toEqual([]);
		expect(errors).toEqual([`${sessionFile}: server "remote": auth is only allowed in the global mcp.json`]);
	});

	it("rejects a session override without a server below it", () => {
		const { errors } = loadMcpConfig({
			agentDir,
			cwd,
			projectTrusted: true,
			sessionConfig: { mcpServers: { ghost: { enabled: false } } },
			sessionFile,
		});
		expect(errors).toEqual([
			`${sessionFile}: server "ghost" needs "command" or "url", or a user or project server to override`,
		]);
	});

	it("rejects a session entry whose namespace clashes with a lower-layer server", () => {
		writeJson(join(agentDir, "mcp.json"), { mcpServers: { "my-tools": { command: "srv" } } });
		const { errors } = loadMcpConfig({
			agentDir,
			cwd,
			projectTrusted: true,
			sessionConfig: { mcpServers: { my_tools: { command: "other" } } },
			sessionFile,
		});
		expect(errors).toEqual([`${sessionFile}: server "my_tools" conflicts with "my-tools"`]);
	});
});

describe("merge helpers for session config", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "session-config-merge-"));
	});

	afterEach(() => {
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("mergeMcpConfigFile replaces entries by name and keeps the rest", () => {
		writeFileSync(
			join(tempDir, "mcp.json"),
			JSON.stringify({ mcpServers: { a: { command: "x" }, b: { url: "https://b" } } }),
		);
		const config = mergeMcpConfigFile(
			{ mcpServers: { b: { command: "old" }, c: { command: "c" } } },
			join(tempDir, "mcp.json"),
		);
		expect(config.mcpServers).toEqual({
			a: { command: "x" },
			b: { url: "https://b" },
			c: { command: "c" },
		});
	});

	it("mergeMcpConfigFile throws on the wrong shape", () => {
		writeFileSync(join(tempDir, "bad.json"), JSON.stringify({ mcpServers: [] }));
		expect(() => mergeMcpConfigFile(undefined, join(tempDir, "bad.json"))).toThrow("expected an object");
	});

	it("mergeMcpConfigFile throws on an unreadable file", () => {
		expect(() => mergeMcpConfigFile(undefined, join(tempDir, "missing.json"))).toThrow("missing.json");
	});

	it("mergeSessionExtensionPaths appends as written and deduplicates", () => {
		const config = mergeSessionExtensionPaths({ extensions: { paths: ["./a.ts"] } }, ["./b.ts", "./a.ts"]);
		expect(config.extensions).toEqual({ paths: ["./a.ts", "./b.ts"] });
	});

	it("markSessionConfigUnconfirmed marks only configs without a trusted value", () => {
		expect(markSessionConfigUnconfirmed(undefined)).toBeUndefined();
		expect(markSessionConfigUnconfirmed({ autoEnableCodemode: false })).toEqual({
			autoEnableCodemode: false,
			trusted: false,
		});
		const confirmed = { mcpServers: {}, trusted: true };
		expect(markSessionConfigUnconfirmed(confirmed)).toBe(confirmed);
		const unconfirmed = { mcpServers: {}, trusted: false };
		expect(markSessionConfigUnconfirmed(unconfirmed)).toBe(unconfirmed);
	});

	it("mergeSessionConfigs layers a spawn scope under the spawn's config", () => {
		const base: SessionConfig = {
			mcpServers: { a: { command: "x" }, b: { command: "y" } },
			extensions: { paths: ["./scope.ts"], disabled: ["codemode"] },
			options: { tools: ["read"], model: "p/base" },
			orchestrator: { maxChildren: 2 },
		};
		const overlay: SessionConfig = {
			mcpServers: { b: { url: "https://b" } },
			extensions: { paths: ["./own.ts"] },
			options: { tools: ["bash"] },
		};
		expect(mergeSessionConfigs(base, overlay)).toEqual({
			mcpServers: { a: { command: "x" }, b: { url: "https://b" } },
			extensions: { paths: ["./scope.ts", "./own.ts"], disabled: ["codemode"] },
			options: { tools: ["bash"], model: "p/base" },
			orchestrator: { maxChildren: 2 },
		});
		expect(mergeSessionConfigs(undefined, overlay)).toBe(overlay);
		expect(mergeSessionConfigs(base, undefined)).toBe(base);
	});

	it("getApplicableSessionOptions skips unconfirmed configs", () => {
		expect(getApplicableSessionOptions(undefined)).toBeUndefined();
		expect(getApplicableSessionOptions({ options: { tools: ["read"] } })).toEqual({ tools: ["read"] });
		expect(getApplicableSessionOptions({ trusted: false, options: { tools: ["read"] } })).toBeUndefined();
	});
});
