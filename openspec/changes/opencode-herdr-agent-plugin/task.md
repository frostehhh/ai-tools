# Task

Build an opencode V2 server plugin (Effect API) that lets an opencode conversation spawn and coordinate other opencode agents in Herdr panes, tabs, or workspaces, and keeps track of which agents belong to which conversation.

## Goals

- **Spawn**: tool creates Herdr layout + starts opencode agent in it, optionally with an initial task prompt.
  - Placement: `tab` | `pane` | `workspace`.
  - Default: new tab in caller's workspace, no focus change.
  - Fallback when caller pane not found (e.g. conversation not in Herdr): configurable (`workspace` | `error`), default `workspace`.
- **Configurable defaults**: plugin `options` in `opencode.json(c)` (placement, pane direction, focus, fallback, Herdr binary path, link mode). Precedence: tool input > plugin options > built-in defaults. Tool description reflects active defaults.
- **Track relationships** between parent conversation and spawned agents:
  - Keyed by opencode session ID (stable across pane moves, Herdr restarts, reopening parent in another tab).
  - Survives Herdr server/computer restart.
  - Parent reopened in any tab/pane still finds its agents.
  - Model stays aware of its agents (also after compaction).
- **Coordinate**: list agents with live status/location, send prompts, wait for result, close only plugin-created layout, child → parent reporting.
- **Recover**: reopen an agent whose pane is gone.

## Tools (initial set)

| Tool | Purpose |
|---|---|
| `herdr_spawn` | Create layout, create session, start agent, optional task |
| `herdr_agents` | List this conversation's agents + status + location |
| `herdr_send` | Prompt an agent |
| `herdr_wait` | Wait for agent to settle, return last response |
| `herdr_close` | Close plugin-created pane/tab/workspace |
| `herdr_open` | Reopen agent session in new tab |
| `herdr_report` | Child sends result to its parent |

## Constraints

- opencode V2 plugin API only (no V1). Effect API (`@opencode/plugin/effect`, Effect `Schema` tool I/O).
- Plugin runs in opencode background service, not in a Herdr pane: no `HERDR_PANE_ID` / `--current`; caller resolved via session ID.
- Herdr controlled via its CLI (`herdr` 0.9.5); IDs parsed from JSON responses.
- Spawn/close gated by opencode permission checks. Never close layout the plugin didn't create for that parent.

## Out of scope

- Non-opencode agent kinds (claude, codex, ...).
- Remote Herdr machines (`--machine`).
- Herdr worktree creation.
- TUI/GUI plugin parts.

## Open questions

- Link mode default: `metadata` only vs native `parentID` (pending spike: picker visibility, child navigation, cascade delete).
- Plugin location: own repo (like `opencode-summary`) vs inside `ai-tools`.
- Ship all tools at once or spawn/list first.
