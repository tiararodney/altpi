/**
 * Session strip for the footer: one line above the footer listing the hosted sessions when more
 * than one is running, with status markers, unread counts, and the active session highlighted.
 */

import { type Component, truncateToWidth } from "@earendil-works/pi-tui";
import type { HostedSessionInfo, HostedSessionStatus } from "../../../core/session-host.ts";
import { shortSessionId } from "../../../core/session-host.ts";
import { theme } from "../theme/theme.ts";

const STATUS_MARKERS: Record<HostedSessionStatus, string> = {
	starting: "…",
	running: "●",
	idle: "○",
	attention: "!",
	error: "×",
};

export class SessionStripComponent implements Component {
	private getSessions: () => HostedSessionInfo[];
	private getCurrentId: () => string;

	constructor(getSessions: () => HostedSessionInfo[], getCurrentId: () => string) {
		this.getSessions = getSessions;
		this.getCurrentId = getCurrentId;
	}

	render(width: number): string[] {
		const sessions = this.getSessions();
		if (sessions.length < 2) return [];
		const currentId = this.getCurrentId();
		const parts = sessions.map((session) => {
			const name = session.name ?? shortSessionId(session.id);
			const unread = session.unreadCount > 0 ? `(${session.unreadCount})` : "";
			const text = `${STATUS_MARKERS[session.status]} ${name}${unread}`;
			return session.id === currentId ? theme.fg("accent", `[${text}]`) : theme.fg("dim", ` ${text} `);
		});
		return [truncateToWidth(parts.join(""), width, "…")];
	}

	/** No cached rendering state. */
	invalidate(): void {}
}
