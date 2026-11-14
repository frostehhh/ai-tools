---
date: 2026-11-07T23:32:45+08:00
git_commit: 6661ea508d7e3ab126a478c54ec1495cf56dcce4
branch: main
repository: ai-tools
---

## Research Question

1. How Herdr knows which opencode session runs in a pane, and what it does with that link (status, restore).
2. What the Herdr CLI/socket API offers for creating tabs/panes/workspaces, starting agents, closing layout, and observing changes — request params, JSON result shapes, errors.
3. What survives a Herdr server/computer restart (layout, IDs, agent sessions, metadata tokens).
4. How opencode V2 models session relationships (`parentID`, `metadata`), how they are queried, mutated and deleted, and how the subagent tool and permissions relate to child sessions.
5. What the opencode V2 Effect plugin API exposes for tools, sessions, permissions, storage, options, events, and running external processes.
6. Where a server plugin's code runs relative to Herdr panes (env, PATH, socket reachability).
7. How existing local plugins and Herdr-related code are structured, packaged, loaded, and tested.

## Research Methodology (verbatim)

This document will remain objective and factual. It does not contain any recommendations or implementation suggestions.
Open questions will not ask Why things haven't been built or what should be built in the future.

There is no "implementation" section - that is intentional.

## Summary

Herdr already tracks opencode sessions per pane. Its managed opencode integration (v13, files under `~/.config/opencode/`) reports an `agent_session` reference over Herdr's socket, which appears in `herdr agent list` / `pane get` as `agent_session.value = ses_…`. The integration deliberately reports the **root** session: it walks `parentID` until it reaches a session without a parent, and child-session permission/form prompts count as "blocked" for the root's pane. In a live test, a pane opened directly on a child session got no Herdr session reference at all, while a root session was reported within seconds. After a Herdr server restart, Herdr restores workspaces/tabs/panes/layout from `~/.config/herdr/session.json` and resumes each opencode pane with `opencode --session <id>` using that stored reference.

The Herdr CLI (0.9.5) creates layout with `tab create`, `workspace create`, `pane split` and starts agents with `agent start <name> --kind <kind> --pane <id> -- <args>`. Every command returns a `{id, result:{type,…}}` envelope; failures are `{id, error:{code,message}}` on stderr with exit 1. Pane IDs are workspace-qualified, change on cross-workspace moves, and are not reused. Change events exist (`pane.closed`, `tab.closed`, `pane.moved`, `pane.agent_status_changed` …) but only on the raw socket (`events.subscribe` / `events.wait`), not as CLI commands. Pane/workspace metadata tokens exist but are not restored after a restart.

opencode V2 sessions form a tree through an optional `parentID` that is set only at creation (`POST /api/session`), is not patchable, and drives cascade deletion (`DELETE` removes children). `GET /api/session?parentID=<id>|null` filters by parent. `metadata` is a free-form JSON object that is patchable and emits `session.metadata.updated`. The subagent tool creates child sessions; child agents use their own configured permissions, while session-scoped rules are copied to children at creation. On this machine, 10 of 54 sessions are children (all `general`/`explore` subagents).

The Effect plugin API (`@opencode/plugin/effect` 2.2.6, `effect` 4.1.0) registers tools through `ctx.tool.transform`, whose executors receive `{sessionID, agent, messageID, id, progress}`. The session domain exposes create/get/list/update/remove/prompt/synthetic/context/wait/instructions; `permission.assert`, plugin-scoped `storage`, and `options` are available. There is no plugin API for running processes; `effect/process` exists but needs a platform spawner layer. The plugin runs in the opencode background service (`opencode-cli serve --service`, launched by the opencode Desktop app). That process has no `HERDR_*` env vars but reaches Herdr through the default socket. The only existing local plugin, `opencode-summary`, is a TUI-only Promise-API package in its own repo, built with Bun and tested with `bun test`.

## Detailed Findings

### 1. Herdr links each pane to an opencode *root* session through its managed integration

Herdr does not inspect opencode itself. A managed integration pushes session references to Herdr's socket. `herdr integration status` reports `opencode: current (v13) (~/.config/opencode/plugins/herdr-agent-state.js)`. Three files are involved, each marked "installed by herdr / managed by herdr":

```text
~/.config/opencode
├── plugins/herdr-agent-state.js   # server-side reporter; active only for `opencode run` / mini (ownsLocalLifecycle)
├── herdr-tui-session.js           # TUI reporter (V1 + V2 branches); owns reporting in full TUI mode
├── herdr-opencode/tui.js          # V2 entry; re-exports ../herdr-tui-session.js
└── cli.json                       # "plugins": ["./herdr-opencode", "opencode-summary"]
```

Both reporters speak newline-delimited JSON directly to the socket instead of calling the CLI. They read the pane from `HERDR_PANE_ID` and the socket from `HERDR_SOCKET_PATH`, tag every request `source: "herdr:opencode"`, `agent: "opencode"`, and ignore failures after a 500 ms timeout (`herdr-agent-state.js:61-103`, `herdr-tui-session.js:13-63`). They do nothing unless `HERDR_ENV=1` and both variables are set (`herdr-agent-state.js:136-143`, `herdr-tui-session.js:74,407`). In effect, only opencode processes started inside a Herdr pane report.

#### The reported session is always the root of the routed session

The V2 TUI branch reads the current route and reports the root of its session. `root()` walks `parentID` until it reaches a session with no parent (`herdr-tui-session.js:424-438`):

```text
current()
  route = ui.router.current()
  if route is a session: return root(route.sessionID)

root(id)
  loop: session = cache.get(id)
        if no parentID → return id
        id = session.parentID
```

Blocking state is computed across the root's family. `reconcileBlockers` collects permission and form items from `selected` and `session.family(selected)` (`herdr-tui-session.js:477-494`). Events whose session's root is the selected session can mark the pane `blocked` (`herdr-tui-session.js:556-571`). Working/idle transitions apply only to the selected root itself (`:572-584`). The server reporter has the same intent: "Track child sessions so their events cannot replace the pane's root session" (`herdr-agent-state.js:15-24`).

```mermaid
flowchart LR
  TUI["opencode TUI in pane wB:p1<br/>route: ses_child (parentID=ses_root)"] -- "root() walks parentID" --> R["ses_root"]
  R -- "pane.report_agent_session<br/>agent_session_id=ses_root" --> H[(Herdr server)]
  H -- "agent list / pane get" --> J["agent_session.value = ses_root"]
```

#### Observed: a child session opened directly in a pane gets no Herdr session reference

A live test on 2026-11-07 used throwaway sessions in `/tmp/oc-herdr-test` (since deleted): a root parent and a child created with `parentID`. Each was opened in a new Herdr tab with `opencode --session <id>`.

| Pane shows | `agent_session.value` reported by Herdr |
|---|---|
| Root session opened directly | the root's ID (within ~8 s, no prompts sent) |
| Child session opened directly (via `agent start --kind opencode -- --session <child>` and via `opencode --session <child>`) | **none** (checked after 8 s and 12 s) |
| Child view, after pressing `up` to navigate to the parent | the parent's ID |

This is consistent with `root()` returning `undefined` when the parent is not in the TUI's session cache (`herdr-tui-session.js:428-429`). The reason was inferred from code, not traced at runtime.

Herdr exposes the stored reference as `agent_session: {source, agent, kind: "id"|"path", value}` on `PaneInfo` and `AgentInfo`. A live example is `{"agent":"opencode","kind":"id","source":"herdr:opencode","value":"ses_e498e9b73ffe6lK3QiFq1OCiCY"}` for pane `wB:p1`. Manually launched opencode panes have no `name`. Named agents exist only when started with `herdr agent start <name>`; names match `[a-z][a-z0-9_-]{0,31}`, are unique among live agents, and are cleared when the agent exits (Herdr `cli-reference.mdx:355`).

#### Testing patterns

These are Herdr-managed files outside both repos, with no local tests. Reinstalling the integration overwrites them (header comments, `herdr-agent-state.js:1-5`).

### 2. The Herdr CLI creates layout and starts agents, returning typed JSON envelopes

Each layout command returns the IDs needed for the next step. Shapes come from `herdr api schema --json` (protocol 22):

| CLI | Socket method | `result.type` | Result fields |
|---|---|---|---|
| `tab create [--workspace ID] [--cwd] [--label] [--env K=V] [--focus\|--no-focus]` | `tab.create` | `tab_created` | `tab: TabInfo`, `root_pane: PaneInfo` |
| `workspace create [--cwd] [--label] [--env] [--focus\|--no-focus]` | `workspace.create` | `workspace_created` | `workspace`, `tab`, `root_pane` |
| `pane split [<pane>] --direction right\|down [--ratio] [--cwd] [--env] [--focus\|--no-focus]` | `pane.split` | `pane_info` | `pane: PaneInfo` |
| `agent start <name> --kind K --pane ID [--timeout MS] [-- args]` | `agent.start` | `agent_started` | `agent: AgentInfo`, `argv: string[]` |
| `agent list` / `agent get` | `agent.list` / `agent.get` | `agent_list` / `agent_info` | `agents[]` / `agent` |
| `pane get` / `pane list` / `tab list` / `workspace list` | … | `pane_info` / `pane_list` / `tab_list` / `workspace_list` | … |
| `api snapshot` | `session.snapshot` | `session_snapshot` | `workspaces[]`, `tabs[]`, `panes[]`, `layouts[]`, `agents[]`, focus IDs |
| `pane close` / `tab close` / `workspace close [--group]` | `*.close` | generic `ok` (observed for `tab close`) | — |

Key object fields:

```text
PaneInfo      { pane_id, terminal_id, workspace_id, tab_id, focused, agent_status, revision,
                agent?, agent_session?, cwd?, foreground_cwd?, label?, restore_error?, tokens?, … }
TabInfo       { tab_id, workspace_id, number, label, focused, pane_count, agent_status }
WorkspaceInfo { workspace_id, number, label, focused, pane_count, tab_count, active_tab_id, agent_status, tokens?, worktree? }
AgentInfo     { terminal_id, agent_status, workspace_id, tab_id, pane_id, focused, revision,
                name?, agent?, agent_session?, interactive_ready?, launch_pending?, state_change_seq?, … }
AgentStatus   idle | working | blocked | done | unknown
```

Request notes:
- Create commands accept `env` maps. Herdr-managed variables (`HERDR_ENV`, `HERDR_PANE_ID`, `HERDR_TAB_ID`, `HERDR_WORKSPACE_ID`, `HERDR_SOCKET_PATH`) win over caller-provided values (`socket-api.mdx:253-257`).
- `focus` defaults to `false` on all three create methods. `pane.split` has no `label`; panes are labelled with `pane rename`.
- `agent.start` requires `name`, `kind`, `pane_id`. `timeout_ms` must be >3000 and ≤300000 (default 30000). The pane must already be an idle shell at its prompt; `agent start` never creates layout. The `opencode` kind's canonical executable is `opencode` (`agents.mdx:26`). Arguments after `--` are "passed unchanged to that executable" (`agent-automation.mdx:44`). The actual argv comes back in `result.argv` (`cli-reference.mdx:355-357`). Observed: `agent start herdr-test-child --kind opencode --pane wB:p5 -- --session ses_…` returned `"argv":["opencode","--session","ses_…"]` with `agent_status: "idle"` and no `agent_session` yet. A start that hits a blocking UI returns `agent_not_ready` while keeping the name.
- Closing a workspace's last tab closes the workspace. `tab close` can return `confirmation_required`, and `workspace close` on a grouped primary returns `workspace_group_close_required` (`cli-reference.mdx:184,199`).

Errors are `{"id":…, "error":{"code","message"}}` on stderr with exit status 1; syntax errors exit 2. An observed example is `herdr pane get ""` → `{"error":{"code":"pane_not_found",…}}`. Documented codes include `agent_not_ready`, `agent_blocked`, `agent_prompt_stalled`, `timeout`, `invalid_params`, `agent_not_running`, `confirmation_required`, `workspace_group_close_required`.

Pane IDs are opaque `w<ws>:p<n>` handles that are never reused. A cross-workspace `pane move` assigns a new ID and emits `pane.moved` with `previous_pane_id` (`socket-api.mdx:292-295`).

#### Change events exist only on the raw socket

The CLI has no `events` group. The socket methods are `events.subscribe` (stream; `subscription_started`, then pushed lines; no replay; overrun → `events_lost`) and `events.wait` (one match, `wait_matched`) (`socket-api.mdx:789-817`). Relevant types are `pane.{created,closed,moved,exited,agent_detected,agent_status_changed}`, `tab.{created,closed}` and `workspace.{created,closed}`. Payloads include `pane_closed {pane_id, workspace_id}`, `tab_closed {tab_id, workspace_id}`, and `pane_moved {previous_pane_id, pane, …}`. The CLI's blocking helpers are `agent wait` and `pane wait-output`.

#### Metadata tokens are visible but ephemeral

`pane report-metadata --source ID --token NAME=VALUE` and `workspace report-metadata` attach up to 32 tokens (names `^[A-Za-z0-9_-]{1,32}$`, values ≤80 characters, optional `ttl_ms`). They appear as `tokens` on pane, agent and workspace get/list/snapshot (`socket-api.mdx:755-771`). Tokens are **not restored** after a server restart (`:769`). No tokens are currently set, so the field is absent from live output.

#### Testing patterns

N/A. This is an external binary with no tests in either repo.

### 3. A Herdr server restart restores layout and resumes opencode panes into their reported session

Herdr's default config enables native agent resume:

```toml
[session]
# Resume supported AI-agent panes into their native conversation sessions after
# a Herdr server restart. Requires official integrations that report session refs.
# resume_agents_on_restore = true
# startup_per_agent_delay_ms = 100
```

`~/.config/herdr/config.toml` does not override it. On restart, processes are gone. Workspaces, tabs, panes, cwd, layout and focus are restored from `~/.config/herdr/session.json`, and eligible agent panes resume once a client attaches (`session-state.mdx:13,31-33,86`). For opencode, resume runs `opencode --session <id>` (min integration v5; v13 installed) (`session-state.mdx:106`). Missing, invalid, duplicated or stale references restore as plain shells (`:113`). A custom `resume_argv` reported by an integration takes precedence (`socket-api.mdx:692`).

What persists and what does not:

| Item | After server restart |
|---|---|
| Workspaces / tabs / panes / layout / cwd | Restored |
| opencode conversation in a pane | Resumed via `opencode --session <agent_session.value>` |
| Pane `agent_session` reference | Persisted in `session.json` per pane |
| Public IDs | **Preserved** (observed): all 5 workspace, 10 tab and 10 pane IDs were identical before and after a restart |
| Agent `name` | Not documented as persisted (names follow live agents) |
| Metadata tokens | Not restored |
| `terminal_title` | Ephemeral |

Restart test, 2026-11-07:
1. The user ran `herdr api snapshot` before and after `herdr server stop` followed by `herdr`.
2. The new server (PID 52178) started at 23:58:45 local, and its log recorded `session restore evaluated event="persist.restore" outcome="ok" workspaces=5` (`~/.config/herdr/herdr-server.log`).
3. Comparing the two snapshots: workspace IDs and labels, tab IDs and labels, and pane IDs with each pane's `(cwd, agent_session.value)` were **identical**.
4. Every opencode pane came back attached to the same session ID, including this conversation's pane `wB:p1`.

#### Testing patterns

N/A (external).

### 4. opencode sessions form a `parentID` tree that is fixed at creation and deleted as a unit

The session HTTP API (OpenAPI 3.1, `GET /openapi.json` on the local service) defines these relationships:

```text
POST   /api/session                  create { id?, parentID?, title?, agent?, model?, location?{directory},
                                              metadata?, permissions? }  → Session.Info
                                     "A parentID creates a linked child session at its parent's location."
GET    /api/session                  list   ?parentID=<ses>|null  (null = roots only), directory, project,
                                             search, archived, order, limit (default newest 50), cursor
GET    /api/session/{id}             get
PATCH  /api/session/{id}             update { title?, metadata?, permissions?, archived? }   ← no parentID
DELETE /api/session/{id}             "Delete a session and its child sessions."
POST   /api/session/{id}/prompt      { text, files?, agents?, skills?, metadata?, delivery?: steer|queue, resume? }
POST   /api/session/{id}/synthetic   { text, description?, metadata?, delivery?, resume? }
GET    /api/session/{id}/context     messages after last compaction
POST   /api/experimental/session/{id}/wait   wait until the agent loop is idle
POST   /api/session/{id}/fork        "Create a child session by copying projected history before a message."
GET    /api/experimental/job         background jobs incl. subagent { childSessionID, agent, … }
```

`Session.Info` carries `id`, `parentID?`, `fork?`, `projectID`, `agent?`, `model?`, `title?`, `location{directory, workspaceID?}`, `metadata?` (free-form `Record<string, Json>`), `permissions?`, `outcome?`, and `time{created, updated, busy?, idle?, viewed?, archived?}`. `parentID` cannot be changed after creation. `metadata` can be patched.

Live test on 2026-11-07, with throwaway sessions that have since been deleted:
- **PATCH replaces metadata:** a session created with `metadata: {a: {x: 1}, b: 2}` and patched with `{metadata: {b: 3}}` read back as `{b: 3}`, so the whole object is replaced. opencode-summary already does read-merge-write under its own key (`opencode-summary/src/lib.ts:27-35`).
- **A child inherits its parent's location:** a child created with only `parentID` got the parent's `location.directory`.
- **DELETE cascades:** deleting the parent made `GET` fail for both parent and child.
- **Direct opening keeps child navigation:** `opencode --session <child>` opens the child, and `up` moves the same TUI to the parent. The parent's subagent panel showed "No active subagents" for this plugin-style child. The inactive list (`ctrl+a`) was not checked.

Live data (GET only): 54 sessions, 44 roots and 10 children under 3 parents, no grandchildren. The children use agents `general` ×7 and `explore` ×3, which are subagent runs. The only metadata key in use is `opencode-summary`. The list spans 8 directories, so it is not scoped to the current directory by default. `opencode session list` is documented as "top-level sessions in the current project".

Session lifecycle events include `session.created` (payload has `parentID?`, `metadata?`), `session.deleted`, `session.metadata.updated`, `session.renamed`, `session.forked`, `session.moved`, `session.status` (`idle|busy|retry`) and `session.execution.{started,succeeded,failed,interrupted}`. There is **no** `session.updated` event in V2 (`@opencode/schema/dist/session-event.js:36-211`).

#### The subagent tool and permissions treat child sessions as separate permission subjects

Per [V2 agents docs](https://opencode.ai/v2/docs/agents), subagents "run with fresh context in foreground or background child sessions". The parent's `subagent` permission (resource = agent ID) controls launch, and "the child uses its own configured permissions". [Permissions docs](https://opencode.ai/v2/docs/permissions) add: "A custom subagent uses its own permissions, not a subset of its parent's permissions". Saved "Allow always" approvals are project-scoped and apply to every session. [Server plugin docs](https://opencode.ai/v2/docs/build/plugins/server) say session-scoped rules set via `session.update({permissions})` are copied: "Child sessions inherit the rules in effect when they are created." The observed children have no `permissions` field.

The TUI navigates the tree with `session.child.first` (`down`, "Toggle subagent picker"), `session.child.next`/`previous` (`right`/`left`) and `session.parent` (`up`), plus composer subagent controls (`composer.subagent.*`) ([keybinds](https://opencode.ai/v2/docs/cli/keybinds)). `opencode --session, -s` is "Session ID to continue, or to create if it does not exist".

The TUI session list (`<leader>l` / `/sessions`) **does not show child sessions**. The user checked this manually on 2026-11-07: the four subagent children of this conversation (`ses_e495b6352ffe…`, `ses_e495b841affe…`, `ses_e495bb03fffe…`, `ses_e495bd4e4ffe…`, all with `parentID: ses_e498e9b73ffe6lK3QiFq1OCiCY`) were absent from the list. In the TUI, a child is reachable only through its parent's child navigation.

#### Testing patterns

N/A (opencode internals; verified via API reads and docs only).

### 5. The Effect plugin API provides tools, sessions, permissions and storage, but no process runner

`@opencode/plugin` 2.2.6 exports `.` (Promise API), `./effect`, `./tui`, `./gui*`, `./host`, `./runtime`. It depends on `effect` 4.1.0. The docs show `effect@^4.0.1` as a peer and state the host redirects `effect`, `effect/*`, `@opencode/plugin` to its own instances ([Effect plugins](https://opencode.ai/v2/docs/build/plugins/effect)). `./effect` re-exports `Plugin` and schema namespaces (Agent, Model, Provider, …) but **not** `Tool` or `Session`; those come from `@opencode/schema/tool` and `@opencode/schema/session` (`@opencode/plugin/dist/effect/index.d.ts:1-19`).

```ts
// @opencode/plugin/dist/effect/plugin.d.ts:26-64
interface Plugin<R = Scope.Scope> { id: string; effect: (ctx: Context) => Effect<void, never, R> }
interface Context { app; location: Location.Info; options: PluginOptions /* Readonly<Record<string, any>> */;
  agent; command; event; permission; session; storage; tool; worktree; shell; … }

// @opencode/schema/dist/tool.d.ts:7-78
type Info<I, O> = { name; description; input: I; output?: O;
  options?: { namespace?; permission?; codemode?; pinned? };
  execute: (input, context: Tool.Context) => Effect<Result<O>, Tool.Error> }
interface Context { sessionID; agent; messageID; id /* CallID */; progress(update) }   // no AbortSignal
interface Result<O> { output?; content?: string | Content[]; metadata? }
class Error /* TaggedError "Tool.Error" */ { message; error?; metadata? }
```

Tools register inside `ctx.tool.transform(editor => editor.namespace(...); editor.add(...))`. The transform is synchronous and scoped; the effective ID is `<namespace>_<name>`. Each model request snapshots tools. In the Effect variant, cancellation is fiber interruption; only the Promise variant adds `signal` (`@opencode/plugin/dist/promise/tool.d.ts:9-12`).

The session domain is a subset of the client API (`@opencode/plugin/dist/effect/session.d.ts:186-188`): `list`, `create`, `get`, `remove`, `switchAgent`, `switchModel`, `prompt`, `generate`, `command`, `compact`, `synthetic`, `interrupt`, `update`, `move`, `context`, `wait`, `instructions`, plus `hook`. `instructions.entry.put({sessionID, key, value})` stores keyed JSON rendered as `<context key="…">` in the session's instructions. Keys are slash-free, namespaced server-side as `api/<key>`, and bounded by `MaxValueBytes` (`@opencode/schema/dist/instruction-entry.d.ts:3-28`). `context` returns a `SessionMessage.Info` union. Assistant text lives in `Assistant.content[]` items with `type: "text"` (`session-message.js:141-189`). The `experimental.idle` session hook fires just before a session goes idle (`session.d.ts:155-170`).

```ts
// @opencode/plugin/dist/permission.d.ts:2-22
permission.assert({ sessionID, agent?, action: string, resources: string[], save?: string[],
                    metadata?, source?: { type: "tool"; messageID; id } }) : Effect<void, Tool.Error>

// @opencode/plugin/dist/effect/storage.d.ts:3-8
storage.get(key) / set(key, json) / remove(key) / scan({ prefix, after?, limit? }) → { entries, next? }
```

Storage is documented as "durable JSON values scoped to the plugin ID". Its implementation lives in the host (`promise/adapter.js:357-361` only forwards).

A live probe on 2026-11-08 showed that storage is **shared across locations and projects, scoped only by plugin ID**:
1. A throwaway Effect plugin `id: "storage-probe"` was placed in `/tmp/st-a/.opencode/plugins/` and symlinked into `/tmp/st-b/.opencode/plugins/`.
2. On load, each instance read key `probe`, logged it, then wrote `{writtenFrom: <location>}`.
3. Loading was triggered with `GET /api/plugin?location[directory]=<dir>`.

| Load order | Location | `project.id` | `seen` |
|---|---|---|---|
| 1 | `/tmp/st-a` | `bb5c45a4…` | `undefined` |
| 2 | `/tmp/st-b` | `f10c1871…` | `{writtenFrom: "/tmp/st-a"}` |
| 3 | `/tmp/st-a/sub` | `ef1ca401…` | `{writtenFrom: "/tmp/st-b"}` |

Each location got its own plugin instance and a distinct `project.id`, yet all of them read and wrote the same key. A `GET /api/plugin` request with a `location[directory]` query loads that location's plugins.

There is no process API. `ctx.shell` only exposes the `create.before` hook (`effect/shell.d.ts:2-14`), and the `SessionApi.shell` endpoint is not in the plugin's session domain. `effect` 4.1.0 ships `effect/process` (`ChildProcess`, `ChildProcessSpawner`, marked unstable), which requires a spawner layer such as `NodeChildProcessSpawner.layer` from `@effect/platform-node-shared`. That package is installed only transitively. The docs do not list it among the host-redirected modules.

#### Testing patterns

No plugin-API test utilities ship in `@opencode/plugin`. No local server-plugin tests exist.

### 6. The plugin process runs outside Herdr, with no Herdr env but a reachable default socket

The opencode background service on this machine is `opencode-cli serve --service` (PID 47394, parent PID 1), started from `~/Library/Application Support/ai.opencode.desktop/cli/2.2.6-arm64/`. Server plugins execute inside it. TUIs in Herdr panes (e.g. `opencode --session ses_…`) are clients of that service.

```mermaid
flowchart LR
  subgraph Herdr panes
    P1["wB:p1 opencode TUI<br/>HERDR_ENV, HERDR_PANE_ID…"]
    P2["w2:p2 opencode TUI"]
  end
  S["opencode-cli serve --service<br/>(server plugins run here)<br/>no HERDR_* env"]
  H[(Herdr server<br/>~/.config/herdr/herdr.sock)]
  P1 -- client --> S
  P2 -- client --> S
  P1 -- integration reports --> H
  S -. "herdr CLI → default socket" .-> H
```

Observed on the service process:
- **No `HERDR_*` variables** in its environment.
- `PATH` starts with `~/.local/share/mise/installs/herdr/latest` (herdr **0.9.5**). It also contains `~/.local/bin`, which holds a separate `herdr` **0.9.3** binary.
- With all `HERDR_*` unset, `herdr agent list` / `pane get` still reach the server via the default socket. Resolution order: `--session` → `HERDR_SOCKET_PATH` → `HERDR_SESSION` → `~/.config/herdr/herdr.sock` (`socket-api.mdx:632-650`).

Without `HERDR_PANE_ID`, commands that default to "current" fall back to the **UI-focused** pane (e.g. `pane split` with no target) (Herdr skill, caller-context section). The executor's `Tool.Context.sessionID` matches the `agent_session.value` Herdr stores for the caller's pane, provided the caller's routed session is a root (section 1).

#### Testing patterns

N/A.

### 7. Local plugin precedent: opencode-summary is a standalone, Bun-built, TUI-only package

`opencode-summary` (sibling repo `../opencode-summary`) moved out of ai-tools in commit `6661ea5`. That commit deleted `src/opencode-plugins/opencode-summary/*`, removed the `opencode-plugins` link group from `links.example.json`, and added a "Related projects" README entry (`ai-tools/README.md:46-48`).

```text
opencode-summary
├── package.json             # exports only "./tui" → dist/tui.js; scripts build/test/prepublishOnly; @opencode/plugin ^2.2.6 dev dep
├── scripts/build.ts         # Bun.build src/tui.tsx → dist, externals: solid-js, @opentui/*, @opencode/*
├── src/tui.tsx              # whole plugin (Promise TUI API): commands, modal, footer slot, metadata I/O
├── src/lib.ts               # pure helpers, no opencode imports (metadata merge, hashing, validity rules)
├── src/prompt.ts            # constants
├── test/lib.test.ts         # bun:test unit tests for lib.ts
├── release-please-config.json, .release-please-manifest.json, commitlint.config.js, .husky/commit-msg
└── .github/workflows/{ci.yml, release-please.yml}   # bun test + build; release-please → npm publish (OIDC)
```

It has no tsconfig (types are stripped by Bun, not checked), no server entry, no Effect usage, and does not read `ctx.options`. `dist/` is gitignored and built in CI. It is loaded on this machine through `~/.config/opencode/cli.json` `"plugins": ["./herdr-opencode", "opencode-summary"]`. `~/.config/opencode/opencode.jsonc` lists only `@magpie-community/opencode-kiro-auth`. ai-tools itself contains no `opencode.json*` or `cli.json` (the README mention of `src/.opencode/opencode.jsonc` has no matching file; `src/.opencode/` holds only `agents/`).

Session metadata is used as the store, namespaced under the plugin's key with read-merge-write (`opencode-summary/src/lib.ts:4,27-35`; `src/tui.tsx:41-45`). The earlier OpenSpec change `openspec/changes/create-opencode-summary-plugin/` (schema `qrspi`) set the artifact conventions (frontmatter, "Resolved Design Questions", vertical-slice plan phases) and the pure-`lib.ts` + `bun test` testing split.

#### Testing patterns

`bun test` runs `test/lib.test.ts` (`bun:test` describe/test/expect), which tests pure functions with inline fixtures and no mocks. Fake errors are built with `Object.assign(new Error(), {_tag})`. TUI behaviour is verified manually. CI runs tests and build on push/PR with Bun 1.3.11.

### 8. Other Herdr code in ai-tools targets Herdr itself, not opencode

`tools/herdr-plugins/startup/` is a Herdr plugin (`herdr-plugin.toml`, id `local.startup`) that runs `mise run startup` (Docker Desktop → Langfuse) and sends `herdr notification show`. It resolves Herdr via `HERDR_BIN_PATH` with a `herdr` fallback (`start.sh:4`). The Herdr agent skill lives untracked at `.agents/skills/herdr/SKILL.md` (from `herdrdev/herdr`, `skills-lock.json:10-13`) and requires `HERDR_ENV=1`.

#### Testing patterns

None. The startup plugin is checked by running `mise run <task>` by hand (`tools/herdr-plugins/startup/AGENTS.md`).

## Code References

### Herdr opencode integration (exhaustive for this area)
- `~/.config/opencode/plugins/herdr-agent-state.js:1-24` — managed header, child-session tracking intent
- `~/.config/opencode/plugins/herdr-agent-state.js:61-143` — socket transport, env gate, `ownsLocalLifecycle`
- `~/.config/opencode/plugins/herdr-agent-state.js:146-208` — event → state / session reports
- `~/.config/opencode/herdr-tui-session.js:13-63,74` — transport, V1 gate
- `~/.config/opencode/herdr-tui-session.js:101-162` — V1 root resolution and state
- `~/.config/opencode/herdr-tui-session.js:407-438` — V2 gate, `root()`, `current()`
- `~/.config/opencode/herdr-tui-session.js:477-494` — family-wide blocker reconciliation
- `~/.config/opencode/herdr-tui-session.js:535-599` — V2 event handling, route polling
- `~/.config/opencode/herdr-opencode/tui.js` — V2 entry re-export
- `~/.config/opencode/cli.json:6-9` — TUI plugin list

### Herdr CLI / docs (key sources)
- `herdr api schema --json` (saved at `/tmp/herdr-schema.json`) — request/response/event schemas
- `herdr --default-config` `[session]` block — restore settings
- Herdr v0.9.5 docs, raw: `https://raw.githubusercontent.com/herdrdev/herdr/v0.9.5/docs/next/website/src/content/docs/{socket-api,session-state,agent-automation,cli-reference,integrations}.mdx`; index https://herdr.dev/llms.txt
- `~/.config/herdr/session.json` — persisted layout and per-pane `agent_session`
- `~/.config/herdr/config.toml` — user config (no `[session]` override)

### opencode plugin API (key files; others exist in the same `dist/`)
- `opencode-summary/node_modules/@opencode/plugin/package.json` — export map
- `…/@opencode/plugin/dist/effect/index.d.ts:1-19` — Effect re-exports
- `…/@opencode/plugin/dist/effect/plugin.d.ts:26-64` — `Context`, `Plugin`, `define`
- `…/@opencode/plugin/dist/effect/registration.d.ts:1-13` — scoped `Transform`/`Hooks`
- `…/@opencode/plugin/dist/effect/tool.d.ts:7-56` — `ToolEditor`, `ToolDomain`, tool hooks
- `…/@opencode/plugin/dist/effect/session.d.ts:155-188` — session hooks, `SessionDomain`
- `…/@opencode/plugin/dist/permission.d.ts:2-22`, `…/dist/effect/permission.d.ts:22-30` — `assert`
- `…/@opencode/plugin/dist/effect/storage.d.ts:3-8`, `…/dist/storage.d.ts:2-14` — storage
- `…/@opencode/plugin/dist/options.d.ts:1` — `PluginOptions`
- `…/@opencode/plugin/dist/effect/shell.d.ts:2-14` — shell hook only
- `…/@opencode/plugin/dist/promise/tool.d.ts:9-12` — Promise `signal`
- `…/@opencode/schema/dist/tool.d.ts:7-78`, `tool.js:4-9` — `Tool.Info`, `Context`, `Result`, `Error`
- `…/@opencode/schema/dist/session.d.ts:12,32-219` — `Session.Info`, `Metadata`
- `…/@opencode/schema/dist/session-message.js:23-238` — message union, assistant content
- `…/@opencode/schema/dist/session-event.js:36-211` — session events
- `…/@opencode/schema/dist/instruction-entry.d.ts:3-28` — instruction entries
- `…/@opencode/client/dist/effect/api/api.d.ts:162-359,585-607,2418-2420` — operation I/O, event types
- `…/effect/dist/process/index.d.ts:9-19` — `effect/process`
- `…/@effect/platform-node-shared/dist/NodeChildProcessSpawner.d.ts:47` — spawner layer

### opencode docs (V2)
- https://opencode.ai/v2/docs/build/plugins/effect
- https://opencode.ai/v2/docs/build/plugins/server
- https://opencode.ai/v2/docs/agents
- https://opencode.ai/v2/docs/permissions
- https://opencode.ai/v2/docs/cli/keybinds
- https://opencode.ai/v2/docs/cli
- `opencode api get /openapi.json` (saved at `/tmp/oc-openapi.json`)

### Local plugin precedent and repo wiring
- `../opencode-summary/package.json`, `scripts/build.ts:1-21`, `src/tui.tsx`, `src/lib.ts:4,27-35,131-135`, `test/lib.test.ts`
- `../opencode-summary/.github/workflows/{ci.yml,release-please.yml}`, `release-please-config.json`, `commitlint.config.js`
- `ai-tools/README.md:15,46-48` — config tree mention, related projects
- `ai-tools/links.json`, `links.example.json` — no plugin link groups
- `ai-tools/openspec/changes/create-opencode-summary-plugin/` — prior change artifacts (qrspi)
- `ai-tools/tools/herdr-plugins/` — Herdr startup plugin (exhaustive: `mise.toml`, `startup/{herdr-plugin.toml,start.sh,start.ps1,AGENTS.md}`)
- `ai-tools/.agents/skills/herdr/SKILL.md`, `skills-lock.json:10-13` — Herdr skill

## Architecture Documentation

Three independent systems meet at the opencode session ID. opencode's background service owns sessions, plugins, permissions and tool execution, and every TUI (including those in Herdr panes) is a client of it. Herdr owns terminals and layout and learns *which root session* each pane shows only through the managed integration, which runs inside the pane's TUI process and pushes reports over Herdr's socket. Herdr then reuses that reference for status display and for resuming panes after a server restart.

Session relationships in opencode are structural (`parentID`, immutable, cascade-deleting, filterable) or descriptive (`metadata`, mutable, unfiltered, namespaced by convention per plugin key). The Herdr integration interprets structure: any session with a parent is collapsed onto its root for pane identity, resume, and blocking state.

Server plugins are Effect programs scoped to a plugin lifetime. They contribute tools via synchronous, replayable transforms, and they act through a curated subset of the client API (sessions, permissions, storage). They have no built-in process execution facility, and they run without the pane-scoped environment that Herdr injects into terminals.

The local packaging convention (from opencode-summary) is a standalone repo with a Bun build into `dist/`, pure logic separated for `bun test`, conventional commits, and release-please with npm trusted publishing. Loading is via `opencode plugin add` or the user's global config, not via ai-tools links.

## Open Questions

None.
