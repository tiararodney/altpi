# Slice 2: Session Host

Run multiple sessions concurrently in one pi process, with a programmatic API to spawn,
drive, and observe them.

## Problem

`AgentSessionRuntime` owns exactly one session. `/new`, `/resume`, and `/fork` tear the
old one down (`abort` -> `session_shutdown` -> `dispose`) before creating the next, and
`InteractiveMode` binds to that one session. Nothing can keep working in the background
while the user looks at another session, and there is no way for code (a tool, an
extension, the SDK) to run a second session at all. The orchestrator (slice 4) needs
exactly that: spawn a session, leave it running, talk to it later.

## Solution

`SessionHost` owns N runtimes instead of one. It is the single client of the
`CreateAgentSessionRuntimeFactory` machinery; the TUI and future tools become clients
of the host. Name note: `SessionManager` stays the session-file store; the host is the
process-level session owner.

### API surface

As implemented in `core/session-host.ts`:

```ts
class SessionHost {
  create(options: SpawnOptions): Promise<HostedSession>;  // unique identity enforced
  acquire(options: SpawnOptions): Promise<HostedSession>; // running, else its file, else new
  open(sessionPath: string, options?: OpenOptions): Promise<HostedSession>; // one runtime per file
  close(id: string): Promise<void>;     // normal teardown; owner close orphans children
  shutdown(): Promise<void>;
  list(): HostedSessionInfo[];
  get(id: string): HostedSession | undefined;
  findByIdentity(identity: string): HostedSession | undefined;
  switchTo(id: string): void;           // foreground for the attached UI; counts as seeing output
  active(): HostedSession | undefined;
  subscribe(fn: (event: HostEvent) => void): () => void;
  facadeFor(sessionId: string): SessionHostFacade;  // what that session's ctx.sessions returns
}

interface HostedSession {
  id: string;                           // session id (header id)
  runtime: AgentSessionRuntime;         // throws while the session is starting
  info(): HostedSessionInfo;            // snapshot: id, file, cwd, name, status, owner, orphaned, unread
  prompt(text: string, options?: PromptOptions): Promise<void>;
  abort(): Promise<void>;
  acknowledge(): void;                  // clears attention and unread
  attention(reason: AttentionReason): void;
}

type HostedSessionStatus = "starting" | "running" | "idle" | "attention" | "error";
type AttentionReason = "settled" | "prompt" | "orphaned" | "failed";

interface SessionHostFacade {           // ctx.sessions (optional on ExtensionContext)
  create(options?: Omit<SpawnOptions, "owner">): Promise<HostedSessionInfo>;  // owner = bound session
  acquire(options?: Omit<SpawnOptions, "owner">): Promise<HostedSessionInfo>; // get-or-create by identity
  send(sessionId, text, options?): Promise<void>;
  abort(sessionId): Promise<void>;
  close(sessionId): Promise<void>;
  list(): HostedSessionInfo[];
  get(sessionId): HostedSessionInfo | undefined;
  subscribe(fn: (event: HostEvent) => void): () => void;
}
```

`SpawnOptions` maps 1:1 onto `CreateAgentSessionOptions` and the session config block;
nothing new is invented. Spawn options ride the runtime factory as per-call
`sessionOptions`, so a spawned session's scope wins over the host process's CLI flags.
Config writes go through `runtime.session.sessionManager` (`setSessionConfig`,
`patchMcpServerConfig`); the sketched `HostedSession.updateConfig` was dropped as
redundant. `SessionHostFacade` has no `wait`: slice 4 builds its wait cursor on
`subscribe`. The header `identity` field and `acquire`/`findByIdentity` implement the
"one session per user" deployment (see the README's deployment model); fork and clone
drop the identity.

### Isolation and sharing

Each hosted session keeps its own `AgentSessionServices` (settings manager, resource
loader, extension runner, MCP connections). That is the existing per-cwd behavior of
`createAgentSessionServices`, and it is what makes slice 1 meaningful: two sessions in
the same directory can have different MCP servers and extensions. The `ModelRuntime`
(auth.json, models.json) is shared per agent dir; `createAgentSessionServices` already
accepts one.

Cost note: MCP servers are processes or HTTP connections per session. Two sessions
with the same server run two connections. Sharing them across sessions is not worth
the coupling while per-session config can differ; revisit only if the count matters.

### Status and attention

`status` derives from the session's own events and state; the host does not poll:

- `starting`: created, the runtime is still being built.
- `running`: a turn is in progress (`turn_start` ... before `agent_settled`).
- `attention`: the turn settled (the "finished, your move" case), a confirmation or
  input prompt is pending (`attention("prompt")` from the UI layer), the session is
  orphaned (its owner closed), or it failed to start.
- `idle`: fresh, or attention acknowledged.
- `error`: the spawn failed. Turn-level failures have no distinct event in `AgentEvent`
  yet; they surface as a settled turn.

A session that an extension keeps turning (for example by answering a settled event
with a new prompt) goes back to `running`; extensions driving their own sessions is
supported behavior, not an anomaly. `attention` after settle is cleared by the next
prompt or by `acknowledge()` (which `switchTo` counts as).

### Events

The host multiplexes every session's `AgentSessionEvent` into `HostEvent` with the
session id. Clients filter by id. Background sessions need no transcript buffering:
switching the UI to a session rebuilds its transcript from session state through the
existing rebind path (the same thing `/resume` does today). Only counters
(`unreadCount`) and status accumulate while a session is in the background.

### Lifecycle

- `close(id)` runs the existing teardown for that one session: `abort` ->
  `session_shutdown` -> `dispose`, plus MCP server shutdown. Others keep running.
- `shutdown()` closes all sessions; the exit flow (slice 3) decides what to ask.
- Ownership: closing a session that owns children follows the orphan policy (open
  decision 2, default: children keep running and show `attention` with reason
  "orphaned"). Closing an owned session does not touch its owner.
- One runtime per session file: `open` of a file that is already hosted returns the
  existing hosted session. This keeps the file single-writer.

### Ownership metadata

The session header gains `owner?: { kind: "session"; sessionId: string; name?: string }`
(absent means the user), set by `create` when `parentSession`/`owner` is passed. It is
metadata only; `parentSession` keeps its meaning (fork/clone lineage). Slice 3 shows it
as a badge; slice 4 sets it on spawn.

### Where it lives

`packages/coding-agent/src/core/session-host.ts` (new file), plus small changes:
`agent-session-runtime.ts` needs no change (the host composes it), `sdk.ts` exports the
host for embedders, and `interactive-mode.ts` switches from owning its runtime to
holding a host (slice 3). The extension surface for slice 4 (`ctx.sessions`) is added
here as a facade over the host, so the orchestrator never imports core internals.

## Tests

- Spawn with session config: header written, services isolated (two sessions, two MCP
  sets), shared `ModelRuntime`.
- Status transitions from a scripted session: starting -> running -> idle, attention
  after settle, attention on pending prompt, back to running on extension-driven turn.
- Event multiplexing: listeners see all sessions with correct ids; unsubscribe works.
- Lifecycle: close one keeps others; shutdown closes all; owner close orphans children
  (flag set); reopening an already-hosted file returns the same instance.
