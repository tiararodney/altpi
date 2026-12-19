/**
 * Session switcher overlay: lists the sessions the SessionHost runs, with status, ownership, and
 * unread markers. Enter switches the UI to the selected session; Escape closes the overlay.
 */

import type { Component, Focusable } from "@earendil-works/pi-tui";
import type { KeybindingsManager } from "../../../core/keybindings.ts";
import type { HostedSessionInfo, HostedSessionStatus } from "../../../core/session-host.ts";
import { shortenHomePath } from "../../../utils/paths.ts";
import { theme } from "../theme/theme.ts";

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

export class SessionSwitcherComponent implements Component, Focusable {
	/** Set by TUI when focus changes. The list draws no cursor marker. */
	focused = false;
	private sessions: HostedSessionInfo[];
	private currentId: string;
	private keybindings: KeybindingsManager;
	private onSelect: (sessionId: string) => void;
	private onCancel: () => void;
	private requestRender: () => void;
	private selectedIndex = 0;

	constructor(
		sessions: HostedSessionInfo[],
		currentId: string,
		keybindings: KeybindingsManager,
		onSelect: (sessionId: string) => void,
		onCancel: () => void,
		requestRender: () => void,
	) {
		this.sessions = sessions;
		this.currentId = currentId;
		this.keybindings = keybindings;
		this.onSelect = onSelect;
		this.onCancel = onCancel;
		this.requestRender = requestRender;
		const index = sessions.findIndex((session) => session.id === currentId);
		if (index >= 0) this.selectedIndex = index;
	}

	render(width: number): string[] {
		const lines: string[] = [` ${theme.fg("accent", "Sessions")} ${theme.fg("muted", `(${this.sessions.length})`)}`];
		for (const [index, session] of this.sessions.entries()) {
			const name = session.name ?? session.id.slice(0, 8);
			const current = session.id === this.currentId ? " (current)" : "";
			const unread = session.unreadCount > 0 ? ` · ${session.unreadCount} new` : "";
			const identity = describeIdentity(session);
			const line = ` ${index === this.selectedIndex ? "▸ " : "  "}${STATUS_MARKERS[session.status]} ${name}${current} · ${session.status}${unread}${identity ? ` · ${identity}` : ""} · ${shortenHomePath(session.cwd)}`;
			lines.push(index === this.selectedIndex ? theme.fg("accent", line) : line);
		}
		lines.push(theme.fg("muted", " Enter switches · Esc closes"));
		return lines.map((line) => line.slice(0, width));
	}

	handleInput(keyData: string): void {
		if (this.keybindings.matches(keyData, "tui.select.up")) {
			this.selectedIndex = Math.max(0, this.selectedIndex - 1);
		} else if (this.keybindings.matches(keyData, "tui.select.down")) {
			this.selectedIndex = Math.min(this.sessions.length - 1, this.selectedIndex + 1);
		} else if (this.keybindings.matches(keyData, "tui.select.confirm")) {
			const selected = this.sessions[this.selectedIndex];
			if (selected) this.onSelect(selected.id);
		} else if (this.keybindings.matches(keyData, "tui.select.cancel")) {
			this.onCancel();
		}
		this.requestRender();
	}

	/** No cached rendering state. */
	invalidate(): void {}
}
