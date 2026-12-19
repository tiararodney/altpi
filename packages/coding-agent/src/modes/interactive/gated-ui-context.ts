/**
 * Gate an ExtensionUIContext to the session it was created for: dialogs and notices of a session
 * that is not the one on screen are deferred until that session becomes active, instead of drawing
 * over another session's view. The deferral is what flags a background session as `attention`.
 *
 * Visual setters (widgets, footer, status, ...) are forwarded unchanged for now: a background
 * session's visual updates still reach the shared TUI. See the plan's slice-3 notes.
 */

import type { ExtensionUIContext } from "../../core/extensions/types.ts";

/** UI methods that wait for the user, and so must not open over another session's view. */
const PROMPT_METHODS: ReadonlySet<string> = new Set(["select", "confirm", "input", "editor", "custom"]);

export interface GatedUIContextOptions {
	/** Whether the gated session is the one on screen right now. */
	isCurrent(): boolean;
	/** Hold a call until the session is on screen; `run` executes against the same context then. */
	defer<T>(kind: "prompt" | "notice", run: () => Promise<T>): Promise<T>;
}

export function gateExtensionUIContext(ui: ExtensionUIContext, options: GatedUIContextOptions): ExtensionUIContext {
	// A Proxy forwards every current and future member without an implementation per method; only
	// the prompt methods and notify branch. The cast holds: the target is the full context.
	return new Proxy(ui, {
		get(target, property, receiver) {
			const value = Reflect.get(target, property, receiver);
			if (typeof value !== "function") return value;
			const method = property as keyof ExtensionUIContext;
			if (method === "notify") {
				return (message: string, type?: "info" | "warning" | "error"): void => {
					if (options.isCurrent()) {
						target.notify(message, type);
						return;
					}
					void options.defer("notice", async () => {
						target.notify(message, type);
					});
				};
			}
			if (PROMPT_METHODS.has(method)) {
				return (...args: unknown[]): Promise<unknown> => {
					if (options.isCurrent()) {
						return (value as (...methodArgs: unknown[]) => Promise<unknown>).apply(target, args);
					}
					return options.defer("prompt", () =>
						(value as (...methodArgs: unknown[]) => Promise<unknown>).apply(target, args),
					);
				};
			}
			return value;
		},
	}) as ExtensionUIContext;
}
