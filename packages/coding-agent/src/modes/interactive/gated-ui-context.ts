/**
 * Gate an ExtensionUIContext to the session it was created for: prompts, notices, and visual
 * mutations of a session that is not the one on screen are deferred until that session becomes
 * active, instead of drawing over another session's view. The deferral is what flags a background
 * session as `attention`.
 *
 * Still forwarded to the shared TUI while background: nothing. `onTerminalInput` subscriptions
 * stay registered but receive events only while their session is on screen; `getEditorText`
 * answers empty (the editor holds the active session's text); `addAutocompleteProvider` and
 * `setEditor` defer with the other visual mutations.
 */

import type { ExtensionUIContext } from "../../core/extensions/types.ts";

/** UI methods that wait for the user, and so must not open over another session's view. */
const PROMPT_METHODS: ReadonlySet<string> = new Set(["select", "confirm", "input", "editor", "custom"]);

/** Visual mutations of the shared TUI that belong to one session's view. */
const VISUAL_METHODS: ReadonlySet<string> = new Set([
	"notify",
	"setStatus",
	"setWorkingMessage",
	"setWorkingVisible",
	"setWorkingIndicator",
	"setHiddenThinkingLabel",
	"setWidget",
	"setFooter",
	"setHeader",
	"setTitle",
	"pasteToEditor",
	"setEditorText",
	"addAutocompleteProvider",
	"setEditor",
]);

export interface GatedUIContextOptions {
	/** Whether the gated session is the one on screen right now. */
	isCurrent(): boolean;
	/** Hold a call until the session is on screen; `run` executes against the same context then. */
	defer<T>(kind: "prompt" | "notice", run: () => Promise<T>): Promise<T>;
}

type UiMethod = (...args: unknown[]) => unknown;

export function gateExtensionUIContext(ui: ExtensionUIContext, options: GatedUIContextOptions): ExtensionUIContext {
	// A Proxy forwards every current and future member without an implementation per method; only
	// the prompt and visual methods branch. The cast holds: the target is the full context.
	return new Proxy(ui, {
		get(target, property, receiver) {
			const value = Reflect.get(target, property, receiver);
			if (typeof value !== "function") return value;
			const method = property as string;
			if (PROMPT_METHODS.has(method)) {
				return (...args: unknown[]): Promise<unknown> => {
					const call = value as UiMethod;
					if (options.isCurrent()) return call.apply(target, args) as Promise<unknown>;
					return options.defer("prompt", async () => call.apply(target, args));
				};
			}
			if (VISUAL_METHODS.has(method)) {
				return (...args: unknown[]): void => {
					const call = value as UiMethod;
					if (options.isCurrent()) {
						call.apply(target, args);
						return;
					}
					void options.defer("notice", async () => {
						call.apply(target, args);
					});
				};
			}
			if (method === "onTerminalInput") {
				// The subscription stays live, but a background session must not see the active
				// session's keystrokes or consume them.
				return (handler: unknown): (() => void) => {
					const call = value as UiMethod;
					return call.apply(target, [
						(data: string) => (options.isCurrent() ? (handler as UiMethod)(data) : undefined),
					]) as () => void;
				};
			}
			if (method === "getEditorText") {
				return (): string => (options.isCurrent() ? ((value as UiMethod).apply(target, []) as string) : "");
			}
			return value;
		},
	}) as ExtensionUIContext;
}
