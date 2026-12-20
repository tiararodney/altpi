# Slice 4: Orchestrator Extension

Tools that let a model spawn, drive, and observe other sessions, with push
notifications.

## Problem

A model in one session should be able to delegate work: create a session with a
narrower scope, let it run, steer it, and hear when it finishes or gets stuck. The
model needs a tool surface for that and a way to be told about events without polling
forever.

## Shape: extension tools, not MCP

The surface is extension-registered tools (the `registerTool` API), not an MCP server.
An MCP server would be a separate process that has to call back into pi anyway; the
extension is in-process and reaches `ctx.sessions` (slice 2) directly. Tools are only
registered in sessions where the extension is enabled, which is itself part of the
scoping story. The tool names carry a `sessions_` prefix to read like a namespace.

If a real MCP surface is ever needed (to expose pi sessions to a foreign client), the
host API is the right backend for that server; it is not needed for this slice.

## Tools

- `sessions_spawn(options)` -> session id. `options`: `cwd`, `prompt` (first message),
  `sessionConfig` (slice 1 block: tools, MCP servers, extensions), `model`,
  `thinkingLevel`, `name`, `notify` (push on attention, default true). The spawn sets
  `owner` to the calling session. The child starts working immediately with `prompt`.
- `sessions_send({ sessionId, prompt })`: queue a prompt in a child session. Queued
  prompts are the normal steering mechanism (`AgentSession.prompt()` already queues).
- `sessions_abort({ sessionId })`: abort the current turn.
- `sessions_wait({ sessionIds?, timeoutSeconds })`: long-poll; returns the events that
  occurred (status changes, settle, attention reasons) since the last call, or times
  out empty. This is the pull half.
- `sessions_status({ sessionId })` and `sessions_list()`: status, counters, owner,
  cwd, name, token usage.
- `sessions_read({ sessionId, limit? })`: tail of the child's transcript (its session
  entries), so the parent can see what the child actually did.
- `sessions_close({ sessionId })`: close a child.

All tools return plain data; errors are tool errors (unknown id, not owned, spawn
rejected). The owner check: by default a session may only drive sessions it owns.
Driving someone else's session is a policy flag on spawn (`allowDrive`), not the
default.

## Push notifications

Models cannot receive pushed tokens; push means the harness injects the event into the
driving session's context and can wake the model. Two mechanisms:

1. **Injection** (the push): when a child with `notify: true` settles, needs attention,
   or errors, the extension appends a `custom` entry to the owning session ("session B
   (fix-tests): needs attention — waiting for confirmation"), and, if the owning
   session is idle and the `autoWake` setting is on, submits a short prompt to wake the
   model ("session B needs attention; check `sessions_wait`"). Off by default per
   session; the orchestrator tool result of `sessions_spawn` reports what is armed.
2. **`sessions_wait`** (the pull): for models that prefer to block on a set of children
   instead of being woken.

Events are deduplicated with the wait cursor per (owner, child) pair, so injection and
`sessions_wait` do not double-report.

## Scoping and policy

Spawn policy lives in the owning session's config under `config.options` /
`config.orchestrator` (new optional block), so it travels with the session:

- `maxChildren`: spawn budget (default 8).
- `spawnScope`: a session-config template merged into every child spawn (e.g. "children
  never get `bash`"), plus a per-spawn delta on top.
- `childrenCanSpawn`: off by default (open decision 3).
- `allowDrive`: sessions (by owner) that may drive this one.

The template is the slice-1 `SessionConfig`; no new scoping language is introduced.

## Ownership and regularity

Spawned sessions are normal session files in the normal store. They carry `owner` in
the header, so the UI shows the badge (slice 3) and `sessions_list` can correlate. The
user can resume a child manually at any time and take over; the ownership relation
stays recorded and the parent keeps its tools working. That is the intent: children
look like regular sessions with an owner marker, not hidden worker state.

## Security

Tools that spawn and drive sessions can do anything a user could do, through the child.
Mitigations, all visible in the spawn result:

- The child's scope is what its session config says; a parent that wants delegation
  without shell access spawns children with `tools: ["read", "grep", "find"]`.
- The extension is off unless enabled per session (user, project, or session config),
  so only sessions meant to orchestrate get the tools.
- Confirmation integration: `sessions_spawn` respects the same permission extension
  surface as other tools (the `UIPromptKind` confirm flow), so a session with approval
  policy asks before spawning.

## Location

`packages/coding-agent/src/extensions/sessions/` (in-tree, like `extensions/mcp`),
behind the default-off extension flag. Once stable it can move out of tree; the only
core dependency is `ctx.sessions` from slice 2.

## Tests

- Spawn with scope: child header has config, owner set; child tools match the scope.
- Drive: `sessions_send` queues and runs in the child; `sessions_abort` aborts.
- Push: child settle with `notify` injects one entry into the parent; `autoWake` wakes
  an idle parent exactly once; wait cursor prevents duplicates.
- Policy: `maxChildren` enforced, `childrenCanSpawn` off blocks grandchild spawn,
  `allowDrive` gates driving non-owned sessions.

## Implementation notes (slice 4)

As built, in `src/extensions/sessions/` (built-in, tools `defaultActive: false` — the default-off
gate: the model gets them only via `--tools +sessions_...` or `defaultTools`):

- Tools: `sessions_list`, `sessions_status`, `sessions_read`, `sessions_spawn`, `sessions_send`,
  `sessions_abort`, `sessions_close`, `sessions_wait`. Scoping rides entirely in `sessionConfig`
  (tools, model, thinking level through `sessionConfig.options`), so `sessions_spawn` takes
  `{ prompt, identity, cwd, sessionConfig, notify }` — no separate model/name parameters.
- `sessions_spawn` is `facade.acquire`: get-or-create by `identity` (`user:...`), owner attributed
  to the calling session. Policy enforced in the tool layer: `maxChildren` (default 8),
  `childrenCanSpawn` (a child spawns only when its owner grants it), and `config.orchestrator.spawnScope`
  merges under the spawn's config (`mergeSessionConfigs`).
- Driving (`send`/`abort`/`close`) is owner-only; `config.orchestrator.allowDrive` on the target
  widens it to named owner session ids.
- The push: attention events of owned sessions are injected as a `custom` message (`sessions`) into
  the owner's conversation. `notify: false` on the child mutes it. `autoWake: true` on the owner
  turns the injection into the wake (`sendMessage(..., { triggerTurn: true })` while idle) instead
  of a separate prompt.
- `sessions_wait` long-polls a bounded event ring with a per-caller cursor; injected events advance
  the owner's cursor, so push and wait never double-report. First wait starts "from now".
- Not built yet: the planned structured `sessions_spawn` result ("what is armed"), per-child push
  routing to owners that are themselves background sessions across pi processes (XMPP bridges that),
  and cross-process push (the XMPP bridge covers that). The tool surface, policy, push, and wait
  cursor are unit-tested in `test/sessions-extension.test.ts` against a captured `pi` and a facade
  test double.
