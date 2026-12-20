/**
 * Session switcher overlay: lists the sessions the SessionHost runs, with status, ownership, and
 * unread markers. Enter switches; `app.session.delete` closes (with confirmation), `app.session.rename`
 * renames, `app.session.abort` aborts the selected session's turn; Escape closes the overlay.
 */

import { type Component, type Focusable, truncateToWidth } from "@earendil-works/pi-tui";
import type { KeybindingsManager } from "../../../core/keybindings.ts";
import type { HostedSessionInfo, HostedSessionStatus } from "../../../core/session-host.ts";
import { shortSessionId } from "../../../core/session-host.ts";
import { shortenHomePath } from "../../../utils/paths.ts";
import { theme } from "../theme/theme.ts";
import { keyHint } from "./keybinding-hints.ts";

const STATUS_MARKERS: Record<HostedSessionStatus, string> = {
	starting: "…",
	running: "●",
	idle: "○",
	attention: "!",
	error: "×",
};

/** One-line description of who owns the session and who it is. */
function describeIdentity(session: HostedSessionInfo): string {
	const parts: string[] = [];
	if (session.owner) parts.push(`owned by ${session.owner.name ?? session.owner.sessionId}`);
	if (session.identity) parts.push(session.identity);
	if (session.orphaned) parts.push("orphaned");
	return parts.join(" · ");
}

export interface SessionSwitcherActions {
	onSelect(sessionId: string): void;
	onCancel(): void;
	/** Close the session (confirmed in the overlay). The session file stays. */
	onClose(sessionId: string): void;
	onRename(sessionId: string): void;
	onAbort(sessionId: string): void;
}

export class SessionSwitcherComponent implements Component, Focusable {
	/** Set by TUI when focus changes. The list draws no cursor marker. */
	focused = false;
	private getSessions: () => HostedSessionInfo[];
	private getCurrentId: () => string;
	private keybindings: KeybindingsManager;
	private actions: SessionSwitcherActions;
	private requestRender: () => void;
	private selectedIndex = 0;
	/** Session being confirmed for close; the next confirm or cancel answers. */
	private confirmingCloseId: string | undefined;

	constructor(
		getSessions: () => HostedSessionInfo[],
		getCurrentId: () => string,
		keybindings: KeybindingsManager,
		actions: SessionSwitcherActions,
		requestRender: () => void,
	) {
		this.getSessions = getSessions;
		this.getCurrentId = getCurrentId;
		this.keybindings = keybindings;
		this.actions = actions;
		this.requestRender = requestRender;
	}

	private selected(sessions: HostedSessionInfo[]): HostedSessionInfo | undefined {
		if (sessions.length === 0) return undefined;
		this.selectedIndex = Math.min(this.selectedIndex, sessions.length - 1);
		return sessions[this.selectedIndex];
	}

	render(width: number): string[] {
		const sessions = this.getSessions();
		const lines: string[] = [` ${theme.fg("accent", "Sessions")} ${theme.fg("muted", `(${sessions.length})`)}`];
		for (const [index, session] of sessions.entries()) {
			const name = session.name ?? shortSessionId(session.id);
			const current = session.id === this.getCurrentId() ? " (current)" : "";
			const unread = session.unreadCount > 0 ? ` · ${session.unreadCount} new` : "";
			const identity = describeIdentity(session);
			const line = ` ${index === this.selectedIndex ? "▸ " : "  "}${STATUS_MARKERS[session.status]} ${name}${current} · ${session.status}${unread}${identity ? ` · ${identity}` : ""} · ${shortenHomePath(session.cwd)}`;
			lines.push(index === this.selectedIndex ? theme.fg("accent", line) : line);
		}
		const confirming = this.confirmingCloseId
			? theme.fg("warning", ` Close "${this.confirmingCloseId}"? The session file stays. Confirm/cancel.`)
			: [
					keyHint("tui.select.confirm", "switch"),
					keyHint("app.session.delete", "close"),
					keyHint("app.session.rename", "rename"),
					keyHint("app.session.abort", "abort"),
					keyHint("tui.select.cancel", "close overlay"),
				].join(" · ");
		lines.push(confirming);
		return lines.map((line) => truncateToWidth(line, width, "…"));
	}

	handleInput(keyData: string): void {
		const sessions = this.getSessions();
		if (this.confirmingCloseId) {
			if (this.keybindings.matches(keyData, "tui.select.confirm")) {
				const closing = this.confirmingCloseId;
				this.confirmingCloseId = undefined;
				this.actions.onClose(closing);
			} else if (this.keybindings.matches(keyData, "tui.select.cancel")) {
				this.confirmingCloseId = undefined;
			}
			this.requestRender();
			return;
		}

		if (this.keybindings.matches(keyData, "tui.select.up")) {
			this.selectedIndex = Math.max(0, this.selectedIndex - 1);
		} else if (this.keybindings.matches(keyData, "tui.select.down")) {
			this.selectedIndex = Math.min(sessions.length - 1, this.selectedIndex + 1);
		} else if (this.keybindings.matches(keyData, "tui.select.confirm")) {
			const selected = this.selected(sessions);
			if (selected) this.actions.onSelect(selected.id);
		} else if (this.keybindings.matches(keyData, "tui.select.cancel")) {
			this.actions.onCancel();
		} else if (this.keybindings.matches(keyData, "app.session.delete")) {
			const selected = this.selected(sessions);
			if (selected) this.confirmingCloseId = selected.name ?? shortSessionId(selected.id);
		} else if (this.keybindings.matches(keyData, "app.session.rename")) {
			const selected = this.selected(sessions);
			if (selected) this.actions.onRename(selected.id);
		} else if (this.keybindings.matches(keyData, "app.session.abort")) {
			const selected = this.selected(sessions);
			if (selected) this.actions.onAbort(selected.id);
		}
		this.requestRender();
	}

	/** No cached rendering state. */
	invalidate(): void {}
}
