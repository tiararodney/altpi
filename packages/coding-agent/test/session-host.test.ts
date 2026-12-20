import { existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, registerFauxProvider } from "@earendil-works/pi-ai/compat";
import { afterEach, describe, expect, it } from "vitest";
import {
	type CreateAgentSessionRuntimeFactory,
	createAgentSessionFromServices,
	createAgentSessionRuntime,
	createAgentSessionServices,
	type RuntimeSessionOptions,
} from "../src/core/agent-session-runtime.ts";
import { AuthStorage } from "../src/core/auth-storage.ts";
import type { SessionStartEvent } from "../src/core/extensions/index.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import type { SessionConfig } from "../src/core/session-config.ts";
import { type HostEvent, SessionHost } from "../src/core/session-host.ts";
import { SessionManager, type SessionOwner } from "../src/core/session-manager.ts";

describe("SessionHost", () => {
	const cleanups: Array<() => Promise<void> | void> = [];

	afterEach(async () => {
		while (cleanups.length > 0) {
			await cleanups.pop()?.();
		}
	});

	async function createHost() {
		const tempDir = join(tmpdir(), `pi-session-host-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		const sessionDir = join(tempDir, "sessions");
		mkdirSync(sessionDir, { recursive: true });

		const faux = registerFauxProvider();
		faux.setResponses(Array.from({ length: 12 }, (_, index) => fauxAssistantMessage(`reply-${index}`)));

		const authStorage = AuthStorage.inMemory();
		await authStorage.modify(faux.getModel().provider, async () => ({ type: "api_key", key: "faux-key" }));
		const modelRuntime = await ModelRuntime.create({
			credentials: authStorage,
			modelsPath: join(tempDir, "models.json"),
		});
		const model = faux.getModel();
		modelRuntime.registerProvider(model.provider, {
			baseUrl: model.baseUrl,
			api: model.api,
			models: [
				{
					id: model.id,
					name: model.name,
					api: model.api,
					reasoning: model.reasoning,
					input: model.input,
					cost: model.cost,
					contextWindow: model.contextWindow,
					maxTokens: model.maxTokens,
					baseUrl: model.baseUrl,
				},
			],
		});

		const factoryCalls: Array<{ sessionOptions?: RuntimeSessionOptions; sessionStartEvent?: SessionStartEvent }> = [];
		const createRuntime: CreateAgentSessionRuntimeFactory = async ({
			cwd,
			sessionManager,
			sessionStartEvent,
			sessionOptions,
		}) => {
			factoryCalls.push({ sessionOptions, sessionStartEvent });
			const services = await createAgentSessionServices({
				agentDir: tempDir,
				modelRuntime,
				cwd,
				resourceLoaderOptions: {
					sessionConfig: sessionManager.getSessionConfig(),
					extensionFactories: [],
					noSkills: true,
					noPromptTemplates: true,
					noThemes: true,
				},
			});
			return {
				...(await createAgentSessionFromServices({
					services,
					sessionManager,
					sessionStartEvent,
					model: sessionOptions?.model ?? faux.getModel(),
					thinkingLevel: sessionOptions?.thinkingLevel,
					tools: sessionOptions?.tools,
					excludeTools: sessionOptions?.excludeTools,
					noTools: sessionOptions?.noTools,
				})),
				services,
				diagnostics: services.diagnostics,
			};
		};
		const host = new SessionHost({ agentDir: tempDir, createRuntime });

		cleanups.push(async () => {
			await host.shutdown();
			faux.unregister();
			if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
		});

		return { host, faux, tempDir, sessionDir, factoryCalls, createRuntime };
	}

	it("spawns a session with its config and owner in the header, and passes spawn options to the factory", async () => {
		const { host, sessionDir, factoryCalls } = await createHost();
		const config: SessionConfig = {
			mcpServers: { docs: { url: "https://example.com/mcp" } },
			options: { tools: ["read"] },
		};
		const owner: SessionOwner = { kind: "session", sessionId: "parent-1", name: "Parent" };

		const session = await host.create({ sessionDir, sessionId: "child-1", sessionConfig: config, owner });
		await session.runtime.session.bindExtensions({});

		expect(session.info().owner).toEqual(owner);
		expect(session.runtime.session.sessionManager.getSessionConfig()).toEqual(config);
		expect(factoryCalls[0]?.sessionStartEvent).toEqual({
			type: "session_start",
			reason: "new",
			previousSessionFile: undefined,
		});

		const spawned = await host.create({ sessionDir, tools: ["read"], noTools: "builtin" });
		await spawned.runtime.session.bindExtensions({});
		expect(factoryCalls[1]?.sessionOptions).toEqual({
			model: undefined,
			thinkingLevel: undefined,
			tools: ["read"],
			excludeTools: undefined,
			noTools: "builtin",
		});
	});

	it("tracks status through a turn and multiplexes events with the session id", async () => {
		const { host, sessionDir } = await createHost();
		const session = await host.create({ sessionDir });
		await session.runtime.session.bindExtensions({});
		expect(session.info().status).toBe("idle");

		const statuses: string[] = [];
		const seenIds = new Set<string>();
		const unsubscribe = host.subscribe((event: HostEvent) => {
			seenIds.add(event.sessionId);
			if (event.kind === "status_changed") statuses.push(`${event.from}->${event.to}`);
		});

		await session.prompt("hello");

		expect(statuses).toEqual(["idle->running", "running->attention"]);
		expect(seenIds).toEqual(new Set([session.id]));
		expect(session.info().status).toBe("attention");

		session.acknowledge();
		expect(session.info().status).toBe("idle");

		await session.prompt("again");
		expect(session.info().status).toBe("attention");
		unsubscribe();
	});

	it("counts unread output while a session is inactive and resets it on switch", async () => {
		const { host, sessionDir } = await createHost();
		const active = await host.create({ sessionDir });
		await active.runtime.session.bindExtensions({});
		const background = await host.create({ sessionDir });
		await background.runtime.session.bindExtensions({});
		host.switchTo(active.id);

		await background.prompt("work in the background");
		expect(background.info().unreadCount).toBeGreaterThan(0);
		expect(active.info().unreadCount).toBe(0);

		host.switchTo(background.id);
		expect(background.info().unreadCount).toBe(0);
	});

	it("close keeps other sessions and flags the closed owner's children as orphaned", async () => {
		const { host, sessionDir } = await createHost();
		const parent = await host.create({ sessionDir, sessionId: "owner-session" });
		await parent.runtime.session.bindExtensions({});
		const child = await host.create({
			sessionDir,
			sessionId: "owned-session",
			owner: { kind: "session", sessionId: parent.id, name: "owner-session" },
		});
		await child.runtime.session.bindExtensions({});

		await host.close(parent.id);

		expect(host.get(parent.id)).toBeUndefined();
		expect(host.list().map((info) => info.id)).toEqual([child.id]);
		expect(child.info().orphaned).toBe(true);
		expect(child.info().status).toBe("attention");

		await host.close(child.id);
		expect(host.list()).toEqual([]);
	});

	it("open returns the existing hosted session for an already-hosted file", async () => {
		const { host, sessionDir } = await createHost();
		const session = await host.create({ sessionDir });
		await session.runtime.session.bindExtensions({});
		await session.prompt("flush the session file");
		const file = session.info().sessionFile;
		expect(file).toBeTruthy();

		const reopened = await host.open(file as string, { sessionDir });
		expect(reopened.id).toBe(session.id);
	});

	it("shutdown closes every session", async () => {
		const { host, sessionDir } = await createHost();
		const first = await host.create({ sessionDir });
		await first.runtime.session.bindExtensions({});
		const second = await host.create({ sessionDir });
		await second.runtime.session.bindExtensions({});

		await host.shutdown();
		expect(host.list()).toEqual([]);
	});

	it("carries the owner through fork", async () => {
		const { host, sessionDir, tempDir } = await createHost();
		const session = await host.create({ sessionDir, owner: { kind: "session", sessionId: "parent-1" } });
		await session.runtime.session.bindExtensions({});
		await session.prompt("flush the session file");
		const file = session.info().sessionFile;

		const forked = SessionManager.forkFrom(file as string, tempDir, join(tempDir, "forked"));
		expect(forked.getSessionConfig()).toEqual(session.runtime.session.sessionManager.getSessionConfig());
		expect(forked.getHeader()?.owner).toEqual({ kind: "session", sessionId: "parent-1" });
	});

	it("adopts a runtime the app started before the host existed", async () => {
		const { host, createRuntime, sessionDir, tempDir } = await createHost();
		const runtime = await createAgentSessionRuntime(createRuntime, {
			cwd: tempDir,
			agentDir: tempDir,
			sessionManager: SessionManager.create(tempDir, sessionDir),
		});
		const adopted = host.adopt(runtime);
		expect(host.get(adopted.id)).toBe(adopted);

		await adopted.runtime.session.bindExtensions({});
		await adopted.prompt("hello");
		expect(adopted.info().status).toBe("attention");

		expect(host.adopt(runtime).id).toBe(adopted.id);
	});

	it("acquire is get-or-create by identity, reopening the identity's file after close", async () => {
		const { host, sessionDir } = await createHost();
		const created = await host.acquire({ sessionDir, identity: "user:bob" });
		expect(created.info().identity).toBe("user:bob");

		const again = await host.acquire({ sessionDir, identity: "user:bob" });
		expect(again.id).toBe(created.id);

		await created.runtime.session.bindExtensions({});
		await created.prompt("flush the session file");
		const file = created.info().sessionFile;
		await host.close(created.id);

		const reopened = await host.acquire({ sessionDir, identity: "user:bob" });
		expect(reopened.id).toBe(created.id);
		expect(reopened.info().sessionFile).toBe(file);
		expect(reopened.info().identity).toBe("user:bob");
	});

	it("create rejects a duplicate identity", async () => {
		const { host, sessionDir } = await createHost();
		const created = await host.acquire({ sessionDir, identity: "user:bob" });
		await expect(host.create({ sessionDir, identity: "user:bob" })).rejects.toThrow("already running");

		await created.runtime.session.bindExtensions({});
		await created.prompt("flush the session file");
		await host.close(created.id);
		await expect(host.create({ sessionDir, identity: "user:bob" })).rejects.toThrow("already exists");
	});

	it("fork drops the identity: a copy is not the same person", async () => {
		const { host, sessionDir, tempDir } = await createHost();
		const session = await host.acquire({ sessionDir, identity: "user:bob" });
		await session.runtime.session.bindExtensions({});
		await session.prompt("flush the session file");
		const file = session.info().sessionFile;

		const forked = SessionManager.forkFrom(file as string, tempDir, join(tempDir, "forked"));
		expect(forked.getHeader()?.identity).toBeUndefined();
	});

	it("exposes ctx.sessions, attributing spawned sessions to the bound session", async () => {
		const { host, sessionDir } = await createHost();
		const parent = await host.create({ sessionDir, sessionId: "parent" });
		await parent.runtime.session.bindExtensions({});
		const facade = parent.runtime.session.extensionRunner.createContext().sessions;
		if (!facade) throw new Error("the host must bind ctx.sessions");

		const child = await facade.create({ sessionDir, sessionId: "child" });
		expect(child.owner).toMatchObject({ kind: "session", sessionId: "parent" });

		const acquired = await facade.acquire({ sessionDir, identity: "user:x" });
		expect(acquired.owner).toMatchObject({ kind: "session", sessionId: "parent" });
		expect((await facade.acquire({ sessionDir, identity: "user:x" })).id).toBe(acquired.id);

		await facade.send(child.id, "do the work");
		expect(host.get(child.id)?.info().status).toBe("attention");
		expect(facade.read(child.id, 5).some((line) => line.startsWith("user: do the work"))).toBe(true);

		expect(
			facade
				.list()
				.map((info) => info.id)
				.sort(),
		).toEqual([acquired.id, "child", "parent"].sort());
		expect(facade.get(child.id)?.id).toBe(child.id);
		await facade.close(child.id);
		expect(facade.get(child.id)).toBeUndefined();
	});
});
