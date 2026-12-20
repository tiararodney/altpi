/**
 * Unit tests for the session-gated ExtensionUIContext: prompts and visual mutations of a session
 * that is not on screen defer until it is, terminal input stays silent while background, and
 * getEditorText answers empty instead of the active session's text.
 */

import { describe, expect, it } from "vitest";
import type { ExtensionUIContext } from "../src/core/extensions/types.ts";
import { gateExtensionUIContext } from "../src/modes/interactive/gated-ui-context.ts";

function makeHarness(options: { pendingSelect?: boolean } = {}) {
	const calls: string[] = [];
	const deferred: Array<{ kind: string; run: () => Promise<void> }> = [];
	let current = true;
	let inputHandler: ((data: string) => unknown) | undefined;
	let releaseSelect: (value: string) => void = () => {};

	const ui = {
		select: async (title: string, _options: string[], opts?: { signal?: AbortSignal }) => {
			calls.push(`select:${title}`);
			if (!options.pendingSelect) return "choice";
			return new Promise<string>((resolve) => {
				releaseSelect = resolve;
				opts?.signal?.addEventListener("abort", () => {
					calls.push("dismissed");
					resolve("dismissed");
				});
			});
		},
		confirm: async () => {
			calls.push("confirm");
			return true;
		},
		notify: (message: string) => {
			calls.push(`notify:${message}`);
		},
		setStatus: (key: string, text: string | undefined) => {
			calls.push(`setStatus:${key}=${text}`);
		},
		onTerminalInput: (handler: (data: string) => unknown) => {
			calls.push("subscribe");
			inputHandler = handler;
			return () => calls.push("unsubscribe");
		},
		getEditorText: () => {
			calls.push("getEditorText");
			return "shared text";
		},
		addAutocompleteProvider: () => {
			calls.push("autocomplete");
		},
	} as unknown as ExtensionUIContext;

	const gated = gateExtensionUIContext(ui, {
		isCurrent: () => current,
		defer: <T>(kind: "prompt" | "notice", run: () => Promise<T>): Promise<T> => {
			let settle!: (value: T) => void;
			let fail!: (error: unknown) => void;
			const promise = new Promise<T>((resolve, reject) => {
				settle = resolve;
				fail = reject;
			});
			deferred.push({
				kind,
				run: () => run().then(settle, fail),
			});
			return promise;
		},
	});

	return {
		calls,
		deferred,
		gated: gated.context,
		suspend: gated.control.suspend,
		inputHandler: () => inputHandler as (data: string) => unknown,
		releaseSelect: (value: string) => releaseSelect(value),
		toBackground: () => {
			current = false;
		},
		toForeground: () => {
			current = true;
		},
		flush: async () => {
			const pending = deferred.splice(0);
			for (const call of pending) await call.run();
		},
	};
}

describe("gateExtensionUIContext", () => {
	it("runs prompts directly while the session is on screen", async () => {
		const harness = makeHarness();
		await expect(harness.gated.select("Pick", ["a", "b"])).resolves.toBe("choice");
		expect(harness.calls).toEqual(["select:Pick"]);
		expect(harness.deferred).toEqual([]);
	});

	it("holds prompts and settles their callers when the session returns", async () => {
		const harness = makeHarness();
		harness.toBackground();
		const pending = harness.gated.confirm("Title", "Message");
		expect(harness.calls).toEqual([]);
		expect(harness.deferred).toHaveLength(1);
		expect(harness.deferred[0].kind).toBe("prompt");

		harness.toForeground();
		await harness.flush();
		await expect(pending).resolves.toBe(true);
		expect(harness.calls).toEqual(["confirm"]);
	});

	it("defers visual mutations and notices with their session", async () => {
		const harness = makeHarness();
		harness.toBackground();
		harness.gated.setStatus("build", "ok");
		harness.gated.notify("done");
		harness.gated.addAutocompleteProvider((current) => current);
		expect(harness.calls).toEqual([]);
		expect(harness.deferred.map((call) => call.kind)).toEqual(["notice", "notice", "notice"]);

		await harness.flush();
		expect(harness.calls).toEqual(["setStatus:build=ok", "notify:done", "autocomplete"]);
	});

	it("keeps terminal input quiet while background and restores it in front", () => {
		const harness = makeHarness();
		const received: string[] = [];
		const unsubscribe = harness.gated.onTerminalInput((data: string) => {
			received.push(data);
			return { consume: true };
		});
		expect(harness.calls).toEqual(["subscribe"]);

		// The registered handler is the gate's wrapper; it must not reach the extension while
		// the session is in the background, and must not consume the key either.
		const wrapped = harness.inputHandler();
		expect(wrapped("k")).toEqual({ consume: true });
		harness.toBackground();
		expect(wrapped("k")).toBeUndefined();
		expect(received).toEqual(["k"]);
		unsubscribe();
		expect(harness.calls).toContain("unsubscribe");
	});

	it("suspends an open prompt and re-runs it when the session returns", async () => {
		const harness = makeHarness({ pendingSelect: true });
		const pending = harness.gated.select("Pick", ["a"]);
		expect(harness.calls).toEqual(["select:Pick"]);

		harness.toBackground();
		harness.suspend();
		await new Promise((resolve) => setImmediate(resolve));
		expect(harness.calls).toEqual(["select:Pick", "dismissed"]);

		// The caller still waits through the dismissal.
		let settled = false;
		void pending.then(() => {
			settled = true;
		});
		await new Promise((resolve) => setImmediate(resolve));
		expect(settled).toBe(false);

		harness.toForeground();
		await harness.flush();
		expect(harness.calls.filter((call) => call === "select:Pick")).toHaveLength(2);
		harness.releaseSelect("yes");
		await expect(pending).resolves.toBe("yes");
	});

	it("answers empty editor text for a background session", () => {
		const harness = makeHarness();
		expect(harness.gated.getEditorText()).toBe("shared text");
		harness.toBackground();
		expect(harness.gated.getEditorText()).toBe("");
		expect(harness.calls).toEqual(["getEditorText"]);
	});
});
