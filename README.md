> EXPERIMENTAL FORK OF PI! This fork optimizes rendering of the coding agent for
> transactional workflows on plain-text virtual terminals. Enable via
> `PI_VT_TEXT=1`.
>
> (renders exactly as shown below)
> ```
> =TRANSACTION #1======================================
> USER> Tell me a joke
>
> ASSISTANT> I am German.
>
> =TRANSACTION #2======================================
> USER> What keymap is configured?
>
> ASSISTANT (THINKING)> The user wants me to determine the current keymap.
>
> ASSISTANT (TOOL bash)> kbdcontrol -d (timeout 10s)
>
> usr/share/syscons/keymaps/german.iso.kbd
> Took 0.0s
>
> ASSISTANT> The keymap is configured to german.iso.kbd
> ```

<h1 align="center">altpi</h1>

<p align="center">
  A permanent fork of <a href="https://pi.dev">pi</a>, the minimal, extensible agent harness —
  with concurrent sessions, per-session scoping, and session orchestration.
</p>

**altpi** is pi, made to run more than one conversation at a time. Everything that is not
listed below is upstream pi's, unchanged, and documented at [pi.dev/docs](https://pi.dev/docs/latest);
this README links there instead of repeating it.

## What makes this fork different

### Multiple sessions in one process

Sessions no longer end when you leave them. `/new`, `/resume`, `/fork`, and `/import` switch
views while the previous session keeps running in the background; `/sessions` (or `alt+s`)
switches between them, `alt+shift+right`/`alt+shift+left` cycle, and a footer strip tracks
status, ownership, and unread output. A background session that finishes a turn or waits for
a confirmation is marked, and its prompts wait until you switch to it. See
[packages/coding-agent/docs/sessions.md](packages/coding-agent/docs/sessions.md).

### Per-session configuration

Each session carries its own configuration layer in its file: MCP servers, extensions, and
options (model, tools). It wins over user and project configuration and travels with the
session, so a session's scope survives resume, fork, and import. Seed it with
`--session-mcp-config`/`--session-extensions`, edit it with `/mcp` and `/session-config`.
Session files from elsewhere arrive unconfirmed and apply only after you accept them.

### Session orchestration

A session can spawn and drive other sessions through the `sessions_*` tools (off until
enabled with `--tools +sessions_spawn,...`): spawn scoped sessions (`sessions_spawn` with a
`sessionConfig`), steer them (`sessions_send`), and get notified when they need attention —
the push lands in the owning session's conversation, with `sessions_wait` for polling. Spawn
policy (`maxChildren`, `childrenCanSpawn`, `allowDrive`) lives in the session's
`config.orchestrator`. The intended deployment maps one session to one self-directed agent
on one host; see [docs/design/session-orchestration](docs/design/session-orchestration).

### Transactional VT rendering

The original fork work: `PI_VT_TEXT=1` renders the conversation as numbered transactions on
plain-text virtual terminals, as in the example above.

## Getting started

altpi publishes to the registry as
[`@tiararodney/altpi-coding-agent`](https://npm.code.tiararodney.com). Point npm at it once:

```bash
npm config set @tiararodney:registry https://npm.code.tiararodney.com
npm install -g --ignore-scripts @tiararodney/altpi-coding-agent
```

The command is `altpi`. It requires Node.js 22.19 or newer. Run it in the directory where
it should work and `/login` inside to connect a provider — same as
[upstream](https://pi.dev/docs/latest). `altpi update self` keeps it current: the version
check reads this registry, and the install resolves through it.

## Relationship to pi

This is a permanent fork: I do not merge the features upstream and upstream does not review
them. I do track upstream closely and rebase onto it regularly, which shapes how the
differences are written — new concepts live in new files, existing files get thin hooks, and
the session format stays backward compatible. When this README is silent about a behavior,
the answer is upstream's.

| Topic | Where |
|---|---|
| Tools, extensions, MCP, skills, themes, TUI | [pi.dev/docs](https://pi.dev/docs/latest) |
| Multi-session, session config, orchestration | [sessions.md](packages/coding-agent/docs/sessions.md), [session-format.md](packages/coding-agent/docs/session-format.md), [design docs](docs/design/session-orchestration) |
| Extension API | [extensions.md](packages/coding-agent/docs/extensions.md) (same as upstream; `ctx.sessions` is added) |

## Packages

The monorepo is upstream's. Only the coding agent is published under our name; its
dependencies (`@earendil-works/pi-ai`, `pi-tui`, `pi-agent-core`, …) are upstream's packages
and resolve from the public registry.

| Package | Description |
|---------|-------------|
| **[@tiararodney/altpi-coding-agent](packages/coding-agent)** | The agent CLI: pi + the differences above |
| [@earendil-works/pi-ai](packages/ai) | Unified multi-provider LLM API — upstream |
| [@earendil-works/pi-agent-core](packages/agent) | Agent runtime — upstream |
| [@earendil-works/pi-tui](packages/tui) | Terminal UI library — upstream |
| [@earendil-works/chord](packages/chord) | Object runtime — upstream |

## Maintenance

`origin` is upstream (`earendil-works/pi`), `fork` is mine. Feature branches are stacked and
rebased onto `origin/main` before each slice and before releases; conflicts are expected in
`interactive-mode.ts` and stay small because of the thin-hooks rule. `npm run check` gates
every commit. The slice plan and its decision log live in
[docs/design/session-orchestration](docs/design/session-orchestration).

## Development

```bash
npm install --ignore-scripts  # Install all dependencies without running lifecycle scripts
npm run build         # Refresh model data, then build all packages
npm run check         # Lint, format, and type check
./test.sh            # Run tests (skips LLM-dependent tests without API keys)
./pi-test.sh         # Run altpi from sources (can be run from any directory)
```

Permission boundaries, containerization, supply-chain hardening, and session sharing are
upstream topics, unchanged here:
[containerization](packages/coding-agent/docs/containerization.md),
[security](packages/coding-agent/docs/security.md), upstream
[README](https://github.com/earendil-works/pi).

## License

[MIT](LICENSE), as upstream. This fork is not affiliated with or endorsed by Earendil Works.
