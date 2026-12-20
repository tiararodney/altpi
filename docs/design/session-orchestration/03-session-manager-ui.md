# Slice 3: Session Manager UI

Switch between live sessions in the TUI while the others keep running.

## Problem

The interactive mode binds to one session and tears it down on switch. The user wants
several sessions alive in one pi process: work in one, flip to another, come back.
Background sessions must keep running and surface when they need the user.

## Solution

The TUI becomes a client of `SessionHost` (slice 2) with a foreground session and a
switcher. The host keeps every session running; the UI renders the active one.

### Switching

- `/sessions` opens an overlay listing all hosted sessions: name (or first user
  message), session id, cwd, owner badge, status icon, and counters (running spinner,
  unread output, attention reason). Actions: switch, abort, close, rename.
- Keybindings, added to `APP_KEYBINDINGS` (never hardcoded): `app.session.next`,
  `app.session.previous`, `app.session.switcher`. Suggested defaults: `alt+]`,
  `alt+[`, `alt+s`.
- Switching calls `host.switchTo(id)`, then rebinds the UI to that session's runtime.
  The rebind path exists (`AgentSessionRuntime.setRebindSession`, the `/resume`
  handler); switching must not tear anything down. The transcript of the target
  session is rebuilt from its state, exactly as when resuming it.

### Keeping background sessions visible

- Footer shows the session strip when more than one session is hosted: short name or
  index per session, with a running dot and an attention mark, and the active one
  highlighted. With one session it stays as today.
- A background session that needs attention adds a notice line and a footer mark
  ("2 needs attention"). Optional beep/notification is a setting, off by default.
- Background output does not render while inactive; `unreadCount` shows in the strip
  and resets on switch.

### Owner badge

Sessions with `owner` from the header show an owner badge in the strip and in
`/sessions` ("owned by <session name>"). `/resume`'s session picker shows the badge
too, so spawned sessions look like regular sessions with a small marker, as intended.

### Exit flow

On exit with hosted sessions still working: one dialog, "N sessions are still running"
with the list; confirm shuts all down (`host.shutdown()`), cancel returns to work.
There is no detach: sessions live in this process. (Running a session in a detached
process would be a different feature; not in scope.)

### Integration changes

`interactive-mode.ts` keeps its rendering and input logic; the changes are the host
wiring (replace its single-runtime ownership), the overlay, and the footer strip.
Overlay and strip live in new files under `modes/interactive/components/`. The
existing single-session paths (`/new`, `/resume`, `/fork`, `/import`) route through
the host: `/new` and `/fork` create a hosted session and switch to it (the old session
stays alive), `/resume` and `/import` open one and switch. This is a behavior change:
leaving a session no longer ends it. `/quit` follows the exit flow above.

## Tests

- Switch rebinding: two scripted sessions, switch back and forth, both states intact,
  neither aborted.
- `/new` leaves the old session running (host lists both).
- Status in the strip follows host events (running dot, attention mark, unread reset).
- Exit dialog: confirm shuts down all sessions and emits `session_shutdown` for each;
  cancel leaves everything running.
- Keybindings resolve from `APP_KEYBINDINGS`, including user overrides.

## Implementation notes (slice 3)

As built, with the remaining gaps:

- All four flows (`/new`, `/resume`, `/fork`, `/import`) switch through `SessionHost` and keep the
  previous session running. `session_before_switch`/`session_before_fork` still veto; the leaving
  session gets no `session_shutdown` (it keeps running). In-memory sessions (`--no-session`) keep
  the replacement behavior for `/fork`: there is no file to extract a branch from.
- Extension `ctx.switchSession` is keep-alive (it routes through `handleResumeSession`), while
  `ctx.newSession` and `ctx.fork` keep the replacement contract (their `withSession`/stale-ctx
  semantics assume replacement). Wrapper replacements re-register with `host.adopt`, which drops
  the stale entry.
- Background UI: prompts and notices of a session that is not on screen are deferred (their
  promises wait) and flag `attention("prompt"/"notice")`; they run in order when the session
  becomes active (`gated-ui-context.ts`). Visual setters (widgets, footer, status, editor text,
  autocomplete, custom editor) defer the same way; `onTerminalInput` stays subscribed but silent
  while background and `getEditorText` answers empty. The gate is unit-tested in
  `test/gated-ui-context.test.ts`. Prompts follow their session: `suspend()` dismisses the open
  `select`/`confirm`/`input` dialogs and re-queues them for the session's return (their callers
  keep waiting). `editor` and `custom` dialogs cannot be dismissed programmatically, so switching
  stays blocked while one of those is open.
- `/sessions` (`app.session.switcher`, `alt+s`) lists hosted sessions with status, owner/identity
  badges, and unread counts; Enter switches, Esc closes, `app.session.delete` (`ctrl+d`) closes a
  session with confirmation (the file stays), `app.session.rename` (`ctrl+r`) renames it, and
  `app.session.abort` (unbound by default) aborts its turn. `app.session.next`/`previous` cycle:
  `alt+shift+right`/`alt+shift+left` are the defaults, with `alt+]`/`alt+[` as secondary bindings —
  `alt+[` cannot parse in classic terminals (`ESC [` is the CSI sequence prefix) and bracket
  keycaps vary by keyboard layout, so the arrows lead.
- The footer strip appears above the footer when more than one session is hosted; the `/resume`
  picker and the switcher show owner (`↑name`) and identity badges.
- Exit confirms when more than one session runs ("N sessions are still running") and shuts them
  all down on confirm; signal quits shut down without prompting.
