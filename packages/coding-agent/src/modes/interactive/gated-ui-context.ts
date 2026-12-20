/**
 * Gate an ExtensionUIContext to the session it was created for: prompts, notices, and visual
 * mutations of a session that is not the on-screen one are deferred until that session becomes
 * active, instead of drawing over another session's view. The deferral is what flags a background
 * session as `attention`.
 *
 * Prompts follow their session: `suspend()` dismisses the session's open prompts (via the
 * `signal` of `select`/`confirm`/`input`) and re-queues them for its return, leaving their
 * callers waiting. `editor` and `custom` cannot be dismissed programmatically and stay open;
 * the host blocks switching while one is visible.
 *
 * Contained while background: `onTerminalInput` subscriptions stay registered but receive no
 * events; `getEditorText` answers empty (the editor holds the active session's text); visual
 * setters and `addAutocompleteProvider`/`setEditor` defer with the other visual mutations.
 */

import type { ExtensionUIContext } from "../../core/extensions/types.ts";

/** UI methods that wait for the user, and so must not open over another session's view. */
const PROMPT_METHODS: ReadonlySet<string> = new Set(["select", "confirm", "input", "editor", "custom"]);

/** Prompts whose dialog `ExtensionUIDialogOptions.signal` can dismiss, so they can follow a session. */
const DISMISSABLE_PROMPTS: ReadonlySet<string> = new Set(["select", "confirm", "input"]);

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

/** What the host does with a gated session's prompts as the UI switches away from it. */
export interface GatedUIContextControl {
	/** Dismiss the session's open dismissable prompts and re-queue them for its return. */
	suspend(): void;
}

type UiMethod = (...args: unknown[]) => unknown;

/** A held prompt: `start` opens its dialog, its promise is the caller's, and it may re-run. */
interface PromptEntry {
	suspended: boolean;
	inFlight: boolean;
	controller: AbortController | undefined;
	start(signal: AbortSignal): Promise<unknown>;
	settle(value: unknown): void;
	fail(error: unknown): void;
}

/**
 * Runs a prompt and settles its caller, unless the run was suspended mid-flight: then the entry
 * re-queues for the session's return and the caller keeps waiting.
 */
function runPrompt(entry: PromptEntry, options: GatedUIContextOptions, prompts: Set<PromptEntry>): void {
	entry.inFlight = true;
	const controller = new AbortController();
	entry.controller = controller;
	const finish = (settled: () => void): void => {
		entry.inFlight = false;
		entry.controller = undefined;
		if (!entry.suspended) {
			prompts.delete(entry);
			settled();
			return;
		}
		// The session went background mid-prompt: its dialog was dismissed; hold for its return.
		entry.suspended = false;
		void options.defer("prompt", async () => runPrompt(entry, options, prompts));
	};
	entry.start(controller.signal).then(
		(value) => finish(() => entry.settle(value)),
		(error) => finish(() => entry.fail(error)),
	);
}

export function gateExtensionUIContext(
	ui: ExtensionUIContext,
	options: GatedUIContextOptions,
): { context: ExtensionUIContext; control: GatedUIContextControl } {
	const prompts = new Set<PromptEntry>();

	const control: GatedUIContextControl = {
		suspend(): void {
			for (const entry of prompts) {
				if (entry.inFlight && entry.controller) {
					entry.suspended = true;
					entry.controller.abort();
				}
			}
		},
	};

	// A Proxy forwards every current and future member without an implementation per method; only
	// the prompt and visual methods branch. The cast holds: the target is the full context.
	const context = new Proxy(ui, {
		get(target, property, receiver) {
			const value = Reflect.get(target, property, receiver);
			if (typeof value !== "function") return value;
			const method = property as string;
			if (PROMPT_METHODS.has(method)) {
				return (...args: unknown[]): Promise<unknown> => {
					const call = value as UiMethod;
					const dismissable = DISMISSABLE_PROMPTS.has(method);
					const entry: PromptEntry = {
						suspended: false,
						inFlight: false,
						controller: undefined,
						start: (signal) => {
							const callArgs = dismissable
								? method === "input"
									? [args[0], args[1] ?? "", { ...(args[2] as object | undefined), signal }]
									: [...args.slice(0, 2), { ...(args[2] as object | undefined), signal }]
								: args;
							return call.apply(target, callArgs) as Promise<unknown>;
						},
						settle: () => {},
						fail: () => {},
					};
					const promise = new Promise<unknown>((resolve, reject) => {
						entry.settle = resolve;
						entry.fail = reject;
					});
					prompts.add(entry);
					void promise.then(
						() => prompts.delete(entry),
						() => prompts.delete(entry),
					);
					if (options.isCurrent()) {
						runPrompt(entry, options, prompts);
					} else {
						void options.defer("prompt", async () => runPrompt(entry, options, prompts));
					}
					return promise;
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

	return { context, control };
}
