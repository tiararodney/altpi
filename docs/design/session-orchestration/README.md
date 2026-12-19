# Session Scoping and Orchestration Plan

Design for per-session configuration, concurrent sessions in one pi process, and a
model-driven session orchestrator. This directory is the plan; each slice below is
developed on its own branch.

## Endgame

A model in one session can spawn other sessions with per-session scoping and options,
drive them (send prompts, abort, read status), and receive push notifications when they
need attention or finish. Spawned sessions are ordinary sessions: same session store,
resumable and inspectable like any other, with an indicator showing which session owns
them.

Example trace: a model in session A spawns session B with `cwd: ./repo`, tools
`read, grep, find`, and the `docs` MCP server only. B runs in the background. When B
settles or hits a confirmation prompt, A is notified and can send B a follow-up prompt.
The user can open `/sessions`, switch to B, watch it, and take over.

## Slices

| Slice | Branch | Contents |
|---|---|---|
| 1. Session config | `feat/session-config` | Third config layer (MCP + extensions + session options) stored in the session header. The scoping mechanism. |
| 2. Session host | `feat/session-host` | `SessionHost`: N concurrent sessions per process, programmatic spawn/drive/subscribe API, status and ownership model. |
| 3. Session manager UI | `feat/session-manager-ui` | TUI: session switcher, per-session status, owner badges, attention indicators. |
| 4. Orchestrator | `feat/session-orchestrator` | The extension: session tools for models, push notifications, spawn policy. |

Each slice lands with its design section from this directory, its implementation, and
tests. Slices are stacked: 2 builds on 1 (spawn passes session config), 3 and 4 build
on 2 (UI and tools are both clients of the host API).

## Branch and upstream sync strategy

`origin` is upstream (earendil-works/pi), `fork` is ours. We do not plan to merge our
features upstream; the goal is only that the fork rebases onto upstream with minimal
conflict. "Upstreamable shape" below means "rebases cleanly and reads like upstream",
not "will be offered upstream". So:

- One branch per slice, stacked as above. No feature work on `main`.
- Keep changes additive: new files per concept, thin hooks into existing code. Upstream
  files with heavy churn upstream (e.g. `interactive-mode.ts`) get the smallest possible
  diff; new UI lives in new files.
- No reformatting of untouched code, no renames, no drive-by fixes on feature branches.
- Rebase onto `origin/main` regularly, before starting each slice and before each
  release of ours. Conflicts should stay in the thin hooks.
- Follow AGENTS.md: `npm run check` after code changes, `./test.sh` for the package
  suites, targeted vitest runs while developing.
- Core-shaped pieces (session-config schema, host API) follow upstream's naming and
  layering so a rebase needs no rework; fork-only features (orchestrator) live in
  separate files a rebase never touches.

## Vocabulary

- **Session config**: the `config` block in the session header; the per-session config
  layer (slice 1).
- **Session host**: the process-level owner of concurrent sessions (`SessionHost`,
  slice 2). Not `SessionManager`, which remains the session-file store.
- **Hosted session**: one live session inside the host.
- **Owner**: the session that spawned another session. Absent owner means the user.
- **Attention**: a hosted session that is waiting for input, has a pending confirmation
  prompt, or failed.

## Open decisions

1. Security rule for session config in files that were not created locally (`/import`,
   copied session files). See `01-session-config.md`, "Security". Proposal: apply only
   after the user confirms the carried config once per session.
2. Orphan policy when an owning session closes while children run. Proposal: children
   keep running and are flagged as orphaned; closing them is explicit.
3. Whether spawned sessions can spawn sessions themselves, and with which limits.
   Proposal: off by default, enabled per spawn by the owner's policy.
