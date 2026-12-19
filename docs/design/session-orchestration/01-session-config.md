# Slice 1: Session Config

Per-session configuration for MCP servers and extensions, stored in the session file.

## Problem

Configuration is keyed to directories, not to conversations. Pi reads user config from
`<agent-dir>` and project config from `<cwd>/.pi`; a session gets whatever its working
directory provides. Example: in one project, session A needs the `jira` MCP server and
a scratch extension, session B must not have them. Today both get the same set, and a
session resumed in another directory loses project config entirely. The orchestrator
(slice 4) needs exactly this: a spawned session is defined by its own toolset, MCP
servers, and options, regardless of directory.

## Solution

A third config layer, **session**, stored in the session header and merged with highest
precedence: user -> project -> session.

```json
{
  "type": "session", "version": 3, "id": "...", "timestamp": "...", "cwd": "/proj",
  "config": {
    "mcpServers": {
      "jira": { "url": "https://mcp.example.com/jira" },
      "internal-tools": { "enabled": false }
    },
    "autoEnableCodemode": false,
    "extensions": {
      "paths": ["./tools/scratch-ext.ts"],
      "disabled": ["codemode"]
    },
    "options": {
      "model": "anthropic/claude-sonnet-4-5",
      "thinkingLevel": "high",
      "tools": ["read", "grep", "find"],
      "excludeTools": ["bash"],
      "noTools": "builtin"
    }
  }
}
```

- `mcpServers` and `autoEnableCodemode` use the `mcp.json` shape unchanged.
- `extensions.paths` adds extension files or directories, resolved against the session
  cwd. `extensions.disabled` removes extensions by name or path key (the identity the
  resource loader already uses in diagnostics and source info).
- `options` persists the session's runtime options so a resumed or spawned session
  restores its scope: `model`, `thinkingLevel`, `tools`, `excludeTools`, `noTools`
  (same shapes as `CreateAgentSessionOptions`). On resume these are defaults; explicit
  CLI flags win.

### Merge rules

Identical to project-over-user, applied one layer up:

- A session entry replaces the entry below it (same name) entirely.
- A session entry without `command`, `url`, or `type` overrides only `enabled`,
  `exposure`, and `toolExposure` of the entry below it. `{ "internal-tools":
  { "enabled": false } }` turns off a user-level server in this session only.
- `extensions.paths` adds to the path list; `extensions.disabled` filters after all
  layers merge (it can disable user, project, builtin, or session-path extensions).
- Names that differ only in `-` and `_` still count as the same server; the session
  layer follows the existing rejection rules.

## Storage and editing

The config lives in the session header. `SessionManager` gains:

- `getSessionConfig(): SessionConfig | undefined`
- `setSessionConfig(config: SessionConfig)` (replaces the block)
- `patchMcpServerConfig(name: string, patch: McpServerConfigPatch, options?: { override?: boolean })`

Writes go through `_rewriteFile()`, which already exists for migrations and tree edits.
Edits are user-driven and rare, so a full rewrite is fine. Entries round-trip unknown
JSON fields on rewrite, so an older pi preserves a newer file's `config` block. No
session version bump: `config` is an optional header field.

"McpServerConfigPatch" mirrors `updateMcpServerConfig` in `extensions/mcp/config.ts`:
`enabled: true` and `exposure: "codemode"` are defaults and remove the key; with
`override`, a missing entry is created as an override-only entry.

## Load path changes

- `loadMcpConfig` (extensions/mcp/config.ts) accepts the session config block and reads
  it as scope `"session"` after the project file. `LoadedMcpConfig` marks session
  entries with `scope: "session"` and the session file as the `override`/write target
  for session-scope changes.
- `DefaultResourceLoader` merges `extensions.paths` into the extension path list with
  `source: "session"` metadata and applies `extensions.disabled` after merging. The
  seams already exist: `additionalExtensionPaths` for extra paths and
  `disabledBuiltinExtensions` for the filter pattern.
- The MCP extension receives the session config block through its session-start
  context (new field), so `extensions/mcp` stays free of `SessionManager` imports.

## Commands and CLI

- `/mcp` gains "Enable in this session" / "Disable in this session" alongside the
  project variants; the source column shows `session`. Session-scope changes are saved
  to the header via `patchMcpServerConfig`.
- `/session-config` shows the session config block and offers entry into editing
  (structured edits for MCP entries; the header JSON for anything else).
- New flags: `--mcp-config <file>` (merge a file's `mcpServers` into the session layer)
  and `--extensions <dir>` (repeatable, adds to `extensions.paths`). On a new session
  they seed the header; on a resumed session they patch it. Explicit flags are user
  intent, so they persist.

## Security

Session config can name MCP servers and extensions, which can execute code
(`env: { "X": "!command" }`, extension files). A locally created session is trusted
like local project config. A session file that arrives from elsewhere (`/import`, a
shared file) is not: its `config` is not applied until the user confirms it once (a
dialog listing the servers and extension paths it adds), and the confirmation is
recorded in the header (`config.trusted: true`). This is open decision 1 in the
README; the alternative is to strip config on import, which loses the orchestrator's
use case for imported sessions.

## Tests

- Merge precedence: user vs project vs session, replace-by-name, override-only entries,
  name-collision rejection.
- `patchMcpServerConfig`: create-override, remove-key-on-default, rewrite keeps other
  header fields and entry fields.
- Resource loader: session paths added, `disabled` filters all sources, diagnostics
  use `source: "session"`.
- Resume: `options` applied, CLI flags override, unknown `config` fields preserved on
  rewrite.
- Import gate: config not applied before confirmation, applied after.
