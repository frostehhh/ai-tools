---
date: 2026-11-10T23:19:17+08:00
git_commit: 1bb13f8cbfae38a679fe562341ba3f0628b9ae72
branch: main
repository: ai-tools
---

# opencode-herdr-agents: Effect server plugin to spawn and coordinate opencode agents in Herdr

New sibling repo `opencode-herdr-agents` (plain TS, no build), loaded via `opencode.jsonc` `plugins: [{package, options}]`. Phase 1 wires the whole stack (options → Herdr CLI → SQLite → opencode session → tool + context hook) with read-only `herdr_agents`. Phase 2 adds the riskiest write path, spawn. Later phases add one tool family each on top of that stack.

## Desired End State

#### Spawning
- `herdr_spawn` creates a tab (default), pane or workspace, starts `opencode --session <child>` there, and delivers the optional task via `session.prompt`. Focus does not change by default.
- Caller pane resolved by root session ID via `herdr agent list`. If no pane matches, `fallback` applies (`workspace` default, or `error`).
- Precedence: tool input > plugin options > built-ins. Tool descriptions show the active defaults. An invalid option logs a warning and that field uses its built-in value.
- `permission.assert` gates spawn / close / open. Plugin actions are allowed by default, and users add `ask` / `deny` rules in `permissions`. Nesting is limited by `maxDepth` (default 2).
- Naming shares one `path` (`1`, nested `1.2`) across:
  - session title `<owner title> (agent #1): <title>`
  - Herdr name `<owner-slug>-1`
  - tab/pane label `#1 <title>`
- Choosing `herdr_spawn` vs `subagent` is steered by `prefer` / `guidance` at two levels, global and per agent (`agents.<id>`). A per-agent value overrides the global one, and with no config the built-in description applies.

#### Tracking
- `agents.db` (bun:sqlite, WAL) holds `agent(child_id PK, parent_id, n, path, name, title, kind, layout IDs, task, created_at, closed_at)`.
- The owner is the root conversation. A call from a built-in subagent session walks `parentID` up to the root.
- Children are top-level sessions, so Herdr tracks and resumes their panes after a restart.
- Link awareness: `session.hook("context")` adds a `<herdr-links>` block built from the DB (its parent and its agents) to every request. It survives compaction and reopening, and forks get nothing. No instruction entries are used.
- When a session is deleted, its rows are cleaned up and children are notified. A startup sweep catches missed deletions.
- `/herdr-agents-purge` deletes the DB directory. `/herdr-agents-prune [--closed]` removes links whose session is gone.

#### User commands
- Server-plugin commands run with no model turn and no permission prompt. Results come back as a note that doesn't wake the model.
- `/herdr-spawn [flags] <task>`, `/herdr-agents`.
- `/herdr-link <ref> --as child|parent [--rename]` / `/herdr-unlink <ref>` (`ref` = `ses_…`, pane ID, `#N`, name).
- Linked agents have `origin = linked` and no plugin layout, so `herdr_close` won't close their pane.

#### Coordinating
- `herdr_agents`, `herdr_send`, `herdr_wait`, `herdr_close`, `herdr_open`, `herdr_report` work as described in design.md. `herdr_agents` is two-way (`self`, `parent`, `agents`), so any session can reconnect.
- Notices that don't wake the receiver: the parent is told when another session closes or reopens a child, or when a child is deleted. Children are told when their parent is deleted.
- Ownership check: tools act only on rows where `parent_id` is the caller or the caller's root. Agents can be referenced by session ID, name or `#path`.

#### Repo
- `bun test` covers lib, db, the Herdr runner and the spawn flow. `bun run typecheck` passes. CI runs both.
- The README covers install, options, permissions and uninstall. The ai-tools README gets a "Related projects" entry.

## Implementation Overview

- [ ] Phase 1: Plugin loads; Herdr runner + DB + link block + two-way `herdr_agents`
- [ ] Phase 2: `herdr_spawn` (tab) end-to-end with naming and rollback
- [ ] Phase 3: All placements, nesting, spawn options, `subagent` preference, `/herdr-spawn` + `/herdr-agents`
- [ ] Phase 4: `herdr_send` + `herdr_wait`
- [ ] Phase 5: `herdr_close` + `herdr_open` + their notices
- [ ] Phase 6: `herdr_report`, deletion cleanup + notices + sweep, `/herdr-link` / `/herdr-unlink` / `/herdr-agents-prune`
- [ ] Phase 7: `/herdr-agents-purge`, docs, release wiring

Conventions for all phases:
- Each tool and command lives in its own module (`src/<tool>.ts`) and gets its dependencies as an injected `Deps` (Herdr runner, DB, session, permission, events). Tests swap in a fake runner, `:memory:` and stubs.
- `bun run typecheck` (tsc, `noEmit`) runs next to `bun test` locally and in CI.
- `bun run check-load` needs a running opencode service, so it runs locally only, not in CI.

---

## Phase 1: Plugin loads; Herdr runner + DB + link block + two-way `herdr_agents`

Wires the plugin, Herdr and SQLite together with no layout changes yet. `herdr_agents` reports:
- `here`: the caller's own location, found by root session through `herdr agent list`. This is the caller-pane resolution that spawn uses later, verified in isolation.
- `self` / `parent` / `agents` from the DB.

The `context` hook adds the link block. Rows for manual checks come from a dev script, until spawn (phase 2) and `/herdr-link` (phase 6) exist.

### File Changes

- **`package.json`**:
  - `type: module`, `exports: {".": "./src/index.ts"}`, `files: ["src","README.md","LICENSE"]`
  - peers `effect` + `@opencode/plugin`
  - dev deps `@opencode/plugin`, `effect`, `typescript`, `@types/bun`
  - scripts `test`, `typecheck`, `check-load`, `dev:link`
- **`tsconfig.json`**: `noEmit`, strict, `moduleResolution: bundler`, `types: ["bun"]`.
- **`src/index.ts`**: `Plugin.define({id: "herdr-agents", effect})`. It decodes options, opens the registry, registers the `herdr` namespace with `agents`, and registers `session.hook("context")`, which runs `linksOf` and pushes `linkBlock` into `e.system`.
- **`src/lib.ts`** (pure):
  ```typescript
  export const Options: Schema.Struct<...>                       // full schema from design
  export function decodeOptions(raw: unknown): { opts: Resolved; warnings: string[] }
  export function parseEnvelope(stdout: string, stderr: string, exit: number): Envelope
  export function pickCallerPane(agents: AgentInfo[], root: string): AgentInfo | undefined
  export function locate(rec: AgentRow, agents: AgentInfo[], pane?: PaneInfo): Location | "gone"
  export function linkBlock(l: { self?: AgentRow; children: AgentRow[] }): string | undefined  // <herdr-links>; ≤ 20 children
  ```
- **`src/herdr.ts`**:
  ```typescript
  export type Runner = (args: string[], o?: { timeoutMs?: number }) => Effect<Result, HerdrError>
  export function bunRunner(bin: string): Runner                    // Bun.spawn, scrubbed env, signal on interrupt
  export function resolveBin(opts: Resolved): string                // herdrBin → HERDR_BIN_PATH → Bun.which
  export function checkProtocol(run: Runner): Effect<void, HerdrError>  // once; 22 ok, <22 error, >22 warn
  export const herdr = (run: Runner) => ({ agentList, paneGet, schema })
  ```
- **`src/db.ts`**: the full schema v1 from the design (`n`, `path`, `title`, `origin`, nullable `kind`), so no migration is needed later.
  ```typescript
  export function open(path: string): Database                      // WAL, busy_timeout, migrate(user_version)
  export function insert(db, row: AgentRow): void
  export function agentsOf(db, parentID: string): AgentRow[]
  export function linksOf(db, sessionID: string): { self?: AgentRow; children: AgentRow[] }   // 2 indexed queries
  export function resolveRef(db, owners: string[], ref: string): AgentRow | undefined  // ses_* | #path | name; owners = [caller, root]
  export function updateLocation(db, childID: string, loc: Location): void
  export function remove(db, childID: string): void
  ```
- **`src/registry.ts`**: one cached connection per DB path. Default path `<XDG_DATA_HOME|~/.local/share>/opencode-herdr-agents/agents.db`.
- **`src/session.ts`**: `rootOf(session, id): Effect<string>` walks `parentID`. It is used for the caller pane and for the owner.
- **`src/agents.ts`**: `herdr_agents` returns `{here, self?, parent?, agents}`.
  - Sources: `linksOf`, one `agent list` (for `here`, the parent's pane and the children's panes), the `pane get` fallback, and `session.get` status.
  - `updateLocation` on drift.
- **`scripts/check-load.ts`**: writes a temp `opencode.jsonc` that points at the repo, calls `opencode api get "/api/plugin?location[directory]=<tmp>"`, and exits non-zero unless the plugin is `active`.
- **`scripts/dev-link.ts`**: `bun run dev:link <parentID> <childID>` inserts a `linked` row through `db.ts`. Dev only, until `/herdr-link` exists.
- **`test/fixtures/*.json`**: recorded Herdr output (`agent_list`, `pane_info`, `pane_not_found`, `api schema`).
- **`test/lib.test.ts`**:
  - options decode (valid, invalid field → warning + built-in)
  - envelope parse (ok, exit 1, exit 2)
  - `pickCallerPane` (match, focused tiebreak, other kinds ignored, none)
  - `locate`
  - `linkBlock` (none → `undefined`, child-only, parent-only, closed marker, > 20 truncation, stable text for equal input)
- **`test/db.test.ts`**: `:memory:` migrate, insert, `agentsOf` order, `resolveRef` by ID / name / `#path` / root owner / wrong owner, unique `(parent_id, n)`. `linksOf` cases: unrelated session (empty), child, parent, a child that is also a parent.
- **`test/herdr.test.ts`**:
  - fake runner for the protocol check branches
  - real `bunRunner` on `sh -c 'exit 1'`-style stubs for exit codes
  - missing binary → `not_installed`, interrupt → `interrupted`
  - scrubbed env has no `HERDR_PANE_ID`
- **`test/agents.test.ts`**: fake runner + `:memory:` + stub session. Covers `here` found / "no pane", parent + children with status, a moved pane → row updated, and Herdr unreachable → `Tool.Error`.
- **`.gitignore`, `LICENSE`, `README.md`** (stub: install + dev `opencode.jsonc` entry).

### Validation

#### Automated Verification

- [ ] `bun test`
- [ ] `bun run typecheck`
- [ ] `bun run check-load` → plugin `active`, tool `herdr_agents` listed

#### Manual Verification

- [ ] Add a dev entry to `~/.config/opencode/opencode.jsonc`. From a conversation in a Herdr pane, `herdr_agents` → `here` matches the pane, tab and workspace it runs in. From the desktop app → `here: "no pane"`
- [ ] `bun run dev:link <this session> <another open session>` → the next turn of each session shows the link block, and each one's `herdr_agents` lists the other with status and location
- [ ] `/compact` the parent → it still names the linked session without a tool call. Fork the parent → the fork has no link block

---

## Phase 2: `herdr_spawn` (tab) end-to-end with naming and rollback

First layout change. Only `placement: "tab"` with `fallback: "workspace" | "error"`. It covers the permission assert, spawn steps 1–9 with rollback, and naming:
- `n` / `path` sequence
- session title
- Herdr name
- tab label
- optional `title` input

The owner is the root.

### File Changes

- **`src/lib.ts`**:
  ```typescript
  export function mergeSpawn(input: SpawnInput, opts: Resolved): SpawnPlan
  export function isDefaultTitle(title?: string): boolean           // unset or ^(New|Child) session - <ISO>$
  export function childTitle(ownerTitle: string | undefined, ownerID: string, path: string, title?: string): string
  export function ownerSlug(ownerTitle: string | undefined, ownerID: string, maxLen: number): string
  export function herdrName(slug: string, path: string): string     // "openspec-continue-change-1", ≤ 32
  export function label(path: string, text: string): string          // "#1 Fix migrations", ≤ 40
  export function spawnDescription(opts: Resolved): string
  ```
- **`src/herdr.ts`**: `tabCreate`, `workspaceCreate`, `agentStart`, `paneClose` (for rollback).
- **`src/db.ts`**: `nextSeq(db, parentID): { n; path }` (`max(n)+1`, prefixed by the parent row's path).
- **`src/spawn.ts`**: spawn flow, steps 1–9 from the design. Steps 3–6 are compensated in one Effect (`acquireRelease`-style), so rollback also runs on interruption.
  ```typescript
  export interface Deps { herdr: ReturnType<typeof herdr>; db: Database; session: SessionOps; permission: PermissionOps }
  export function spawn(deps: Deps, plan: SpawnPlan, tc: Tool.Context): Effect<SpawnOutput, Tool.Error>
  ```
- **`src/index.ts`**: register `spawn`.
- **`test/fixtures/*.json`**: add `tab_created`, `workspace_created`, `agent_started`, `agent_not_ready`.
- **`test/lib.test.ts`**: merge precedence, description text. Naming:
  - `childTitle`: default/unset owner title → `Session <id>`, cut to 40 chars, with and without `title`, nested path
  - `ownerSlug` / `herdrName`: punctuation, leading digit, ≤ 32 chars, untitled owner
  - `label`: truncation
- **`test/db.test.ts`**: `nextSeq` (first = 1, gaps, nested `1.2`).
- **`test/spawn.test.ts`**: fake runner + `:memory:` + stub session/permission. Covers:
  - the happy path (title / name / label passed through)
  - a call from a built-in subagent session → row owned by the root
  - fallback workspace, fallback error
  - failure at each of steps 4/5/6 rolling back in reverse
  - prompt failure → success + `warning`

### Validation

#### Automated Verification

- [ ] `bun test`
- [ ] `bun run typecheck`
- [ ] `bun run check-load` → tools `herdr_spawn`, `herdr_agents` listed

#### Manual Verification

- [ ] From a conversation in a Herdr pane, `herdr_spawn {task}` → new tab in the same workspace, no focus change, task running
- [ ] Session list shows `<parent title> (agent #1): <title>`, the Herdr tab reads `#1 <title>`, and `herdr agent list` shows `<slug>-1`
- [ ] No permission prompt by default. Adding `{action: "herdr_spawn", resource: "*", effect: "ask"}` to `permissions` → the next spawn prompts
- [ ] The child's link block and `herdr_agents` name its parent. Move the child pane to another workspace → the parent's `herdr_agents` shows the new location
- [ ] From the desktop app (no pane): spawn → new workspace. With `fallback: "error"` → tool error
- [ ] `herdr server stop` + `herdr` → child pane resumes the same child session, and the parent still lists it

---

## Phase 3: All placements, nesting, spawn options, `subagent` preference, `/herdr-spawn` + `/herdr-agents`

Adds:
- `pane` (split of the caller pane, `direction`) and `workspace` placements, with pane / workspace labels
- `focus`
- the `name` override (sanitize + clash retry)
- `agent` / `model` passthrough
- the `maxDepth` guard with nested `path`
- `prefer` / `guidance` at global and per-agent level, applied in `session.hook("context")`
- `/herdr-spawn` and `/herdr-agents` commands, reusing the spawn flow and `agents.ts` with flags parsed from the command text

Tool descriptions reflect all of these defaults.

### File Changes

- **`src/lib.ts`**: `sanitizeName(s): string`, `nextName(name, attempt): string` (`-<2 chars of owner id>`), placement branch in `mergeSpawn`, description covers placement/direction/focus/fallback. Preference:
  ```typescript
  export function preferenceFor(opts: Resolved, agent?: string): { mode: Mode; guidance?: string }  // agents[id] ?? global ?? "auto"
  export function describeSpawn(opts: Resolved, p: Preference): string
  export function applyPreference(tools: Record<string, { description: string }>, p: Preference): void  // edits herdr_spawn / subagent; deletes for "off"
  ```
- **`src/herdr.ts`**: `paneSplit(pane, {direction, focus, cwd})`, `paneRename(pane, label)`. `focus` flag on all create calls.
- **`src/index.ts`**: the phase 1 `context` hook also runs `applyPreference(e.tools, preferenceFor(opts, e.agent))`, skipped when nothing is agent-specific. Logs the `e.tools` keys once (to confirm `herdr_spawn` / `subagent`).
- **`src/db.ts`**: `depthOf(db, sessionID): number` (recursive CTE). Unique-violation detection on insert.
- **`src/lib.ts`** (commands):
  ```typescript
  export function parseSpawnArgs(text: string): { flags: Partial<SpawnInput>; task: string } | { error: string }
  export function titleFromTask(task: string): string | undefined   // first ~6 words, ≤ 60 chars
  export function agentsText(out: AgentsOutput): string              // note text for /herdr-agents
  ```
- **`src/commands.ts`**: `ctx.command.transform` adds `herdr-spawn` and `herdr-agents`. Each calls `spawn` / `agents` with `{sessionID}` and no permission assert, then replies through `notify` (`resume: false`). Errors also come back as a note.
- **`src/spawn.ts`**: `spawn` accepts `{ source: "tool", tc } | { source: "command", sessionID }`. The permission assert runs only for `tool`.
- **`src/spawn.ts`**: layout creation per placement. On a name clash (Herdr live name or `UNIQUE(parent_id,name)`), suffix and retry once before `agent start`. Depth check before step 3. `agent` / `model` passed to `session.create`.
- **`test/lib.test.ts`**: sanitize cases (uppercase, leading digit, >32 chars, invalid chars), placement merge, description variants. Preference:
  - no config → built-in
  - global only
  - a per-agent value overrides the global one
  - per-agent `auto` resets to built-in
  - per-agent guidance replaces the global one
  - `off` deletes `herdr_spawn` / `herdr_open`
  - missing `subagent` key ignored
- **`test/db.test.ts`**: unique `(parent_id,name)`, depth CTE (0/1/2/3).
- **`test/spawn.test.ts`**: pane split args, workspace args, name clash → retry, depth over limit → `Tool.Error` before any create, `source: command` → no assert and title from the task.
- **`test/lib.test.ts`** (commands): `parseSpawnArgs` (no flags, all flags, unknown flag → error, `--name` without value, empty task, quoted task text kept), `titleFromTask`, `agentsText`.

### Validation

#### Automated Verification

- [ ] `bun test`
- [ ] `bun run typecheck`
- [ ] `bun run check-load`

#### Manual Verification

- [ ] `placement: "pane", direction: "down"` → split under caller pane. `placement: "workspace"` → new workspace
- [ ] `focus: true` moves focus. Options in `opencode.jsonc` change the defaults and the tool description text
- [ ] Child spawns a grandchild titled `… (agent #1.1)` / named `<slug>-1-1`, and a great-grandchild attempt errors at depth 2
- [ ] `prefer: "herdr"` + `agents: {plan: {prefer: "subagent"}}`. Ask `build` to "research X in parallel" → it picks `herdr_spawn`. Ask `plan` the same → it picks `subagent`
- [ ] A built-in `general` subagent spawns → the agent shows up in the main conversation's `herdr_agents`
- [ ] `/herdr-` autocompletes `herdr-spawn` / `herdr-agents` in the TUI (check that plugin commands are listed)
- [ ] `/herdr-spawn --pane --down fix the flaky test` → split below, task text exact, no model turn in the parent, note shows `#N`. `/herdr-agents` → note with status

---

## Phase 4: `herdr_send` + `herdr_wait`

Parent can steer and collect results. `wait` follows design option B: subscribe first, read `session.get` once, then race the first execution event against a Herdr `blocked` poll every 3 s and the timeout.

### File Changes

- **`src/lib.ts`**:
  ```typescript
  export function isRunning(info: Session.Info): boolean
  export function lastAssistantText(messages: SessionMessage.Info[]): string | undefined
  export function waitResult(kind: WaitKind, text?: string, error?: string, herdrStatus?: AgentStatus): WaitOutput
  ```
- **`src/send.ts`**: ownership `resolveRef([caller, root(caller)], ref)` → `session.prompt(child, text, {delivery: "queue"|"steer"})`.
- **`src/wait.ts`**: `wait(deps, ref, timeoutMs)`, with `Stream` from `ctx.event.subscribe` filtered by `sessionID`. Scoped to the tool fiber.
- **`src/index.ts`**: register `send`, `wait`. `Deps` gains `events`.
- **`test/lib.test.ts`**: `isRunning` (busy only, idle<busy, idle≥busy), text extraction (multiple parts, no assistant, tool-only message).
- **`test/wait.test.ts`**: stubbed event stream + session + fake runner. Covers already idle, succeeded, failed, interrupted, blocked via Herdr poll, timeout as a normal result, not-your-agent, and a call from the root's built-in subagent being allowed.

### Validation

#### Automated Verification

- [ ] `bun test`
- [ ] `bun run typecheck`

#### Manual Verification

- [ ] Spawn with a task → `herdr_wait` returns the child's final answer. `herdr_send` follow-up → visible in child pane → `herdr_wait` again
- [ ] Child hits a permission prompt → `wait` returns `blocked`

---

## Phase 5: `herdr_close` + `herdr_open` + their notices

Close only the agent's pane (design option C), with optional `delete`. Open recovers an agent whose pane is gone. When the caller is not the parent (e.g. the root's built-in subagent), the parent gets a notice that doesn't wake it.

### File Changes

- **`src/herdr.ts`**: `paneClose(pane)`. `confirmation_required` mapped to `Tool.Error` with Herdr's message.
- **`src/db.ts`**: `markClosed(childID, at)`, `reopen(childID, loc)` (clears `closed_at`).
- **`src/close.ts`**: assert `herdr_close [child]` → `resolveRef` → `locate` → `pane close` if live → `delete ? session.remove + remove row : markClosed`.
- **`src/open.ts`**: assert `herdr_open [child]` → `locate`. If live, return that location. Otherwise reuse the layout step from `spawn.ts` (default placement = row `kind`), then `agent start` with the row's `name` (clash → suffix) and label `#<path> <title>`, `-- --session <child>`, and `reopen`.
- **`src/spawn.ts`**: extract `createLayout(deps, plan, caller)` + `startAgent(...)` for reuse by `open`.
- **`src/notify.ts`**: `notify(session, to, text)` → `session.synthetic({resume: false, delivery: "queue"})`, with errors logged and swallowed. It is skipped when `to == caller`.
- **`src/lib.ts`**: `noticeText(event, row, extra?)` covering closed / deleted / reopened.
- **`test/close.test.ts`**, **`test/open.test.ts`**: fake runner + `:memory:`. Close covers live pane, pane gone (no Herdr call), delete, confirmation_required, and not-your-agent. Open covers live (no-op), gone (new tab, same name and label), and placement override. Notices: sent when caller ≠ parent, not sent when caller = parent, and a synthetic failure doesn't fail the tool.

### Validation

#### Automated Verification

- [ ] `bun test`
- [ ] `bun run typecheck`

#### Manual Verification

- [ ] Untouched tab: close → tab gone. User split the agent tab: close → only agent pane gone, user pane kept
- [ ] A built-in subagent of the parent closes agent #1 → the parent's next turn shows `[herdr] agent #1 closed`, and its link block marks it `(closed)`
- [ ] After close, `herdr_open` → new tab `#1 <title>` running the same session. `delete: true` → session gone from list
- [ ] After `herdr server stop` + `herdr`: tab label kept, Herdr name gone, `herdr_close` still finds the pane by session

---

## Phase 6: `herdr_report`, deletion cleanup + notices + sweep, `/herdr-link` / `/herdr-unlink` / `/herdr-agents-prune`

Child → parent channel, and handling of parent/child deletion with notices to the other side.

Also, user-managed links:
- link two existing sessions
- unlink
- prune dangling rows on demand (the same sweep as at startup)

### File Changes

- **`src/lib.ts`**: `reportText(path, name, text): string`, plus `noticeText` for child-deleted / parent-deleted.
- **`src/report.ts`**: `SELECT parent_id WHERE child_id = caller` → `session.synthetic(parent, reportText, {resume: wake, delivery: "queue"})`. No row → "no parent" error.
- **`src/lifecycle.ts`**: `session.deleted` subscriber (`forkScoped`) implementing the design D handler. A deleted child notifies its parent, and a deleted parent notifies each child, through `notify`. Background startup sweep over distinct `parent_id` / `child_id`.
- **`src/db.ts`**: `parentOf(childID)`, `childrenOf(parentID)`, `distinctIDs()`, `removeByParent(parentID)`, `isDescendant(db, a, b)` (recursive CTE), `insertLinked(row)`, `removeClosed(ownerID?)`.
- **`src/link.ts`**:
  - `link(deps, sessionID, ref, {as, rename})`: resolve `ref` (`ses_…` / pane ID via `agent list` / `#N` / name), check top-level, no existing parent, no self, no cycle and `maxDepth`, insert `origin = linked`, optional `--rename` (`session.update` title + `pane rename`), notify both.
  - `unlink(deps, sessionID, ref)`: delete the row and notify both.
- **`src/lifecycle.ts`**: export `sweep(deps, {closed})`, which returns `{removedChild, removedParent, removedClosed}`. Startup and `/herdr-agents-prune` share it.
- **`src/commands.ts`**: add `herdr-link`, `herdr-unlink`, `herdr-agents-prune`.
- **`src/close.ts`**: refuse a linked agent with `kind IS NULL`.
- **`test/lib.test.ts`**: report and notice text.
- **`test/lifecycle.test.ts`**: child deleted → parent notified + row gone. Parent deleted → synthetic per child + rows gone + the children's `linksOf` empty, with one synthetic failing → still deleted. Sweep uses a stubbed `session.get`.
- **`test/report.test.ts`**: with parent (wake true/false), and no parent. A linked child can report too.
- **`test/link.test.ts`**: `:memory:` + stubbed session/runner. Covers child / parent, ref by `ses_` / pane ID / `#N`, rejected (has `parentID`, already linked, self, cycle, depth), `--rename` on/off, unlink, and both sides notified.
- **`test/lifecycle.test.ts`** (prune): missing child, missing parent, `--closed`, counts, and no Herdr calls.

### Validation

#### Automated Verification

- [ ] `bun test`
- [ ] `bun run typecheck`

#### Manual Verification

- [ ] Child calls `herdr_report` → idle parent wakes and handles it. `wake: false` → seen next turn
- [ ] Delete parent → child gets note, its link block is gone, and `herdr_report` errors "no parent"
- [ ] Delete a child session → the parent's next turn shows `[herdr] agent #1 (ses_…) was deleted`
- [ ] Open `opencode` in a plain Herdr tab and `/herdr-link w2:p3 --as parent` from it → that session's link block and `herdr_agents` show its new parent, and the parent gets a note. `herdr_close` on it is refused
- [ ] `/herdr-unlink #N` → both link blocks drop it, and the pane keeps running
- [ ] Delete a session while opencode is stopped, then `/herdr-agents-prune` → its row is removed and counts are shown

---

## Phase 7: `/herdr-agents-purge`, docs, release wiring

Uninstall path, repo conventions from opencode-summary, and the ai-tools cross-link.

### File Changes

- **`src/purge.ts`**: `ctx.command.transform` adds `herdr-agents-purge`. Counts rows, closes the connection, `rm -r` the DB dir, sets the `purged` flag, replies via `session.synthetic`.
- **`src/index.ts`**: every executor checks the `purged` flag first.
- **`test/purge.test.ts`**: temp dir DB → purge → dir gone. A tool call afterwards → purged error.
- **`README.md`**: install, options table, commands (`/herdr-spawn` flags, `/herdr-agents`, `/herdr-link` / `/herdr-unlink`, `/herdr-agents-prune`, purge), naming scheme, `prefer` / `guidance` (global + `agents.<id>`) with examples, permissions (allowed by default; `ask` / `deny` rule examples for `herdr_spawn` and `subagent`), tools, Herdr restart behaviour, uninstall (`/herdr-agents-purge` → `opencode plugin remove`, fallback `rm -r`).
- **`.github/workflows/ci.yml`**: `bun install`, `bun test`, `bun run typecheck`, commitlint on PRs.
- **`commitlint.config.js`, `.husky/commit-msg`, `release-please-config.json`, `.release-please-manifest.json`, `.github/workflows/release-please.yml`**: copied from opencode-summary, without a build step.
- **ai-tools `README.md`**: "Related projects" entry for `opencode-herdr-agents` (next to opencode-summary, `README.md:46-48`).

### Validation

#### Automated Verification

- [ ] `bun test`
- [ ] `bun run typecheck`
- [ ] `bun run check-load`
- [ ] `bunx commitlint --from HEAD~1`

#### Manual Verification

- [ ] `/herdr-agents-purge` → reply shows the count, `~/.local/share/opencode-herdr-agents` is gone, and later `herdr_*` calls error until reload

---

## Open Questions

- None.
