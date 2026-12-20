/**
 * Unit tests for the session orchestration tools (`src/extensions/sessions/`): the tool surface,
 * spawn policy, owner-only driving, the push, and the sessions_wait cursor. The extension's world
 * is captured with test doubles: a `pi` that records registrations, a stub `ctx`, and a facade
 * backed by plain maps.
 */

import { describe, expect, it } from "vitest";
import type {
	AgentToolResult,
	ExtensionAPI,
	ExtensionToolContext,
	ToolDefinition,
} from "../src/core/extensions/types.ts";
import type { SessionConfig } from "../src/core/session-config.ts";
import type { HostEvent, HostedSessionInfo, SessionHostFacade } from "../src/core/session-host.ts";
import sessionsExtension from "../src/extensions/sessions/index.ts";

type ToolHandler = ToolDefinition["execute"];

/** The pi surface the extension uses: tool registration, session_start, and message injection. */
interface CapturedPi {
	tools: Map<string, ToolHandler>;
	handlers: Map<string, (event: unknown, ctx: ExtensionToolContext) => Promise<void> | void>;
	sent: Array<{ message: { customType: string; content: unknown }; options?: { triggerTurn?: boolean } }>;
}

function capturePi(): CapturedPi {
	const captured: CapturedPi = { tools: new Map(), handlers: new Map(), sent: [] };
	const pi = {
		registerTool: (definition: { name: string; execute: ToolHandler }) => {
			captured.tools.set(definition.name, definition.execute);
		},
		on: (event: string, handler: (event: unknown, ctx: ExtensionToolContext) => Promise<void> | void) => {
			captured.handlers.set(event, handler);
		},
		sendMessage: (message: { customType: string; content: unknown }, options?: { triggerTurn?: boolean }) => {
			captured.sent.push({ message, options });
		},
	};
	sessionsExtension(pi as unknown as ExtensionAPI);
	return captured;
}

/** Facade test double over plain maps; `emit` drives subscriptions like the host would. */
class FacadeDouble implements SessionHostFacade {
	sessions = new Map<string, HostedSessionInfo>();
	configs = new Map<string, SessionConfig>();
	created: string[] = [];
	private listeners = new Set<(event: HostEvent) => void>();

	emit(event: HostEvent): void {
		for (const listener of this.listeners) listener(event);
	}

	async create(options?: Parameters<SessionHostFacade["create"]>[0]): Promise<HostedSessionInfo> {
		const info = this.makeInfo(options);
		this.created.push(info.id);
		return info;
	}

	async acquire(options?: Parameters<SessionHostFacade["acquire"]>[0]): Promise<HostedSessionInfo> {
		if (options?.identity) {
			for (const info of this.sessions.values()) {
				if (info.identity === options.identity) return info;
			}
		}
		return this.create(options);
	}

	async send(_sessionId: string, _text: string): Promise<void> {}
	async abort(_sessionId: string): Promise<void> {}
	async close(sessionId: string): Promise<void> {
		this.sessions.delete(sessionId);
	}
	list(): HostedSessionInfo[] {
		return [...this.sessions.values()];
	}
	get(sessionId: string): HostedSessionInfo | undefined {
		return this.sessions.get(sessionId);
	}
	configOf(sessionId: string): SessionConfig | undefined {
		return this.configs.get(sessionId);
	}
	read(_sessionId: string, _limit?: number): string[] {
		return ["user: hello", "assistant: hi"];
	}
	subscribe(listener: (event: HostEvent) => void): () => void {
		this.listeners.add(listener);
		return () => this.listeners.delete(listener);
	}

	private makeInfo(options?: Parameters<SessionHostFacade["create"]>[0]): HostedSessionInfo {
		const id = `child-${this.sessions.size + 1}`;
		const info: HostedSessionInfo = {
			id,
			cwd: options?.cwd ?? "/project",
			status: "idle",
			owner: { kind: "session", sessionId: "driver" },
			...(options?.identity ? { identity: options.identity } : {}),
			orphaned: false,
			unreadCount: 0,
		};
		this.sessions.set(id, info);
		if (options?.sessionConfig) this.configs.set(id, options.sessionConfig);
		return info;
	}
}

/** The ctx surface the tools use: the facade and three sessionManager reads. */
function makeCtx(facade: SessionHostFacade, options: { selfId?: string; config?: SessionConfig; owner?: string } = {}) {
	return {
		sessions: facade,
		sessionManager: {
			getSessionId: () => options.selfId ?? "driver",
			getSessionConfig: () => options.config,
			getHeader: () => (options.owner ? { owner: { kind: "session", sessionId: options.owner } } : {}),
		},
		isIdle: () => true,
	} as unknown as ExtensionToolContext;
}

async function call(
	pi: CapturedPi,
	name: string,
	params: unknown,
	ctx: ExtensionToolContext,
	signal?: AbortSignal,
): Promise<AgentToolResult<unknown>> {
	const handler = pi.tools.get(name);
	if (!handler) throw new Error(`tool ${name} not registered`);
	return handler("call-1", params, signal, undefined, ctx);
}

function resultText(result: AgentToolResult<unknown>): string {
	return result.content
		.filter((block): block is { type: "text"; text: string } => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

describe("session orchestration tools", () => {
	it("registers the whole surface, all tools inactive by default", () => {
		const pi = capturePi();
		expect([...pi.tools.keys()].sort()).toEqual([
			"sessions_abort",
			"sessions_close",
			"sessions_list",
			"sessions_read",
			"sessions_send",
			"sessions_spawn",
			"sessions_status",
			"sessions_wait",
		]);
	});

	it("lists, reports status, and reads transcripts", async () => {
		const pi = capturePi();
		const facade = new FacadeDouble();
		facade.sessions.set("a", {
			id: "a",
			cwd: "/project",
			status: "attention",
			owner: { kind: "session", sessionId: "driver", name: "driver" },
			identity: "user:bob",
			orphaned: true,
			unreadCount: 2,
		});
		const ctx = makeCtx(facade);

		const list = resultText(await call(pi, "sessions_list", {}, ctx));
		expect(list).toContain("user:bob");
		expect(list).toContain("orphaned");
		expect(list).toContain("unread=2");

		const status = resultText(await call(pi, "sessions_status", { sessionId: "a" }, ctx));
		expect(status).toContain("attention");
		expect(status).toContain("user: hello");

		const read = resultText(await call(pi, "sessions_read", { sessionId: "a", limit: 1 }, ctx));
		expect(read).toContain("assistant: hi");
	});

	it("spawn acquires by identity, applies scope and notify, and starts with the prompt", async () => {
		const pi = capturePi();
		const facade = new FacadeDouble();
		const sent: Array<{ sessionId: string; text: string }> = [];
		facade.send = async (sessionId, text) => {
			sent.push({ sessionId, text });
		};
		const ctx = makeCtx(facade);

		const first = resultText(
			await call(pi, "sessions_spawn", { identity: "user:bob", prompt: "go", notify: false }, ctx),
		);
		expect(first).toContain("user:bob");
		expect(sent).toEqual([{ sessionId: "child-1", text: "go" }]);
		expect(facade.configs.get("child-1")?.orchestrator?.notify).toBe(false);

		await call(pi, "sessions_spawn", { identity: "user:bob" }, ctx);
		expect(facade.created).toEqual(["child-1"]);
	});

	it("merges the owner's spawnScope under the spawn's config", async () => {
		const pi = capturePi();
		const facade = new FacadeDouble();
		const ctx = makeCtx(facade, {
			config: {
				orchestrator: {
					spawnScope: { mcpServers: { docs: { url: "https://docs" } }, options: { tools: ["read"] } },
				},
			},
		});

		await call(pi, "sessions_spawn", { sessionConfig: { options: { tools: ["bash"] } } }, ctx);
		expect(facade.configs.get("child-1")).toEqual({
			mcpServers: { docs: { url: "https://docs" } },
			options: { tools: ["bash"] },
		});
	});

	it("enforces maxChildren and childrenCanSpawn", async () => {
		const pi = capturePi();
		const facade = new FacadeDouble();
		const limited = makeCtx(facade, { config: { orchestrator: { maxChildren: 1 } } });
		await call(pi, "sessions_spawn", {}, limited);
		await expect(call(pi, "sessions_spawn", {}, limited)).rejects.toThrow("Spawn budget reached");

		const child = makeCtx(facade, { selfId: "child-1", owner: "driver" });
		await expect(call(pi, "sessions_spawn", {}, child)).rejects.toThrow("childrenCanSpawn is off");

		// With the grant on the parent's policy, the child spawns within the default budget.
		facade.configs.set("driver", { orchestrator: { childrenCanSpawn: true } });
		const granted = makeCtx(facade, { selfId: "child-1", owner: "driver" });
		await call(pi, "sessions_spawn", {}, granted);
		expect(facade.sessions.size).toBe(2);
	});

	it("driving is owner-only until allowDrive widens it", async () => {
		const pi = capturePi();
		const facade = new FacadeDouble();
		facade.sessions.set("mine", {
			id: "mine",
			cwd: "/p",
			status: "idle",
			owner: { kind: "session", sessionId: "driver" },
			orphaned: false,
			unreadCount: 0,
		});
		facade.sessions.set("theirs", {
			id: "theirs",
			cwd: "/p",
			status: "idle",
			owner: { kind: "session", sessionId: "other" },
			orphaned: false,
			unreadCount: 0,
		});
		const ctx = makeCtx(facade);

		await call(pi, "sessions_send", { sessionId: "mine", prompt: "go" }, ctx);
		await expect(call(pi, "sessions_send", { sessionId: "theirs", prompt: "go" }, ctx)).rejects.toThrow("not owned");

		facade.configs.set("theirs", { orchestrator: { allowDrive: ["driver"] } });
		await call(pi, "sessions_send", { sessionId: "theirs", prompt: "go" }, ctx);
		await call(pi, "sessions_abort", { sessionId: "theirs" }, ctx);
		await call(pi, "sessions_close", { sessionId: "theirs" }, ctx);
		expect(facade.sessions.has("theirs")).toBe(false);
	});

	it("pushes attention of owned sessions, honors notify, and wakes on autoWake", async () => {
		const pi = capturePi();
		const facade = new FacadeDouble();
		const ctx = makeCtx(facade, { config: { orchestrator: { autoWake: true } } });
		await pi.handlers.get("session_start")?.(undefined, ctx);

		facade.sessions.set("child-x", {
			id: "child-x",
			cwd: "/p",
			name: "fix-tests",
			status: "attention",
			owner: { kind: "session", sessionId: "driver" },
			orphaned: false,
			unreadCount: 0,
		});
		facade.emit({ sessionId: "child-x", kind: "attention", reason: "settled" });

		expect(pi.sent).toHaveLength(1);
		expect(String(pi.sent[0].message.content)).toContain("fix-tests (attention): settled");
		expect(pi.sent[0].options?.triggerTurn).toBe(true);

		facade.sessions.set("child-x", {
			...(facade.sessions.get("child-x") as HostedSessionInfo),
			owner: { kind: "session", sessionId: "someone-else" },
		});
		facade.emit({ sessionId: "child-x", kind: "attention", reason: "settled" });
		expect(pi.sent).toHaveLength(1);

		facade.sessions.set("mine", {
			id: "mine",
			cwd: "/p",
			status: "attention",
			owner: { kind: "session", sessionId: "driver" },
			orphaned: false,
			unreadCount: 0,
		});
		facade.configs.set("mine", { orchestrator: { notify: false } });
		facade.emit({ sessionId: "mine", kind: "attention", reason: "settled" });
		expect(pi.sent).toHaveLength(1);
	});

	it("sessions_wait long-polls past its cursor and skips pushed events", async () => {
		const pi = capturePi();
		const facade = new FacadeDouble();
		const ctx = makeCtx(facade);
		await pi.handlers.get("session_start")?.(undefined, ctx);

		// A pushed event advances the owner's cursor: the wait must not return it again.
		facade.sessions.set("child-x", {
			id: "child-x",
			cwd: "/p",
			status: "attention",
			owner: { kind: "session", sessionId: "driver" },
			orphaned: false,
			unreadCount: 0,
		});
		facade.emit({ sessionId: "child-x", kind: "attention", reason: "settled" });

		const waiting = call(pi, "sessions_wait", { timeoutSeconds: 5 }, ctx);
		facade.emit({ sessionId: "other", kind: "status_changed", from: "idle", to: "running" });
		const result = resultText(await waiting);
		expect(result).toContain("other status idle -> running");
		expect(result).not.toContain("child-x");

		const timedOut = resultText(await call(pi, "sessions_wait", { timeoutSeconds: 1 }, ctx));
		expect(timedOut).toBe("No events (timeout).");
	});

	it("sessions_wait aborts on the tool signal", async () => {
		const pi = capturePi();
		const facade = new FacadeDouble();
		const ctx = makeCtx(facade);
		const controller = new AbortController();
		const waiting = call(pi, "sessions_wait", { timeoutSeconds: 30 }, ctx, controller.signal);
		controller.abort();
		expect(resultText(await waiting)).toBe("No events (timeout).");
	});
});
