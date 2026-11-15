---
date: 2026-11-10T23:04:15+08:00
git_commit: 1bb13f8cbfae38a679fe562341ba3f0628b9ae72
branch: main
repository: ai-tools
---

### Summary of change request

Build an opencode V2 server plugin (Effect API) with tools that let a conversation spawn other opencode agents in Herdr tabs, panes or workspaces, and then coordinate them: list, send, wait, close, reopen, and let a child report back to its parent. The plugin tracks which agents belong to which conversation by opencode session ID. This tracking survives pane moves, Herdr and computer restarts, the parent being reopened elsewhere, and compaction. Defaults are set in plugin `options` in `opencode.json(c)` (precedence: tool input > options > built-in). Spawn and close go through opencode permission checks, and the plugin never closes layout it did not create.

### Current State

#### Delegating work
- The only built-in delegation is the subagent tool. It runs children invisibly inside the parent's process view, with no terminal of their own, and the user cannot type into them directly.
- To run a second agent next to the conversation, the user has to open a Herdr tab, start `opencode`, and paste a task by hand. The conversation does not know that agent exists.
- Nothing links a hand-started agent to the conversation that wanted it. After a restart or a compaction the link is gone.

#### Seeing and steering agents
- Herdr shows per-pane agent status (idle/working/blocked), but only to the human. The conversation cannot read it.
- A conversation cannot prompt, wait for, or collect the answer from another conversation.
- Child sessions (`parentID`) are hidden from the TUI session list and get no Herdr session reference, so Herdr cannot resume them after a restart.

### Desired End State

#### Spawning
- The model calls `herdr_spawn` and a new opencode agent appears in a new Herdr tab in the caller's workspace (by default). Focus does not move, and the optional task prompt is already running.
- `placement: pane | workspace`, pane direction and focus can be chosen per call. Defaults come from plugin options, and the tool description shows the active defaults.
- If the caller's pane cannot be found (conversation not in Herdr, e.g. desktop app), the agent opens in a new workspace by default, or the call errors if options say `fallback: "error"`.

#### Tracking
- Each spawned agent is recorded against the parent's session ID. The parent can be reopened in any tab, pane or machine restart and `herdr_agents` still lists its agents.
- After a Herdr server restart the child panes come back running the same child conversations.
- Every model request includes a short list of the session's Herdr links (its parent and its agents), built from the DB. This holds after compaction, after reopening, and after a restart. Forks are not linked.
- Uninstalling can remove all tracking data: `/herdr-agents-purge`, then `opencode plugin remove`.

#### User commands
- `/herdr-spawn [flags] <task>` spawns without a model turn. `/herdr-agents` shows links and status.
- `/herdr-link <ref> --as child|parent [--rename]` and `/herdr-unlink <ref>` link and unlink existing sessions.
- `/herdr-agents-prune [--closed]` removes links whose session is gone.

#### Coordinating
- `herdr_agents`: the caller's parent (if any) and its agents. Each comes with opencode status (busy/idle), Herdr status (idle/working/blocked/done) and location (workspace/tab/pane, or "no pane"). Any session can call it to reconnect.
- Link changes made by another session (close, reopen, delete) are announced to the other side with a note that doesn't wake it.
- `herdr_send`: prompt an agent. `herdr_wait`: block until the agent settles, then return its last response.
- `herdr_close`: closes only the agent's own pane. If that pane was all that was left of the tab or workspace the plugin created, Herdr removes that too, and anything the user added stays.
- `herdr_open`: reopens an agent whose pane is gone in a new tab.
- `herdr_report`: a child sends a result to its parent conversation.

### What we're not doing

- Non-opencode agent kinds (claude, codex, …).
- Remote Herdr machines (`--machine`).
- Herdr worktree creation.
- TUI/GUI plugin parts (no modals or footer indicators). Slash commands are server-plugin commands (see "User slash commands"), not TUI parts.
- V1 plugin API.
- Live push of Herdr events into the conversation (no Herdr socket `events.subscribe` stream). Herdr status is read on demand. `herdr_wait` subscribes to opencode's own session events only while it is waiting.
- Changing or patching the Herdr-managed opencode integration files.

### Proposed End State Architecture

Before:

```mermaid
flowchart LR
  U[User] -->|manual: tab create, opencode, paste task| H[(Herdr)]
  P["Parent conversation<br/>(TUI in pane wB:p1)"] -->|subagent tool| C["child sessions<br/>parentID, hidden, no pane"]
  P -. "no link" .-> X["hand-started agent in another tab"]
```

After:

```mermaid
flowchart LR
  P["Parent conversation<br/>ses_P in pane wB:p1"] -->|herdr_* tool call| PL
  subgraph S["opencode-cli serve --service"]
    PL["herdr-agents plugin<br/>(Effect server plugin)"]
    ST[("herdr-agents.db (bun:sqlite, WAL)<br/>agent(child_id PK, parent_id idx, name)")]
    PL --- ST
  end
  PL -->|"execFile herdr … (JSON)"| H[(Herdr server)]
  PL -->|"session.create / prompt / get / context<br/>event.subscribe · synthetic · context hook"| OC[(opencode sessions)]
  H -->|"tab/pane/workspace + agent start -- --session ses_C"| CP["Child TUI ses_C<br/>(root session, own pane)"]
  CP -->|managed integration reports ses_C| H
  CP -->|herdr_report| PL
```

Spawn sequence (tab placement, plugin-side link):

```mermaid
sequenceDiagram
  participant M as Parent model (ses_P)
  participant PL as Plugin
  participant OC as opencode API
  participant H as herdr CLI
  M->>PL: herdr_spawn {task, placement?}
  PL->>OC: permission.assert(herdr.spawn, [placement])
  PL->>H: agent list → pane with agent_session == root(ses_P)
  PL->>OC: session.create {title: "<owner> (agent #1): <title>", location, agent?, model?}
  PL->>H: tab create --workspace W --cwd dir --label "#1 <title>" --no-focus
  PL->>H: agent start <name> --kind opencode --pane P -- --session ses_C
  PL->>PL: INSERT INTO agent (child_id=ses_C, parent_id=ses_P, name, layout…)
  PL->>OC: session.prompt(ses_C, task)
  PL-->>M: {sessionID, name, workspace, tab, pane}
```

Repo layout (own repo, like opencode-summary; see question "Plugin location"):

```text
opencode-herdr-agents/
├── package.json        # exports "." → ./src/index.ts; peer effect, @opencode/plugin
├── src/index.ts        # Plugin.define({id, effect}): options, tool + command transforms, context hook
├── src/<tool>.ts       # one module per tool/command (spawn, agents, send, wait, close, open, report, link, commands), injected Deps
├── src/herdr.ts        # Herdr CLI wrapper: run(args) → decoded {result} | HerdrError
├── src/db.ts           # bun:sqlite: open (WAL, busy_timeout), migrate (user_version), typed queries
├── src/registry.ts     # agent records on top of db.ts, session.deleted cleanup, link block + notices
├── src/lib.ts          # pure: options merge, caller-pane pick, location resolve, text extract, descriptions
├── test/lib.test.ts    # bun test
├── test/db.test.ts     # bun test, schema + queries on :memory:
└── README.md
```

Core pseudocode:

```text
callerPane(sessionID)                                   # root(sessionID) is also the owner (see "Spawning from a built-in subagent session")
  root = walk session.get(...).parentID until none      # subagents of the parent resolve to it
  panes = herdr agent list | filter agent_session.value == root
  return focused pane ?? first pane ?? none

spawn(input, ctx)
  opts   = merge(input, options, builtins)
  assert permission herdr.spawn [opts.placement]
  caller = callerPane(ctx.sessionID)
  if !caller: if opts.fallback == "error" → Tool.Error; else placement = "workspace"
  n, path = nextSeq(parent)                             # n = max(n)+1; path = parentRow.path + "." + n, or "n"
  title  = childTitle(ownerTitle, path, input.title)    # "<owner> (agent #1): Fix migrations"
  name   = input.name ?? herdrName(ownerTitle, path)    # "openspec-continue-change-1"
  child  = session.create({title, location: parent.location, agent?, model?})
  layout = create(placement, caller, label(path, input.title ?? task))   # "#1 Fix migrations"
  on failure after create: close layout we made, session.remove(child)
  agent start name --kind opencode --pane layout.pane -- --session child.id
  db.insert agent {child_id, parent_id: parent, n, path, name, title, kind, workspace_id, tab_id, pane_id, task, created_at}
  # name clash → UNIQUE(parent_id, name) violation or live Herdr name → suffix and retry (before agent start)
  if task: session.prompt(child, task)
  return {sessionID, name, location}

agentsOf(parent)                                        # 1 indexed query
  SELECT * FROM agent WHERE parent_id = ? ORDER BY created_at

resolve(parent, ref)                                    # tool input: sessionID, name or #path; also the ownership check
  ref is ses_*   ? SELECT … WHERE child_id = ? AND parent_id = ?
  ref is #?[\d.]+ ? SELECT … WHERE parent_id = ? AND path = ?
                 : SELECT … WHERE parent_id = ? AND name = ?

locate(record)                                          # list / close / open
  pane = agents.find(a => a.agent_session.value == record.child) ?? pane get record.layout.pane
  return pane ? {workspace, tab, pane, herdrStatus} : "gone"
```

### Design Questions

_None open._

### Resolved Design Questions

#### When to prefer `herdr_spawn` over the built-in `subagent` tool

Decision: config at two levels, global and per agent. A per-agent value overrides the global one. With no config at all, the built-in description applies. The plugin applies this as a hint through tool descriptions. Hard rules stay in opencode `permissions`, documented in the README.

The model picks between `herdr_spawn` and the built-in `subagent` by reading their descriptions on every request.

```ts
type Mode = "auto" | "herdr" | "subagent" | "off"
options: {
  prefer?: Mode                                   // global
  guidance?: string                               // global, appended to herdr_spawn's description
  agents?: Record<string /* agent ID */, {        // per-agent; each field overrides its global counterpart
    prefer?: Mode
    guidance?: string
  }>
}

preferenceFor(agent) = {
  mode:     agents[agent]?.prefer   ?? prefer   ?? "auto",     // "auto" = built-in description
  guidance: agents[agent]?.guidance ?? guidance ?? undefined,  // override, not concatenation
}
```

| Mode | `herdr_spawn` description | `subagent` description | Tools removed for that agent |
|---|---|---|---|
| `auto` (built-in, also the default with no config) | Use for visible or interactive agents, long or parallel work, work that must survive restarts, or when the user asks for a Herdr/tab/pane agent. Use `subagent` for a quick read-only lookup whose answer is needed now. | unchanged | none |
| `herdr` | Default tool for delegating work. Use it instead of `subagent` except for a quick read-only lookup. | appended: "Prefer `herdr_spawn` for delegated work; use this only for a quick read-only lookup." | none |
| `subagent` | Use only when the user explicitly asks for a Herdr/tab/pane agent. | unchanged | none |
| `off` | — | unchanged | `herdr_spawn`, `herdr_open` (the other tools stay, so existing agents can still be managed) |

- Setting `"auto"` on an agent restores the built-in description for that agent, even when a global `prefer` is set.
- Example: `prefer: "herdr"` + `agents: { plan: { prefer: "subagent" } }` → every agent prefers Herdr except `plan`.

```text
tool.transform: herdr_spawn.description = describe(preferenceFor(undefined))   # global/built-in; correct even if the hook never runs
session.hook("context", e):
  p = preferenceFor(e.agent)
  if p equals the global preference and p.mode != "herdr": return            # nothing agent-specific to patch
  applyPreference(e.tools, p)       # pure, in lib.ts, unit-tested; rewrites herdr_spawn / subagent descriptions, deletes for "off"; missing keys ignored
```

Hard rules are opencode config only, documented in the README:

```jsonc
{
  "plugins": [{ "package": "opencode-herdr-agents", "options": {
    "prefer": "herdr",
    "guidance": "Use a Herdr agent for anything that edits code.",
    "agents": { "plan": { "prefer": "subagent" }, "explore": { "prefer": "off" } }
  }}],
  "permissions": [
    { "action": "herdr_spawn", "resource": "*", "effect": "ask" }          // ask before every spawn
  ],
  "agents": {
    "build":   { "permissions": [{ "action": "subagent",    "resource": "*", "effect": "deny" }] },  // build must use Herdr
    "general": { "permissions": [{ "action": "herdr_spawn", "resource": "*", "effect": "deny" }] }   // background subagents cannot open panes
  }
}
```

Facts (verified 2026-11-08 against the V2 docs and the 2.2.6 types):
- **Permissions:** `permissions` is an ordered list of `{action, resource, effect}`, and the last matching rule wins. Built-in defaults come first, then global rules, then `agents.<id>.permissions`. `subagent` checks action `subagent` with resource = the target agent ID.
- **Plugin actions are allowed by default.** Every agent's base policy starts with `{action: "*", resource: "*", effect: "allow"}`, so `herdr_spawn` / `herdr_close` / `herdr_open` run without a prompt unless the user adds a rule.
  - `explore`, `title` and `summary` deny `*`.
  - `general` denies only `subagent`, so a `general` subagent can call `herdr_spawn` (see "Spawning from a built-in subagent session").
- **`session.hook("context", e)`** runs before every agent-loop model request. `e.agent` is the agent ID, and `e.tools` is a mutable `Record<name, {description, input}>`. The edit is in memory with no I/O.
- **`ToolEditor.update`** is global, and its load order against the built-in `subagent` registration is not verified. It is not used.
- **To check in phase 3:** the exact `e.tools` keys (`herdr_spawn`, `subagent` expected; the plugin logs them once), and whether a tool denied by `permissions` is hidden from the model or only fails when called.

Not chosen:
- A, a fixed description: users cannot steer the choice.
- B, a global `prefer` only, patching `subagent` through `ToolEditor.update`: no per-agent choice, and it depends on load order.
- C, blocking `subagent` in `execute.before`: duplicates `permissions`, and the model sees a failed call followed by a retry.

#### Spawning from a built-in subagent session

Decision: B. The owner is the **root** conversation.

When a built-in subagent (e.g. `general`) calls a `herdr_*` tool, `ctx.sessionID` is a hidden child session (it has `parentID`).

```text
owner(ctx.sessionID) = root(ctx.sessionID)                # walk parentID; already computed for caller-pane resolution
spawn:     row.parent_id = owner                          # listed by the root; link block + reports go to the root
ownership: allowed if row.parent_id == caller || row.parent_id == root(caller)
depth / title / name: computed from the owner
```

- The main conversation sees the agent in `herdr_agents` and in its link block, and `herdr_report` wakes the main conversation.
- The subagent that spawned the agent can still `send` / `wait` / `close` it, because the ownership check accepts the caller's root.
- Plugin-spawned agents are roots themselves (no `parentID`), so their own spawns keep `parent_id = <that agent>` and nesting is unchanged.
- To forbid spawning from background subagents, deny `herdr_spawn` for that agent in `permissions` (see the example above).

Not chosen:
- A, the hidden child owns the agent: the main conversation cannot see it, and reports wake the hidden session.
- C, refusing spawns from sessions with `parentID`: `permissions` already covers this per agent.

#### Child session title

Decision: C. Fork style plus a model-written topic: `<owner title> (agent #<path>): <title>`. Without a `title` input, the title is `<owner title> (agent #<path>)`.

- **`path`:** a per-owner sequence `n`, stored in the DB as `max(n)+1` over existing rows. A number can come back only after its row was deleted.
  - For a nested agent, `path` is the parent agent's `path` + `.` + `n`, e.g. `Foo (agent #1.2)`.
  - It is built from DB rows, not by parsing titles, so a renamed parent doesn't break numbering.
- **`owner title`:** the title of the top-level conversation (not of the parent agent), cut to 40 chars with `…`. An unset or default title (`^(New session|Child session) - <ISO>$`) is replaced by `Session <ownerID[4..10]>`.
- **`title` input:** optional, 3–6 words about the task. The tool description asks the model to pass it. It is cut to one line of ≤ 60 chars.
- **Effects:**
  - Because the title is set at `session.create`, opencode's auto-title never runs for the child.
  - `/rename` still works.
  - A later rename of the owner does not change child titles, as with forks.
  - Forking a child gives `… (agent #1): Fix migrations (fork #1)`.

Facts (opencode-cli 2.2.6 binary, 2026-11-08):
- **Fork naming:** `projectFork` sets the title to `bh(source.title)`:
  ```js
  bh = (e) => { if (e === undefined) return
    let T = e.match(/^(.+) \(fork #(\d+)\)$/)
    if (T) return `${T[1]} (fork #${Number.parseInt(T[2], 10) + 1})`
    return `${e} (fork #1)` }
  ```
  - The number comes from the source title, not from a fork count, so forking `X` twice gives two `X (fork #1)`.
  - Forks are top-level (`parent_id: null`, `fork_session_id` = source), like this plugin's children.
- **Auto-title runs only on untitled roots:** `SessionRunner` calls `SessionTitle.generate(…, {onlyIfMissing})` only when `!session.parentID` and the title is unset or default. The title is generated from the first user message. `session.update({title: ""})` forces a regeneration.
- The parent's own title is usually generated by the time it calls a tool, but generation is async, hence the `Session <id>` fallback.

Not chosen:
- A, no title (auto-title from the task): shows a good topic, but nothing points to the parent.
- B, `<owner title> (agent #N)` only: every child of one owner looks the same apart from `N`.
- D, auto-title, then rename on the first `session.renamed`: needs an event subscription, races user renames, and makes two title writes.

#### Herdr agent name and tab label

Decision: C. The session title, the Herdr agent name and the Herdr label share the same `path`. This replaces the earlier `oc-<6 chars of child id>` decision.

| Thing | Format | Example (owner "openspec continue-change skill for opencode", title "Fix migrations") |
|---|---|---|
| Session title | `<owner title> (agent #<path>): <title>` | `openspec continue-change skill for opencode (agent #1): Fix migrations` |
| Herdr agent name | `<owner slug>-<path with . → ->` | `openspec-continue-change-1`, nested `openspec-continue-change-1-2` |
| Tab label (`tab`) / pane label (`pane`, via `pane rename`) | `#<path> <title or task start>`, ≤ 40 chars | `#1 Fix migrations` |
| Workspace label (`workspace` or fallback) | `<owner title short> #<path>` | `openspec continue-change… #1` |

- **Owner slug:** lowercase the owner title, replace each run of chars outside `[a-z0-9]` with `-`, and trim `-`. Keep whole words up to ≤ 24 chars so that the name stays ≤ 32. Prefix `oc-` if it doesn't start with a letter. An untitled owner uses `oc-<ownerID[4..10]>`.
- **Name clash** with a live Herdr agent (another owner with the same title start): spawn checks the names in its `agent list` first and picks `-<2 chars of owner id>` if taken. If `agent start` still fails with an error that mentions the name, it retries once (Herdr documents no specific error code for a clash).
- **Overrides:** the optional `name` input still overrides the Herdr name. Tools accept `#<path>` / `<path>` as an agent ref next to the session ID and the name.
- **After a restart:** Herdr restores labels (`session.json`) but not agent names, which follow live `agent start` processes. Resumed panes therefore keep their label but lose the name. Locating is by session anyway ("Locating an agent later"), and `herdr_open` sets the name again.

Facts: Herdr names must match `[a-z][a-z0-9_-]{0,31}` and be unique among live agents in every workspace (research §1). Tab and workspace labels are free text and restored after a restart (research §3).

Not chosen:
- A, `oc-<6 chars of child id>`: unique, but tells a human nothing about which conversation owns the agent.
- B, the name only: the tab bar, which is what a human actually looks at, would still be unlabelled.

#### `herdr_wait` mechanism and result

Decision: B, events.

```text
wait(child, timeoutMs)
  sub  = event.subscribe({types: ["session.execution.succeeded","session.execution.failed","session.execution.interrupted"]})
         | filter sessionID == child                      # subscribe first: no missed transition
  info = session.get(child)
  if !running(info): return result(info.outcome)          # running = busy set and (idle absent or idle < busy)
  race:
    first(sub)                 → idle | failed(error) | interrupted(reason)
    every 3 s: herdr status of the child pane == "blocked" → blocked
    sleep(timeoutMs)           → timeout
  text = last assistant text from session.context(child)  # for idle/failed/interrupted/blocked
```

What `herdr_wait` must do: block until the child agent has finished its current work (or a timeout passes), then return its last answer so the parent can use it.

Facts (opencode 2.2.6 types, `@opencode/schema`, `@opencode/client`):
- `session.wait` is `POST /api/experimental/session/{id}/wait`. Its input is `{sessionID}` only (no timeout), and its output is `void`. In the plugin it comes from `ExperimentalSessionApi`, and the client already marks the old non-experimental alias as `@deprecated … Removed in the next minor`. It can change between minors.
- **Stable alternatives exist:**
  - `Session.Info` has `time.busy` (start of the latest run), `time.idle` (end of the latest run) and `outcome: "succeeded" | "failed" | "interrupted"` ("recorded at `time.idle`"). A session is running when `busy` is set and `idle` is absent or older than `busy`.
  - Durable events `session.execution.started | succeeded | failed (error) | interrupted (reason: user | shutdown | superseded | inactivity)`, plus the ephemeral `session.status` (`idle | busy | retry{attempt, message, next}`).
  - `ctx.event.subscribe({types})` is a documented, non-experimental plugin API (a typed `Stream`).
- The last answer comes from `session.context(child)` (messages since the last compaction). It takes the text parts of the newest assistant message.
- "Blocked" (a permission/question prompt in the child) is not an opencode status. Herdr's pane `agent_status: "blocked"` reports it.

Options considered:
- Option A: `session.wait` (experimental), raced with a timeout, then `session.context`. Simplest (one call), but it depends on an experimental endpoint with no timeout and no outcome. Blocked detection needs a separate Herdr poll alongside.
- Option B: events. Subscribe first, then read `session.get` once (to catch "already idle" and avoid a race), then wait for the first `session.execution.{succeeded|failed|interrupted}` for the child. Race it with the timeout and with a Herdr status check every few seconds for `blocked`.
  - Stable public APIs only, and it returns the **outcome** (succeeded / failed + error / interrupted + reason).
  - About 30 lines, scoped to the tool call (the subscription closes with the fiber).
- Option C: poll `session.get` every 1 s until `idle ≥ busy`, and read `outcome`. Stable and simplest to reason about, but up to 1 s of extra latency and one request per second per wait.
- Option D: `herdr agent wait` on the pane status. Needs a live pane, gives no answer text, and only knows Herdr's view.

| | A: session.wait | B: events | C: poll session.get | D: herdr agent wait |
|---|---|---|---|---|
| API stability | experimental | stable | stable | stable (Herdr) |
| Latency | immediate | immediate | ≤ poll interval | immediate |
| Outcome (failed / interrupted) | no | yes | yes (`outcome`) | no |
| Needs a pane | no | no | no | yes |
| Timeout | raced by us | raced by us | loop bound | `--timeout` |
| Blocked detection | + Herdr poll | + Herdr poll | + Herdr poll (same loop) | yes |
| Code | ~10 lines | ~30 lines | ~20 lines | ~10 lines |

Result for all options: `{status: "idle" | "failed" | "interrupted" | "blocked" | "timeout", text?, error?, herdrStatus?}`. A timeout is a normal result, not an error. Default `timeoutMs` is `options.waitTimeoutMs` (10 min).

Not chosen:
- A, experimental `session.wait`: no timeout, no outcome, and it may change between minors.
- C, poll `session.get`: up to one interval of latency and a request per second. It stays the fallback if the event stream proves unreliable.
- D, `herdr agent wait`: needs a live pane, and gives no answer text and no opencode outcome.

#### `herdr_close`: what gets closed, and what happens to the session

Decision: C. Close **only the agent's pane**, found by session ("Locating an agent later"). Herdr removes the tab or workspace by itself when that pane was the last thing in it, so an untouched layout disappears completely, and anything the user added survives. There is no `force` input. The session is kept by default, and `delete: true` also removes the session and the row.

```text
close(caller, ref, {delete})
  assert permission herdr_close [child]
  rec  = resolve(caller, ref)                # parent_id = caller, else "not your agent"
  pane = locate(rec)                         # by session, then stored pane_id
  if pane: herdr pane close <pane>           # Herdr drops the empty tab/workspace itself
  if delete: session.remove(child); DELETE row
  else: UPDATE agent SET closed_at = now
  if caller != parent: synthetic note to parent (see "Link awareness")
```

**What `kind` is.** When `herdr_spawn` runs, it creates exactly one new Herdr unit for the agent, depending on `placement`. The DB row stores which unit that was in `kind`, plus its IDs:

| `kind` | What spawn created | What the plugin owns | Stored IDs |
|---|---|---|---|
| `tab` (default) | a new tab in the caller's workspace, with one pane running the agent | that tab and its pane | `workspace_id`, `tab_id`, `pane_id` |
| `pane` | a split of the caller's pane, so the agent pane sits **inside the caller's tab** | only that pane (the tab belongs to the user) | `workspace_id`, `tab_id`, `pane_id` |
| `workspace` | a new workspace with one tab and one pane | the workspace, its tab and its pane | `workspace_id`, `tab_id`, `pane_id` |

```mermaid
flowchart LR
  subgraph W1["caller's workspace"]
    subgraph T1["caller's tab"]
      CP["caller pane"]
      SP["agent pane<br/>kind = pane"]
    end
    subgraph T2["new tab · kind = tab"]
      AP["agent pane"]
    end
  end
  subgraph W2["new workspace · kind = workspace"]
    subgraph T3["tab"]
      WP["agent pane"]
    end
  end
```

**Why closing needs care.** After spawn, the user (or another agent) can change what is inside that unit:
- split the agent's tab to run a shell or a dev server next to it,
- add tabs to the agent's workspace,
- move the agent pane into another tab or workspace (its pane ID changes).

"Close what the plugin created" would then also kill the user's panes.

Verified in Herdr 0.9.5 (2026-11-08, throwaway workspace): closing a pane leaves the tab when other panes remain. Closing a tab's **last** pane removes the tab, and closing the last pane of a workspace's last tab removes the workspace. So closing just the agent's pane cleans up an untouched tab or workspace by itself.

Options considered (what gets closed):
- Option A: close the recorded unit (`kind`) only if it still contains nothing but the agent's pane. Otherwise refuse, listing the extra panes, unless `force: true`.
- Option B: always close the recorded unit (tab or workspace), including whatever the user added.
- Option C: always close **only the agent's pane** (found by session, see "Locating an agent later"). Herdr removes the tab or workspace if that pane was the last thing in it.
  - Untouched tab/workspace: same result as A or B (everything the plugin created is gone).
  - User added panes or tabs: they survive, and only the agent pane goes. No refusal and no `force` needed.
  - Agent pane moved elsewhere: only that pane closes, wherever it is now.
  - `kind` stays in the row for `herdr_agents` ("opened as a tab") and as the default placement for `herdr_open`.

| Situation | A: unit, refuse if shared | B: always the unit | C: only the agent pane |
|---|---|---|---|
| Untouched tab/workspace | closed | closed | closed (Herdr removes the empty unit) |
| User split the agent's tab | refused (or `force` kills the user's pane) | **user pane killed** | agent pane closed, user pane kept |
| User added tabs to the agent's workspace | refused | **user tabs killed** | agent pane closed, workspace and user tabs kept |
| Agent pane moved into the user's tab | unit check gets confusing | **may close the user's tab** | agent pane closed |
| `kind = pane` (split of the caller's tab) | closes the pane | closes the pane | closes the pane |
| Extra input | `force` | none | none |

What happens besides the pane (all options):
- Session: kept by default, so the conversation stays in the session list and `herdr_open` can bring it back. `delete: true` also calls `session.remove` and deletes the row.
- Row: `closed_at` is set (kept for `herdr_open`).
- Ownership: only rows with `parent_id = caller` can be closed. Other agents return "not your agent".
- Pane already gone: no Herdr call, just set `closed_at`.
- Linked agent (`origin = linked`, `kind IS NULL`): refused, since the plugin created no layout for it (see "User slash commands").
- Herdr `confirmation_required` → `Tool.Error` with Herdr's message.

Not chosen:
- A, close the unit and refuse if it is shared (unless `force`): needs a `force` flag, and with `force` it kills the user's panes.
- B, always close the recorded unit: kills panes and tabs the user added.

#### Spawn: order, rollback, initial task

Decision: order A, task delivery A, DB row A.

| # | Step | On failure |
|---|---|---|
| 1 | `permission.assert(herdr_spawn, [placement])` | stop, nothing created |
| 2 | resolve caller pane; apply `fallback` | stop (or `fallback: error`) |
| 3 | `nextSeq` → `n`, `path`; `session.create({title: childTitle(…), location, agent?, model?})` → `ses_C` | stop |
| 4 | create layout (tab / pane split / workspace) with its label (see "Herdr agent name and tab label") → IDs | `session.remove(ses_C)` |
| 5 | DB `INSERT agent` (ownership + layout IDs) | close layout, remove session |
| 6 | `agent start <name> --kind opencode --pane <p> --timeout <ms> -- --session ses_C` | close layout (frees the name), `DELETE` row, remove session |
| 7 | — (the link block is rebuilt from the DB on the next request; see "Link awareness") | — |
| 8 | `session.prompt(ses_C, task)` if a task was given | **keep** the agent; return success with `warning: "task not delivered: <msg>; use herdr_send"` |
| 9 | return `{sessionID, name, placement, workspaceID, tabID, paneID}` | — |

- Rollback runs in reverse, best effort. Undo errors are logged, and the original error is returned. An interrupted tool call also rolls back steps 3–6 (compensations in one Effect).
- The task goes in through `session.prompt` over the opencode API, as exact text.
- The row is written at step 5, so a crash mid-spawn still records which layout the plugin owns.
- Facts: `opencode --session <id>` attaches to an existing session. `agent start` needs an idle shell pane and keeps the name reserved on `agent_not_ready` until the pane exits. Herdr records the child's session ~1–8 s after start, and spawn doesn't wait for that.

Not chosen:
- Order B, layout → plain `opencode` → learn the session ID from Herdr: slower, the ID has to be polled for, and there is nothing to roll back to.
- Order C, prompt before `agent start`: ~1–3 s faster, but a later failure would have to stop a running turn that may already have used tools.
- Task B, typing into the pane: depends on TUI readiness and terminal escaping.
- Row B, insert at the end: a crash between 4 and 6 leaves a tab the plugin doesn't know it created.

#### Child agent and model

Decision: A. Optional `agent` and `model` tool inputs are passed to `session.create`. Defaults: `options.agent` / `options.model`, else opencode's defaults for the location.

Not chosen:
- B, inherit the parent's current agent and model: surprising when the parent runs a planning agent or an expensive model.

#### Locating an agent later (list / close / open)

Decision: A. Look up by session first (`herdr agent list` → `agent_session.value == child_id`), then fall back to the stored `pane_id` (`pane get`, and check the session). When they differ, update the row's `workspace_id` / `tab_id` / `pane_id`. No match → "no pane" (the agent session can still run headless).

Not chosen:
- B, stored IDs only: breaks after a cross-workspace `pane move` (new pane ID).

#### `herdr_send` delivery

Decision: A. `session.prompt(child, text, {delivery})`, with `delivery: "queue"` (default) or `"steer"`. It works without a pane, and the pane's TUI shows it. Only the owning parent may send (`parent_id = caller`).

Not chosen:
- B, typing into the pane: needs a live, ready pane, and it is fragile for multiline text.

#### `herdr_open` (recover)

Decision: A. Only when `locate` returns "no pane". It opens the agent with the same placement rules and fallback as spawn (default from the row's `kind`, overridable), runs `agent start … -- --session <child>`, then updates the row and clears `closed_at`. If a pane is live, it returns that location and does nothing.

Not chosen:
- B, always open a new pane: the same session would end up in two panes, which Herdr's caller matching then has to tiebreak.

#### `herdr_report` delivery to the parent

Decision: A. `session.synthetic(parent, "[herdr agent <name>] <text>", {resume: wake, delivery: "queue"})`, with input `wake` (default `true`), so an idle parent wakes up to handle it. The parent is found with `SELECT parent_id FROM agent WHERE child_id = <caller>`. No row → error "no parent: not spawned by herdr-agents or parent deleted".

Not chosen:
- B, `session.prompt`: it would show as a message typed by the user.
- C, always `resume: false`: the parent only sees the report on its next turn. This is still possible with `wake: false`.

#### Link awareness (compaction, reopen, forks, forgetting)

Decision: 1 + 3 + 4. The DB is the only record of who is linked to whom. Every model request gets a fresh link block built from the DB by `session.hook("context")`. `herdr_agents` returns both directions with live status. Link changes are announced to the other side with a synthetic note. This replaces the earlier decision to use instruction entries (`herdr-agents` / `herdr-parent`).

```text
session.hook("context", e):                       # every agent-loop request; also applies `prefer` (same hook)
  parent   = SELECT parent_id, path, name FROM agent WHERE child_id = e.sessionID
  children = SELECT path, name, child_id, kind, title, closed_at FROM agent WHERE parent_id = e.sessionID ORDER BY n
  if !parent && children.empty: return            # unrelated sessions and forks: nothing added
  e.system.push(text(linkBlock(parent, children)))   # pure, in lib.ts
```

```text
<herdr-links>
You are Herdr agent #1 (openspec-continue-change-1) of session ses_P. Report results with herdr_report.
Your Herdr agents (live status: herdr_agents):
- #1 openspec-continue-change-1 · ses_C1 · tab · Fix migrations
- #2 openspec-continue-change-2 · ses_C2 · pane · Write tests (closed)
</herdr-links>
```

- **Cost:** two indexed SQLite queries per model step (< 1 ms) and no Herdr or opencode API calls. Live status is not included. The model calls `herdr_agents` for it.
- **Prompt cache:** the block's text changes only when rows change, so it doesn't invalidate the cache from step to step. It is appended last in `system`.
- **Size:** up to 20 children are listed, then `… and N more (herdr_agents)`.
- **What it fixes:**
  - Compaction and reopening in any tab or after a restart: the block is rebuilt each request.
  - A failed write: there are no writes to fail.
  - **Forks:** `Session.fork` copies the source's instruction entries (verified in the 2.2.6 binary: `fork` publishes `instructionEntries: Dh(source)`). With no entries, a fork has no rows and gets no block. Forks stay unlinked, like opencode forks.
  - The experimental `instructions.entry` API is no longer used.
- **Requests not covered:** auxiliary requests (`compaction`, `title`, `generate`) don't run the `context` hook, and they don't need to.

**Two-way `herdr_agents`** (any session may call it, including children):

```ts
output: {
  here:    Location | "no pane"                                   // the caller's own pane (by root session)
  self?:   { path, name, parentID }                               // set when the caller is a Herdr agent
  parent?: { sessionID, title, opencodeStatus, location | "no pane" }
  agents:  [{ path, name, sessionID, title, kind, closed, opencodeStatus, herdrStatus, location | "no pane" }]
}
```

- A child can reconnect explicitly: it learns who its parent is and whether that parent is busy or where it is.
- The tool description says: "Call this if unsure which agents you are linked to."

**Change notices** go out through `session.synthetic(…, {resume: false, delivery: "queue"})`, so they don't wake an idle session and show on its next step. The context block is already correct on that step anyway. The note says *what happened*.

| Event | Notified | Text |
|---|---|---|
| child closed by `herdr_close` from a different session (e.g. the root's subagent) | parent | `[herdr] agent #1 closed (session kept)` / `(deleted)` |
| child reopened by `herdr_open` | parent, when it is not the caller | `[herdr] agent #1 reopened in <tab>` |
| child session deleted (`session.deleted`) | parent | `[herdr] agent #1 (ses_C1) was deleted` |
| parent session deleted | each child | existing note ("Parent session deleted") |

- No note goes to the session that made the change itself, since its tool result already says it.
- Failures are logged and skipped.

Facts:
- `session.hook("context", e)`: `e.system` is a mutable `SystemPart[]` and `e.sessionID` / `e.agent` are given, and it runs for the agent loop only (Effect plugin docs, Hooks → Sessions).
- `Session.fork` copies the source session's `instructions` and `instructionEntries` into the fork (opencode-cli 2.2.6 binary).

Not chosen:
- Instruction entries without reconciliation (the earlier decision): stale after a failed write, and copied into forks.
- Instruction entries + reconciliation in the hook and a startup sweep: this would already need the hook query, and it adds writes, an in-memory digest and an experimental API on top.
- 5, copying the link into child session metadata + `/herdr-agents-rebuild`: recovers after DB loss, but needs read-merge-write on every metadata update and a full paged session scan. Losing the DB is an accepted risk; `/herdr-agents-purge` is a deliberate action.

#### Permissions

Decision: A. `permission.assert` in spawn, close and open, with action `herdr_spawn` / `herdr_close` / `herdr_open`, resources `[placement]` / `[childSessionID]`, and `source` = the tool call. Users can "allow always" or configure it in `permission`. Read-only tools (`agents`, `wait`) and `send` / `report` do not assert; they are covered by the ownership check.

Resolved (V2 permissions docs, 2026-11-08): a plugin-defined action defaults to **allow**. Every agent's base policy starts with `{action: "*", resource: "*", effect: "allow"}`, and only `explore` / `title` / `summary` deny `*`. The README documents an `ask` rule for users who want a prompt (see "When to prefer `herdr_spawn` over the built-in `subagent` tool").

Not chosen:
- B, tool-level permission only: no per-placement or per-agent resource to allow.
- C, assert on every tool: prompts for read-only calls.

#### Options schema and invalid options

Decision: A. Decode `ctx.options` with Effect `Schema`. An invalid field logs a warning and falls back to the built-in value for that field, and the plugin still loads. Tool descriptions are built from the decoded options inside the transform (e.g. "Default: new tab in caller's workspace, no focus").

```ts
{ placement?: "tab"|"pane"|"workspace", direction?: "right"|"down", focus?: boolean,
  fallback?: "workspace"|"error", herdrBin?: string, agent?: string, model?: string,
  startTimeoutMs?: number, waitTimeoutMs?: number, dbPath?: string, maxDepth?: number,
  prefer?: Mode, guidance?: string, agents?: Record<string, { prefer?: Mode, guidance?: string }> }   // see "When to prefer herdr_spawn …"
```

Not chosen:
- B, fail plugin load: one typo would remove every tool.

#### Nested spawning

Decision: B. Spawned agents have the same tools and may spawn their own agents, up to `options.maxDepth` (default 2). A top-level conversation is depth 0, its agents depth 1 and theirs depth 2. Depth comes from one recursive CTE over `parent_id`. Over the limit → `Tool.Error` "max agent depth 2 reached".

Not chosen:
- A, no limit: no guard against runaway fan-out.
- C, children cannot spawn: blocks legitimate delegation.

#### Rollout

Decision: A. One design, with plan phases as vertical slices. See structureOutline.md for the final 7 phases: (1) runner + DB + link block + read-only agents, (2) spawn, (3) placements + preference + commands, (4) send + wait, (5) close + open, (6) report + deletion + link commands, (7) purge + docs. This answers task open question 3.

Not chosen:
- B, all tools in one phase: no early end-to-end check of the riskiest part (spawn).

#### Testing approach

Decision: A. `bun test` on pure `lib.ts` (options decode, caller-pane pick, locate, Herdr envelope parse, assistant text extract, name sanitize, description text), using JSON fixtures recorded from Herdr. `db.ts` is tested on `:memory:` (migrate, insert, parent list, name uniqueness, depth CTE, delete cleanup). `herdr.ts` is tested with a fake runner. Plus a manual checklist: spawn tab/pane/workspace, fallback, Herdr restart resume, pane move, close with user panes present, open after close, report wake, compaction, purge.

Not chosen:
- B, integration tests against a live Herdr in CI: CI has no Herdr.

#### Plugin location

Decision: own repo `opencode-herdr-agents`, a sibling of `opencode-summary`, **local-only for now** (`"private": true`, no GitHub remote, CI, release or ai-tools cross-link until it is published). This matches the move of opencode-summary out of ai-tools (`6661ea5`). Plugin options need an `opencode.jsonc` entry anyway, so ai-tools links would add nothing.

- It is loaded through `~/.config/opencode/opencode.jsonc`, `plugins: [{ "package": "<local path or package name>", "options": {…} }]`.
- Repo conventions come from opencode-summary: `bun test`, conventional commits + commitlint/husky, and release-please + npm publishing when it is published.
- The ai-tools README gets a "Related projects" entry, as for opencode-summary (`README.md:46-48`).
- Packaging: plain TS, see "Packaging: plain TS vs build".

Not chosen:
- Inside ai-tools (`src/opencode-plugins/…` + `links.json` symlink): discovered plugins get no `options`, so the `opencode.jsonc` entry would still be needed, and this would reverse `6661ea5`.

#### Packaging: plain TS vs build

Decision: A, plain TS. `exports: {".": "./src/index.ts"}`, no build step. Re-check once with `opencode plugin add` of the first published version, and add the Bun build (B) only if that install fails.

Facts (probe, 2026-11-08, opencode 2.2.6): a throwaway project with `opencode.jsonc` `plugins` was loaded with `GET /api/plugin?location[directory]=…`. Each test package had `package.json` `exports: {".": "./src/index.ts"}` and a TS source with type annotations.

| Plugin spec | Result |
|---|---|
| `{ "package": "./local-pkg", "options": {"placement": "tab"} }` | `active`, source `local`; `ctx.options` = `{placement: "tab"}` |
| `"./node_modules/nm-pkg"` (TS inside a `node_modules` path) | `active` |
| `"nm-pkg"` (bare name, only in project `node_modules`) | `failed`: bare names are installed from npm into opencode's package cache (`~/.cache/opencode/packages/`, where `@magpie-community/opencode-kiro-auth` lives), not resolved from the project |

So plain TS works for local-path loading, also under `node_modules`. The published-package path was not tested (that needs npm), but the Effect publish docs show exactly `exports: {".": "./src/index.ts"}`. The opencode-summary build exists only because of the Solid **TSX** transform, which a server plugin doesn't use.

`package.json`: `type: module`, peer `effect` + `@opencode/plugin`, `files: ["src", "README.md", "LICENSE"]`. Dev use: `opencode.jsonc` → `{ "package": "/abs/path/opencode-herdr-agents", "options": {…} }`.

Not chosen:
- B, Bun build to `dist/` (opencode-summary pattern): only needed for the Solid TSX transform, which a server plugin doesn't use. It adds a build step, a CI artifact and source maps. It stays as the contingency.

#### Link mode: plugin-side link vs native `parentID`

Decision: A, a plugin-side link, with no `linkMode` option. The child is created as a top-level session with no `parentID`, and the link lives only in the plugin's `agent` table (see "Relationship store and lookup by ID"). This answers task open question 1.

Accepted trade-offs: no TUI `up`/`down` navigation between parent and child, and the link is lost if the plugin is uninstalled (the child stays an ordinary conversation).

How a child is tied to its parent in opencode. The link answers "which agents belong to this conversation", and it can live in one of two places:

- **opencode's own tree (`parentID`):** opencode sessions have an optional `parentID` field. It is set at creation, cannot be changed, and is what the built-in subagent tool uses. opencode treats such a session as part of its parent: it is hidden from the session list, it is reached in the TUI with `up`/`down`, and it is deleted with the parent.
- **The plugin's own table (plugin-side link):** the child is created as an ordinary, independent session (no `parentID`), exactly as if the user had started a new conversation. The only record that it belongs to the parent is the plugin's `agent` row (`child_id → parent_id`). opencode doesn't know about the relationship; the plugin does.

Why this matters here: Herdr's opencode integration only tracks **top-level** sessions. For any session with a `parentID`, it reports the top-level ancestor instead (research §1). When a child with `parentID` was opened directly in a pane, Herdr recorded no session for that pane at all. Herdr's session record is what drives pane status and what it uses to resume a pane after a restart.

```mermaid
flowchart TB
  subgraph A["Option A: plugin-side link"]
    PA["ses_P (top-level)"]
    CA["ses_C (top-level)"]
    DB[("agent row<br/>child_id=ses_C → parent_id=ses_P")]
    PA -.- DB -.- CA
    CA -->|"Herdr records ses_C for its pane"| HA["status shown ✔<br/>resumed after restart ✔"]
  end
  subgraph B["Option B: native parentID"]
    PB["ses_P (top-level)"]
    CB["ses_C (parentID=ses_P)"]
    PB --> CB
    CB -->|"Herdr records nothing for its pane"| HB["no status ✘<br/>plain shell after restart ✘"]
  end
```

What the user sees with each:

| | A: plugin-side link | B: native `parentID` |
|---|---|---|
| Child in the TUI session list (`<leader>l`) | listed like any conversation | hidden; reached only from the parent with `up`/`down` |
| Herdr pane status (idle/working/blocked) | shown | not shown |
| After a Herdr/computer restart | pane reopens the same child conversation | pane comes back as an empty shell; the user reopens the child by hand |
| Child's permission prompts | block only the child's pane | also mark the **parent's** pane as blocked |
| Deleting the parent | child stays; plugin notifies it (see "Parent session deleted") | child deleted with it |
| "Which agents belong to P?" | plugin's `agent` table | opencode `GET /api/session?parentID=P` |
| Works if the plugin is removed | link is lost (child stays an ordinary conversation) | link stays in opencode |

Not chosen:
- B, native `parentID`: Herdr records nothing for the child's pane, so there is no status, and after a restart the pane comes back as a plain shell. This breaks the "survives restart" goal. The child would also be hidden from the session list, deleted with its parent, and its prompts would mark the parent's pane as blocked.
- C, `parentID` + the plugin reports `pane.report_agent_session` for the child pane itself: races the managed integration (which reports nothing, or the parent once the user navigates `up`), uses the raw socket, and depends on Herdr's internal integration protocol.
- D, a configurable `linkMode` option: adds a second code path for a mode that is broken on today's Herdr.

#### Resolving the caller's pane

Decision: A. Walk `parentID` to the root session, then run one `herdr agent list`. Keep entries with `agent == "opencode"`, `agent_session.kind == "id"` and `value == root`. Tiebreak: `focused`, then list order. No match → configured `fallback`. Herdr unreachable → `Tool.Error`. The DB is not used to locate the caller. `herdr_agents` may use `api snapshot` when it needs labels.

Rationale: Herdr is the only live source for which pane shows a session. A cached or recorded location can be stale (cross-workspace moves, TUI session switch, closed panes), so it would still need a live check, which costs the same one CLI call (<10 ms). A also never guesses: a missing match always follows the user's `fallback` setting.

The plugin runs in the opencode service, not in a pane, so it has no `HERDR_PANE_ID`. "New tab in the caller's workspace" needs the caller's workspace, and the only key the plugin has is the tool call's `sessionID`.

Live data (2026-11-08): `herdr agent list` returns one entry per agent pane, including other agent kinds:

```text
pane   agent     agent_session.value              status   focused
w2:p2  opencode  ses_e58596d89ffekpvAnW5z7XUdc2   idle     false
wA:p6  claude    ee41c2cd-bcce-4ac7-be35-…        idle     false
wB:p1  opencode  ses_e4940d94bffe0aGcqw5pX3klkN   working  true    ← this conversation
```

Each entry has `pane_id`, `tab_id`, `workspace_id`, `focused`, `agent_status`, `agent_session{kind, value}`. There were no duplicate sessions in this sample, and every pane had a session reference.

Cases:

| Caller | Herdr's record | Result with A |
|---|---|---|
| Top-level conversation in a pane | its own session ID | match → its workspace |
| Built-in subagent of that conversation (has `parentID`) | the **top-level** ID (integration reports the root) | walk `parentID` up to the root → match |
| Plugin-spawned agent (top-level, own pane) | its own ID | match → spawns into the agent's workspace |
| Same session open in two panes | two entries | prefer `focused`, else the first in list order |
| Conversation not in any pane (desktop/web app, or the TUI in that pane has switched to another session) | none | `fallback`: new workspace, or error |
| Pane just opened (integration reports after ~1–8 s) | none yet | `fallback` |
| Herdr not running / socket unreachable | CLI error | `Tool.Error` "Herdr is not reachable", whatever the `fallback` setting (nothing can be created) |

- Option A: walk `parentID` to the root (`session.get` per level, usually 0–1), then `herdr agent list`. Filter `agent == "opencode"` and `agent_session.kind == "id"` and `value == root`. Tiebreak: `focused`, then list order. One CLI call.
- Option B: as A, but with `herdr api snapshot`. One call that also returns tab and workspace labels and layouts, but a much bigger payload than spawn needs.
- Option C: use the UI-focused pane (Herdr's default without `--current`). Wrong whenever the user is looking at another tab while the agent runs, which is the normal case for a background agent.
- Option D: A, plus a fallback hint: if there is no live match and the caller is a plugin-spawned agent, use the `workspace_id` from its own `agent` row if that workspace still exists. This covers "agent's pane closed but it keeps running and spawns". It is a rare case and adds a branch.

- Option E: DB-first. Cache each caller's last resolved pane in a `session_pane(session_id PK, pane_id, workspace_id, seen_at)` table, and use it before asking Herdr.
  - A cached pane can be wrong: cross-workspace moves change pane IDs, the TUI in that pane can switch to another session, and panes get closed. So every cache hit needs a live check (`herdr pane get <id>` + compare `agent_session.value`). That is one CLI call, the same as A's single `agent list`.
  - Measured: `herdr agent list` and `herdr pane get` each take under 10 ms (`time -p` reports `0.00`). The cache saves nothing and adds a table plus invalidation.

What the DB can and cannot answer here:
- The `agent` table records **children** the plugin spawned, with the layout it created. It knows the caller's location only when the caller is itself a plugin-spawned agent (Option D), and even then only where it was **created**, not where it is now.
- For an ordinary conversation (the usual parent), the DB has no row. Only Herdr knows which pane shows that session.
- So Herdr is the source of truth for live location, and the DB supplies identity and ownership. This is the same split as "Locating an agent later": look up by session in Herdr, with the stored IDs as a hint.

Not chosen:
- B, `api snapshot` for every lookup: a much bigger payload than spawn needs. It is kept only for `herdr_agents` labels.
- C, UI-focused pane: wrong whenever the user is looking at another tab.
- D, DB hint for spawned callers: it can spawn into a workspace that exists but that the user is no longer using, which overrides the configured `fallback`. It is a rare case.
- E, DB cache + live check: still needs one CLI call, and adds a table and invalidation for no saving.

#### Running Herdr

Decision: B. Run the Herdr CLI through `Bun.spawn([bin, ...args], {stdout: "pipe", stderr: "pipe", signal, timeout, env})`, wrapped in an Effect whose interruption aborts the signal.
- Exit 0: parse stdout `{result}`. Exit 1: stderr `{error:{code, message}}` → `HerdrError{code, message}`. Exit 2 → `HerdrError{code: "usage"}`. Spawn throw (not found) → `HerdrError{code: "not_installed"}`. Timeout or abort → `HerdrError{code: "timeout" | "interrupted"}`.
- Child env: `process.env` minus `HERDR_ENV`, `HERDR_PANE_ID`, `HERDR_TAB_ID`, `HERDR_WORKSPACE_ID`. Every command gets explicit targets.
- There is one `run(args, opts)` function, injected, so tests use a fake runner with recorded JSON.

How the plugin calls Herdr from Effect. Every tool needs Herdr: list agents, create a tab, pane or workspace, start an agent, close, and so on.

What any mechanism must do:
- Run a request and get back the typed `result`, or a typed error with Herdr's `code` (`pane_not_found`, `agent_not_ready`, `confirmation_required`, …), so tools can branch on it.
- Be interruptible. Effect tool cancellation is fiber interruption, so a cancelled tool call must not leave a process or socket hanging.
- Have a timeout per call. `agent start` can legitimately take up to `--timeout`, and everything else is <10 ms.
- Work without `HERDR_*` env. The service has none, and both the CLI and the socket fall back to the default `~/.config/herdr/herdr.sock`.
- Be replaceable in tests by a fake runner that returns recorded JSON.

The plugin API has no process runner (`ctx.shell` is a hook only). The runtime is Bun 1.4.4, which we already depend on for `bun:sqlite`.

- Option A: CLI through `node:child_process.execFile(bin, args)`, wrapped in `Effect.callback`. Interruption → `child.kill()`.
  - Exit 0: parse stdout `{result}`. Exit 1: parse stderr `{error:{code, message}}` → `HerdrError{code, message}`. Exit 2 (usage error) → `HerdrError{code: "usage"}`. Spawn failure (ENOENT) → `HerdrError{code: "not_installed"}`.
  - No shell, so args are passed verbatim with no quoting or injection risk (task text and labels go in as single argv entries).
  - The same code would run on Node if opencode ever moved off Bun.
- Option B: CLI through `Bun.spawn([bin, ...args], {signal})`. Same contract as A, with native `AbortSignal` kill and `await proc.exited`. Bun-only, which is no new constraint given `bun:sqlite`. It is about as small as A.
- Option C: `effect/process` (`ChildProcess`) + a spawner layer.
  - Idiomatic Effect, but the API is marked unstable, and it needs `NodeChildProcessSpawner.layer` from `@effect/platform-node-shared`.
  - That package is not host-redirected, so it would be bundled with its own Effect-version coupling. That is the risk the Effect plugin docs warn about.
- Option D: raw Herdr socket (`node:net`, newline-delimited JSON), like the managed integration.
  - No process per call, and the same methods as the CLI (`tab.create`, `agent.start`, …), plus `events.wait` / `events.subscribe`, which the CLI doesn't expose.
  - The plugin would implement framing, request IDs, timeouts and reconnects itself, and pin to socket protocol 22. It goes against the task constraint "Herdr controlled via its CLI".
- Option E: A or B for commands, plus the socket only for events (e.g. push `pane.closed` / `agent_status_changed` instead of reading on demand). This is two transports. It is only worth it if live push becomes a goal, and "live push" is currently out of scope.

| | A execFile | B Bun.spawn | C effect/process | D socket |
|---|---|---|---|---|
| Matches task constraint (CLI) | yes | yes | yes | no |
| Extra deps | none | none | bundled platform pkg | none |
| Interruption | `kill()` in finalizer | `AbortSignal` | built in | close socket |
| Per-call cost | process spawn (<10 ms observed) | same | same | lowest |
| Events | no | no | no | yes |
| Runtime coupling | Node or Bun | Bun | Effect platform version | none |
| Code to own | ~40 lines | ~40 lines | ~30 lines + layer wiring | framing, IDs, reconnects (~150+) |

Probe in the running service (2026-11-08; throwaway plugin, since deleted):

| Check | Result |
|---|---|
| Runtime | `Bun` global present, Bun 1.4.4, darwin/arm64 |
| `Bun.which("herdr")` | `~/.local/share/mise/installs/herdr/latest/herdr` (0.9.5, not the 0.9.3 in `~/.local/bin`) |
| `Bun.spawn(["herdr","agent","list"])` | exit 0, valid `agent_list`, 5 ms |
| `Bun.spawn(["herdr","pane","get",""])` | exit 1, stderr `{"error":{"code":"pane_not_found",…}}` |
| `Bun.spawn(["sleep","5"], {signal})` + `abort()` | exit 143, `signalCode: "SIGTERM"` (interruption works) |
| `execFile("herdr", ["agent","list"])` | ok, 5 ms |
| Missing binary | `Bun.spawn` throws `Executable not found in $PATH` synchronously |
| `process.env` | **`HERDR_ENV=1`, `HERDR_PANE_ID=w2:p2`, `HERDR_TAB_ID`, `HERDR_WORKSPACE_ID`, `HERDR_SOCKET_PATH` present** |

**Correction to research §6:** the service running now is PID 49203, `~/.opencode/bin/opencode serve --service` (v2.2.5). It was started at 23:41 by a TUI in Herdr pane `w2:p2` and inherited that pane's env. Research saw the Desktop-launched service, which had no `HERDR_*`. So the service env depends on who started it, and it can name a pane that has **nothing to do with the caller**.
- With `HERDR_PANE_ID` set, Herdr CLI commands that default to "current" act on that pane (e.g. `pane split` with no target splits `w2:p2`).
- **Rule:** spawn `herdr` with `HERDR_ENV`, `HERDR_PANE_ID`, `HERDR_TAB_ID` and `HERDR_WORKSPACE_ID` removed from the child env, and always pass explicit targets (`--workspace`, `--pane`, pane IDs). Keep `HERDR_SOCKET_PATH`: it is the same default socket path.
- The caller resolution decided in "Resolving the caller's pane" never reads these variables, so it is unaffected.

About the runtime: opencode V2 ships as a Bun-compiled single executable. Both installs here are (`opencode-cli` 2.2.6 from Desktop, `~/.opencode/bin/opencode` 2.2.5), and plugins run in that process. The docs don't promise Bun as a plugin API guarantee, but this plugin already requires it for `bun:sqlite`. So A's "also runs on Node" advantage is moot.

`execFile` vs `Bun.spawn`: on Bun, `node:child_process` is a Node-compatibility layer implemented on Bun's own process spawning. `Bun.spawn` is the native, primary API, with built-in `signal`, `timeout`, `killSignal` and an `exited` promise. Both run an executable directly with an argv array (no shell) on macOS, Linux and Windows. On Windows, neither can run `.cmd`/`.bat` shims without a shell, so resolve the real `herdr` executable (`options.herdrBin` / `HERDR_BIN_PATH` / `Bun.which`) and report clearly if only a shim is found.

Not chosen:
- A, `node:child_process.execFile`: same contract, but it goes through Bun's Node-compatibility layer, and its only advantage (Node portability) is moot because of `bun:sqlite`.
- C, `effect/process`: unstable API, and it needs a bundled, non-redirected platform package.
- D, raw socket: breaks the CLI constraint, and the plugin would own framing, IDs and reconnects. Its only gain is live events, which are out of scope.
- E, CLI + socket for events: two transports, for an out-of-scope feature.

#### Herdr binary

Decision: C, a protocol check. Resolve `options.herdrBin` → `HERDR_BIN_PATH` → `Bun.which("herdr")` once per plugin load. On first use, read `protocol` from `herdr api schema --json`: `22` ok, `< 22` `Tool.Error` naming the path and the fix, `> 22` one warning log and continue.

Which `herdr` executable the plugin runs, and whether it checks that this binary speaks the JSON the plugin was written against.

Facts (2026-11-08):
- There are two binaries: `~/.local/share/mise/installs/herdr/latest/herdr` (0.9.5, first on PATH, the running server's binary) and `~/.local/bin/herdr` (0.9.3).
- In the service, `Bun.which("herdr")` → the mise 0.9.5 binary.
- `HERDR_BIN_PATH` is set by Herdr in pane envs (and in Herdr plugin envs). The service has it only because a pane started it (see "Running Herdr"). A Desktop-started service has none.
- `herdr api schema --json` reports `{"protocol": 22, "schema_version": 1}` for **both** 0.9.5 and 0.9.3, and `~/.local/bin/herdr agent list` (0.9.3) works against the 0.9.5 server. So the release version does not map to compatibility; the protocol number is what the plugin's JSON parsing depends on.

Resolution order (all options): `options.herdrBin` → `HERDR_BIN_PATH` (when present, it's the binary Herdr itself injected) → `Bun.which("herdr")`. It is resolved once per plugin load and cached. If none is found, `HerdrError{code: "not_installed"}` lists what was tried. On Windows, a match that is a `.cmd`/`.bat` shim is reported as unusable (see "Running Herdr").

- Option A: no check. The first incompatibility shows up as a JSON parse error in some tool.
- Option B: check `herdr --version` ≥ 0.9.5. That would wrongly reject 0.9.3, which works (same protocol), and it says nothing about future releases that change JSON shapes.
- Option C: check the protocol. On first use, run `herdr api schema --json` and read `protocol`.
  - `22`: ok.
  - `< 22`: `Tool.Error` "herdr at <path> speaks protocol N; this plugin needs 22. Update Herdr or set `herdrBin`."
  - `> 22`: log a warning once and continue (newer servers usually stay backward compatible). If a response then fails to decode, the error names the protocol mismatch.
- Option D: C, plus a supported range in code (`SUPPORTED = [22]`, bumped after testing new Herdr releases), with a hard error outside it. Strictest, but every Herdr protocol bump blocks the plugin until a plugin release.

Not chosen:
- A, no check: the failure surfaces later as an unclear decode error.
- B, `--version` ≥ 0.9.5: it rejects 0.9.3, which works (same protocol), and doesn't detect future JSON changes.
- D, strict tested-protocol list: every Herdr protocol bump would block the plugin until a plugin release.

#### Relationship store and lookup by ID

Decision: a plugin-owned SQLite file through `bun:sqlite`. Each lookup is one indexed query, multi-row changes are atomic, and the schema enforces the constraints (unique name per parent, kind).

Facts (verified 2026-11-08):
- **Session metadata cannot be searched.** `GET /api/session` has `search`, which matches the **title only**. Of 8 sessions with an `opencode-summary` metadata key, `search=opencode-summary` returned 2, both matched by title. There is no metadata filter. `session_v2.metadata` is an unindexed text column, and `parent_id` is the only relationship index. A metadata-only link would need a full paged scan of all sessions across directories for every lookup.
- **Plugin storage is indexed.** It is the `kv` table (`key TEXT PRIMARY KEY`), with keys stored as `plugin:<hex plugin id>:<key>` (`Rq` in the opencode-cli binary).
  - `get` is a primary-key lookup.
  - `scan({prefix})` is a primary-key range: `key >= prefix AND key < successor(prefix) [AND key > after] ORDER BY key LIMIT n+1` (`KV.scan`). That is O(log n + k), not a table scan.
- **Built-in precedent:** opencode's goal plugin stores per-session state as `storage[<prefix><sessionID>]`. At startup it pages through it with `scan({prefix, after})`, and it removes the record on `session.deleted`.
- **A plugin can use its own SQLite.** A probe plugin was loaded into the service through `GET /api/plugin?location[directory]=…` on 2026-11-08.
  - The service runtime is Bun 1.4.4, and `bun:sqlite` loads from plugin code.
  - The probe created a WAL database, ran a transaction, and queried by parent. `EXPLAIN QUERY PLAN` gave `SEARCH agent USING INDEX agent_parent (parent_id=?)`.
  - opencode's own DB uses `bun:sqlite` with `journal_mode=WAL`, `busy_timeout=5000` and `foreign_keys=ON`.

Lookups needed:

| Lookup | Used by |
|---|---|
| parent → its agents | `herdr_agents`, link block (each request), depth/fan-out checks |
| child → parent | link block (each request), `herdr_report`, two-way `herdr_agents` |
| child → record + parent | `herdr_report`, `send`, `wait`, `close`, `open`, ownership checks |
| (parent, name) → child | tool inputs that name an agent |
| Herdr pane → child | not indexed: `herdr agent list` gives `agent_session.value` = childID, then a child lookup (pane IDs change on moves) |

Chosen design:
- Own SQLite file via `bun:sqlite`, at `<XDG_DATA_HOME or ~/.local/share>/opencode-herdr-agents/agents.db` (its own directory, so the DB and its `-wal`/`-shm` files go away with a single `rm -r`; see "Uninstall and data removal"), overridable with `options.dbPath`.

  ```sql
  CREATE TABLE agent (
    child_id   TEXT PRIMARY KEY,
    parent_id  TEXT NOT NULL,
    n          INTEGER NOT NULL,                       -- per-parent sequence (max+1)
    path       TEXT NOT NULL,                          -- "1", nested "1.2"; shared by title, name, label
    name       TEXT NOT NULL,
    title      TEXT,                                   -- `title` tool input
    origin     TEXT NOT NULL DEFAULT 'spawned' CHECK (origin IN ('spawned','linked')),
    kind       TEXT CHECK (kind IN ('tab','pane','workspace')),   -- NULL: linked, no plugin layout
    workspace_id TEXT, tab_id TEXT, pane_id TEXT,      -- layout the plugin created
    task       TEXT,
    created_at INTEGER NOT NULL,
    closed_at  INTEGER
  );
  CREATE INDEX agent_parent ON agent (parent_id, created_at);
  CREATE UNIQUE INDEX agent_parent_name ON agent (parent_id, name);
  CREATE UNIQUE INDEX agent_parent_n ON agent (parent_id, n);
  PRAGMA user_version = 1;   -- migrations keyed on user_version
  ```

  | Lookup | Query | Cost |
  |---|---|---|
  | parent → agents | `SELECT * FROM agent WHERE parent_id = ? ORDER BY created_at` | 1 index range, rows returned directly |
  | child → record | `SELECT * FROM agent WHERE child_id = ?` | 1 PK lookup |
  | (parent, name) → child | `… WHERE parent_id = ? AND name = ?` | 1 unique-index lookup |
  | nesting depth | recursive CTE on `parent_id` | 1 query |

  - Writes are a single row, or one transaction. There is no separate index to keep in sync.
  - The unique `(parent_id, name)` index enforces "names are unique per parent".
  - Connection: `journal_mode=WAL` and `busy_timeout=5000`, like opencode. One connection per DB path, cached at module level, so the plugin instances for each location share it. WAL handles a second process (e.g. `opencode run`).
  - Cleanup: on `session.deleted` for a child, run `DELETE FROM agent WHERE child_id = ?`. For a parent, see "Parent session deleted".
  - Tests: `bun test` against `new Database(":memory:")` with the same schema, so the real queries are tested.
  - Costs: the plugin owns a file and its migrations. It depends on Bun (`bun:sqlite`), which is fine on today's runtime but would need `node:sqlite` if opencode moved to Node. `opencode` reset tools don't know about the file.

Not chosen:
- Plugin storage, denormalized under the parent so that parent → agents is a single scan.

  ```text
  parent/<parentID>/<childID>  → full record   # parent → agents: 1 range scan, rows returned directly
  agent/<childID>              → parentID      # child → record: 2 PK gets
  name/<parentID>/<name>       → childID       # name → child: 1 get + 2 gets
  ```

  - This is host-managed (no file or migrations), and it is also PK-indexed (`KV.scan` range).
  - There are no multi-key transactions. Writes have to go in order, and reads have to prune stale pointers. Uniqueness and depth checks are application code. Value queries (e.g. "open agents only") filter in memory.
- Storage with primary record + secondary keys (`agent/<childID>` full record, `parent/<P>/<C>` → `{}`). Parent → agents is 1 scan + k gets.
- Tables in opencode's own `opencode.db`: internal schema, opencode's migrations could drop or conflict with the tables, and it is not a plugin API.
- Session metadata only: lookups need the full session scan described above.

The storage options were the fallback if a plugin-owned file was unwanted. The user accepted the file.

#### Parent session deleted

Decision: D. Delete the rows and tell the children. It is non-destructive, leaves no data behind, and the child gets an explanation instead of a misleading error or stale instructions.

With the plugin-side link (no `parentID`), deleting a parent in opencode deletes only the parent. Its children stay as root sessions, and their panes may still be open and working.

On `session.deleted(id)`:

```text
if row(child_id = id): synthetic note to row.parent_id; DELETE it   # a child was deleted (see "Link awareness")
children = SELECT child_id FROM agent WHERE parent_id = id        # a parent was deleted
for each child (best effort, errors logged):
  session.synthetic(child, "Your parent conversation <id> was deleted. herdr_report is no longer available.", resume: false)
DELETE FROM agent WHERE parent_id = id
```

- Children keep running. An idle child is not woken (`resume: false`), and it sees the note on its next step.
- `herdr_report` from such a child fails with "no parent: not spawned by herdr-agents or parent deleted".
- The tabs and panes the plugin created are no longer managed. The user closes them in Herdr.
- A child's own agents (`parent_id = child`) are not affected.
- If a synthetic note fails (e.g. the child was deleted too), it is skipped. The rows are deleted either way.

**Missed events:** sweep once at plugin start, in the background. Run `SELECT DISTINCT parent_id FROM agent`, call `session.get` for each, and apply the same handler to any parent that is gone. Do the same for `child_id` rows. This follows the goal plugin's startup scan. It is not verified whether a plugin instance receives `session.deleted` for sessions in other locations, which makes the sweep the safety net.

Comparison considered:

| | A: delete rows | B: keep, mark orphaned | C: cascade | D: delete + tell children |
|---|---|---|---|---|
| Rows left | none | grow until GC/purge | none | none |
| Child mid-task | keeps working, unaware | keeps working, unaware | **killed**: pane closed, session deleted | keeps working, told at its next step |
| Child calls `herdr_report` | error "not spawned by herdr-agents" (misleading) | clear error "parent was deleted" | n/a | tool unavailable for it (no parent row), and the note explains why |
| Child's link block | gone (no row) | stale "parent" | gone with session | gone (no row) |
| Plugin-created layout | becomes unmanaged; the user closes it in Herdr | still recorded, but no parent can call `herdr_close` | closed | becomes unmanaged; the user closes it in Herdr |
| Can anything use the kept data? | n/a | only a future "adopt" tool (not planned) | n/a | n/a |
| Destructive? | no | no | **yes**: user work in the child can be lost | no |
| Event handler work | 1 DELETE | 1 UPDATE | DELETE + Herdr closes + session removes (fails if Herdr down) | DELETE + 2 opencode calls per child |
| Complexity | lowest | + column, GC, orphan-aware queries | highest, partial-failure handling | low |
| Matches opencode's `parentID` semantics | partly (link gone, child kept) | no | yes | partly |

Not chosen:
- A, delete rows only: the child is not told why `herdr_report` stopped working.
- B, keep rows and mark them orphaned: keeps data that nothing can use, and needs a GC policy.
- C, cascade (close layout, delete child sessions): can destroy user work. Deleting a session in opencode is not a request to kill other conversations.

#### User slash commands

Decision: plugin commands (`ctx.command.transform`): `/herdr-spawn`, `/herdr-agents`, `/herdr-link`, `/herdr-unlink`, `/herdr-agents-prune`, plus the existing `/herdr-agents-purge`.

- They run on the server with no model turn. Results come back as a note added with `session.synthetic(…, {resume: false})`, so the model sees them on its next step and is not woken.
- Each command acts for the session it was typed in (its root, if that is a built-in subagent session).
- There is no `permission.assert`, because the user typed the command.
- The model cannot link sessions: there is no `herdr_link` tool.

| Command | Does |
|---|---|
| `/herdr-spawn [--tab\|--pane\|--workspace] [--down\|--right] [--focus] [--name x] [task…]` | Same flow as `herdr_spawn`, with the same defaults and fallback. Leading flags are parsed and the rest is the exact task; an empty task opens an idle agent. With no model to write `title`, the title and tab label use the task's first ~6 words (≤ 60 chars). It ignores `prefer`. |
| `/herdr-agents` | Note with the same data as the `herdr_agents` tool: parent, plus each agent with `#N`, name, opencode and Herdr status, and location or "no pane". |
| `/herdr-link <ref> [--as child\|parent] [--rename]` | Links two existing sessions. Default `child`: the other session becomes this session's agent. `parent`: this session becomes the other's agent. |
| `/herdr-unlink <ref>` | Deletes the link row only: no pane is closed and no session is deleted. Both sides get a note. |
| `/herdr-agents-prune [--closed]` | Runs the startup sweep now (see "Parent session deleted"). It removes rows whose child or parent session no longer exists, with the same notices. `--closed` also unlinks agents with `closed_at` set. It replies with counts. It never closes panes or deletes sessions. |

`<ref>` is one of:
- `ses_…`
- a Herdr pane ID (`w2:p3`, mapped to that pane's `agent_session.value`)
- `#N` or a name among this session's agents (unlink only)

`/herdr-link` rules:
- The future child must be a top-level session (no `parentID`), must not already have a parent (`child_id` is the PK; unlink first), and must not be the other session.
- No cycles: the future parent must not be a descendant of the future child (recursive CTE). `maxDepth` applies.
- **Row:** next `n` / `path`, `name = herdrName(…)` (stored in the DB only), `origin = 'linked'`, `kind = NULL`, no layout IDs.
- **Herdr name:** if the child is open in a Herdr pane with no agent name, `link` names it `<slug>-N` with `herdr agent rename` (best effort; a clash picks a suffixed free name). A pane that already has a name is left alone. Otherwise the name stays DB-only.
- **Ownership of layout:** the plugin created no layout for a linked agent, so `herdr_close` refuses to close its pane ("linked agent: close its pane in Herdr or /herdr-unlink"). `delete: true` is refused too.
  - `herdr_open` works when the agent has no pane. The tab it creates is plugin-owned, so it sets `kind` and the layout IDs, and `herdr_close` can close that tab later.
- **`--rename`:** off by default. When set, it applies the title `<owner title> (agent #N): <current title>` and labels the pane `#N <title>` with `pane rename`.
- **Notices:** both sessions get a note. The child's note is "You are now Herdr agent #N of ses_P. Report results with herdr_report." Link blocks update on the next request.

Facts (V2 docs: Effect plugins → Commands, `/docs/commands`):
- `command.transform` is add-only, with `{name, description?, execute(input: {sessionID, prompt, delivery}) → Effect<void>}`.
- Plugin and file/JSON commands share one registry.
- File/JSON template commands only expand into a user prompt, so the model would have to call the tool.
- To check in phase 3: plugin commands show in the TUI `/` autocomplete, and `prompt.text` carries the raw argument string.

Not chosen:
- Template commands (`.md` / `commands` config): they need a model turn, and the model may reword the task or pick `subagent`.
- `/herdr-open`: redundant. The link survives a closed pane, and locating is by session, so opening `opencode` in any tab and picking the `(agent #N)` session reconnects it. A command would only restore the Herdr name and label. The `herdr_open` tool stays for the model.
- `/herdr-send`, `/herdr-close`: the user types into the child's pane or closes it in Herdr directly.
- `peer` links: no owner, so `send` / `report` would need new rules and a separate table.
- A model-facing `herdr_link` tool: linking is a deliberate user action.

#### Uninstall and data removal

Decision: a `/herdr-agents-purge` command plus a documented manual fallback. Uninstalling stays a deliberate user action: one command, with `rm -r` documented if the plugin is already gone.

- **Purge command:** registered through `ctx.command.transform`. The user runs it before `opencode plugin remove opencode-herdr-agents`.
  1. Count the records, close the cached connection, and `rm -r` the DB directory (`<XDG_DATA_HOME or ~/.local/share>/opencode-herdr-agents/`, or the directory of `options.dbPath`). This removes the DB and its `-wal`/`-shm` files.
  2. Set an in-memory `purged` flag. While it is set, every `herdr_*` tool fails with "herdr-agents data was purged; reload or reinstall the plugin", so a stray call cannot recreate an empty DB. The flag clears on plugin reload.
  3. Reply with the number of records dropped and the next step (`opencode plugin remove …`).
  - It leaves plugin-created Herdr tabs, panes and workspaces, and the child sessions, untouched.
- **README "Uninstall" section:** run `/herdr-agents-purge`, then `opencode plugin remove opencode-herdr-agents`. Fallback if the plugin is already removed: `rm -r ~/.local/share/opencode-herdr-agents`.

```ts
yield* ctx.command.transform((editor) =>
  editor.add({
    name: "herdr-agents-purge",
    description: "Delete herdr-agents relationship data before uninstalling",
    execute: (input) => Effect.gen(function* () {
      const dropped = registry.count()
      registry.close(); yield* removeDir(dbDir); state.purged = true
      yield* ctx.session.synthetic({ sessionID: input.sessionID,
        text: `Purged ${dropped} agent records. Now run: opencode plugin remove opencode-herdr-agents` })
    }),
  }))
```

Facts behind the decision (verified 2026-11-08, opencode 2.2.6):
- **There is no uninstall hook.** The plugin API has no install or uninstall lifecycle. The scope finalizer also runs on every reload, unload and service restart, so it cannot be used to delete data.
- **`opencode plugin remove <pkg>`** only removes the entry from the global configuration. After that the plugin never runs, so it cannot clean up after itself.
- **Plugin storage rows are not cleaned either.** The `plugin:<hex id>:` prefix is built only in the storage adapter (inferred from the binary). A plugin-owned file is easier to remove than rows in `opencode.db`.
- **`opencode uninstall`** keeps "session data, configuration, and state".
- npm v7+ no longer runs `preuninstall`/`uninstall` scripts.

Not chosen:
- Manual step only: needs the user to know the data path. It is kept as the documented fallback.
- Package `bin` (`bunx opencode-herdr-agents uninstall`): needs a published package. It can be added later.
- DB inside the package directory: `plugin remove` does not delete the package, and an update would wipe the data.

### Patterns to follow

These show the patterns found in the existing codebase that will be followed to implement the proposed end state architecture.

#### Effect plugin with tool transform

Default-export `Plugin.define({id, effect})`. Register tools in a synchronous `ctx.tool.transform` with Effect `Schema` I/O. The effective ID is `<namespace>_<name>`. Source: Effect plugin docs (`/v2/docs/build/plugins/effect`, Tools), `@opencode/plugin/dist/effect/tool.d.ts:7-19`.

```ts
yield* tool.transform((editor) => {
  editor.namespace({ name: "acme", description: "Customer account tools" })
  editor.add({
    name: "greeting",
    description: "Create a greeting",
    input: Schema.Struct({ name: Schema.String }),
    output: Schema.Struct({ greeting: Schema.String }),
    options: { namespace: "acme", codemode: true },
    execute: ({ name }, context) => Effect.succeed({ output: { greeting: `Hello ${name}!` } }),
  })
})
```

```ts
// src/index.ts
export default Plugin.define({
  id: "herdr-agents",
  effect: (ctx) => Effect.gen(function* () {
    const opts = decodeOptions(ctx.options)
    yield* ctx.tool.transform((editor) => {
      editor.namespace({ name: "herdr", description: "Spawn and coordinate opencode agents in Herdr" })
      editor.add({ name: "spawn", description: spawnDescription(opts), input: SpawnInput, output: SpawnOutput,
                   options: { namespace: "herdr" }, execute: (input, tc) => spawn(ctx, opts, input, tc) })
      // agents, send, wait, close, open, report
    })
  }),
})
```

#### SQLite via `bun:sqlite` with opencode's pragmas

opencode opens its own DB with `bun:sqlite` and these pragmas. Source: the opencode-cli 2.2.6 binary, and `~/.local/share/opencode/opencode.db` (`journal_mode` = `wal`).

```sql
PRAGMA journal_mode = WAL
PRAGMA synchronous = NORMAL
PRAGMA busy_timeout = 5000
PRAGMA foreign_keys = ON
```

```ts
// src/db.ts
import { Database } from "bun:sqlite"
const open = (path: string) => {
  const db = new Database(path, { create: true })
  db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;")
  migrate(db)                                   // switch on PRAGMA user_version
  return db
}
export const agentsOf = (db: Database, parentID: string) =>
  db.query<AgentRow, [string]>("SELECT * FROM agent WHERE parent_id = ? ORDER BY created_at").all(parentID)
// executors wrap calls: Effect.try({ try: () => agentsOf(db, id), catch: (e) => new Tool.Error({ message: String(e) }) })
```

#### Per-session plugin state cleanup on `session.deleted`

The built-in goal plugin removes its per-session state when `session.deleted` fires. Source: opencode-cli 2.2.6 binary, `GoalPlugin`.

```js
yield* e.event.subscribe({ types: [..., "session.deleted"] }).pipe(Bi((T) => {
  if (T.type === "session.deleted") return p0(M, G).pipe(K(e.storage.remove(Nu + G)))
  ...
}))
let T; do { let G = yield* e.storage.scan({ prefix: Nu, after: T, limit: 100 }); /* ... */ T = G.next } while (T !== void 0)
```

```ts
yield* ctx.event.subscribe({ types: ["session.deleted"] }).pipe(
  Stream.runForEach((e) => forget(e.data.sessionID)),   // DELETE FROM agent WHERE child_id = ? OR parent_id = ?
  Effect.forkScoped,
)
```

#### Per-request context from the `context` hook

`session.hook("context", e)` edits the assembled request just before it is sent to the model, for the agent loop only. Source: Effect plugin docs (Hooks → Sessions).

```ts
yield* session.hook("context", (event) =>
  Effect.sync(() => {
    event.system.push({ type: "text", text: "Keep the review focused on correctness." })
    delete event.tools.write
  }),
)
```

```ts
yield* ctx.session.hook("context", (e) => Effect.sync(() => {
  const links = db.linksOf(e.sessionID)
  if (links) e.system.push({ type: "text", text: linkBlock(links) })
  applyPreference(e.tools, preferenceFor(opts, e.agent))
}))
```

#### Herdr CLI JSON envelope

Success is `{id, result: {type, …}}` on stdout. Failure is `{id, error: {code, message}}` on stderr with exit 1. Source: research §2.

```text
herdr tab create --workspace wB --cwd /repo --label "#1 Fix migrations" --no-focus
→ {"id":…,"result":{"type":"tab_created","tab":{…},"root_pane":{"pane_id":"wB:p7",…}}}
herdr pane get "" → stderr {"error":{"code":"pane_not_found","message":…}}, exit 1
```

```ts
export function parseEnvelope(stdout: string, stderr: string, exit: number):
  { ok: true; result: { type: string } & Record<string, unknown> } | { ok: false; code: string; message: string }
```

#### Herdr binary resolution

`HERDR_BIN_PATH` override, with `herdr` from PATH as the fallback. Source: `tools/herdr-plugins/startup/start.sh:4`.

```bash
herdr_bin="${HERDR_BIN_PATH:-herdr}"
```

```ts
const herdrBin = opts.herdrBin ?? process.env.HERDR_BIN_PATH ?? "herdr"
```

#### Pure lib + `bun test`

All decision logic sits in `lib.ts` with no `@opencode/*` imports and is tested with inline fixtures and no mocks. Source: `opencode-summary/src/lib.ts`, `test/lib.test.ts`.

```ts
export function turnsSince(userMessageIDs: readonly string[], lastMessageID: string, limit = TURN_LIMIT): Turns
```

```ts
export function pickCallerPane(agents: AgentInfo[], rootSessionID: string): AgentInfo | undefined
```

### Additional Spec Docs

| Path | Description |
|---|---|
| _none_ | |
