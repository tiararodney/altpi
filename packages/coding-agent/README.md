# @tiararodney/altpi-coding-agent

The [altpi](https://git.code.tiararodney.com) coding agent: [pi](https://pi.dev)'s agent CLI,
forked to run more than one conversation at a time. The command is `altpi`.

## What is different from pi

- **Concurrent sessions** — leaving a session no longer ends it. `/new`, `/resume`, `/fork`,
  and `/import` switch views while the previous session keeps running; `/sessions` switches
  between them and a footer strip tracks status, ownership, and unread output.
- **Per-session configuration** — each session carries its own MCP servers, extensions, and
  options (model, tools) in its session file, above user and project configuration. Seed it
  with `--session-mcp-config`/`--session-extensions`, edit it with `/mcp` and `/session-config`.
- **Session orchestration** — a session can spawn and drive other sessions with the
  `sessions_*` tools (enable with `--tools +sessions_spawn,...`), with push notifications when
  they need attention and a spawn policy in `config.orchestrator`.
- **Transactional VT rendering** — `PI_VT_TEXT=1` renders the conversation as numbered
  transactions on plain-text virtual terminals.

Everything else is upstream pi, unchanged: tools, extensions, MCP, skills, themes, and the
TUI are documented at [pi.dev/docs](https://pi.dev/docs/latest).

## Install

```bash
npm config set @tiararodney:registry https://npm.code.tiararodney.com
npm install -g --ignore-scripts @tiararodney/altpi-coding-agent
```

Requires Node.js 22.19 or newer. Run `altpi` in the directory it should work in and `/login`
to connect a provider, as in [pi's getting started](https://pi.dev/docs/latest). `altpi update
self` keeps it current; it reads this registry.

## More

The repository README covers the fork's design and maintenance, and
`docs/design/session-orchestration` holds the session model's design record. MIT licensed,
as upstream; not affiliated with or endorsed by Earendil Works.
