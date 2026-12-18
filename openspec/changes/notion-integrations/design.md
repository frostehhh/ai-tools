---
date: 2026-12-19T02:23:29+08:00
git_commit: cd9b8d703d6dd6a05590a93cb8b7bbeb9edfa753
branch: main
repository: ai-tools
---

### Summary of change request

Rename `tools/pipedream/notion-to-google-calendar` to `tools/pipedream/notion-integrations`: one server hosting integration modules, shared code split out. Module 1 `notion-to-gcal` = today's sync, unchanged. Module 2 `notion-to-fleeting-notes` = automated replacement for the manual `notion` skill workflow (`references/fleeting-notes-sync.md`): two-way **property** sync between the Notion Fleeting Notes database and the Odyssey vault's `Fleeting Notes/Notes/`, linked by `source_url` + `Source: Notion`, creates on both sides, bodies copied once on create, runs every 6 h. Herdr start/stop/restart tasks updated.

### Current State

#### Tool
- One Express server syncing Notion Todos ↔ "Notion Tasks" Google Calendar every 30 min. Everything (Pipedream client, proxy, lock, scheduler, Notion client, calendar client, state) lives flat in one folder and is wired for exactly one integration.
- Started on Herdr boot (`notion-gcal` mise task, port 3100, detached). No stop/restart; code or config changes need a manual `kill`.
- UI: one page, cards for connect, sync status, legacy cleanup, accounts, manual event.

#### Fleeting notes
- Synced by hand: an agent follows the `notion` skill's `fleeting-notes-sync.md` (count → diff → plan → ask → write). Only creates links/new notes; never re-syncs properties of linked notes.
- Vault: 65 notes, 56 linked (`source_url` + `Source: Notion`), 9 unlinked. Status edits in TaskNotes or Notion never propagate.

### Desired End State

#### Tool
- `tools/pipedream/notion-integrations/` runs one server with two modules, each with its own config section, schedule, lock, state DB, routes, UI panel and tests. Shared code lives in `shared/`.
- `mise //notion:dev`, `mise //notion:test`; Herdr starts it on boot; `mise run notion:stop` / `notion:restart` from `tools/herdr-plugins`.
- Calendar sync behaves exactly as before; existing state reused (no re-adoption).

#### Fleeting notes
- New Notion row → new note in `Fleeting Notes/Notes/` on next run (≤ 6 h or on demand), frontmatter mapped, body copied once if non-blank.
- New vault note tagged `fleeting-note` → new Notion row; link written back.
- Title, status, tags edited on either side reach the other side next run. Bodies never touched after create.
- Both sides changed the same property → Obsidian value kept, `[conflict]` logged.
- `POST /api/fleeting-notes/sync?dryRun=1` shows what a run would do. The skill doc points at the tool.

### What we're not doing

- Syncing bodies after creation; propagating deletes; file watching.
- Herdr actions for stop/restart; making `LANGFUSE_DIR` optional.
- Changing calendar sync behavior or its public semantics (routes move under a prefix only).
- Upgrading the Notion API version or Pipedream SDK.
- Editing old OpenSpec changes that mention the old path.

### Proposed End State Architecture

Before:

```mermaid
flowchart LR
    H[Herdr startup] -->|mise notion-gcal| S[server.js]
    S --> P[proxy.js] --> PD[(Pipedream Connect)]
    S --> SY[sync.js] --> N[notion.js] & C[calendar.js] & R[reconcile.js]
    S --> ST[state.js] --> DB[(sync-state.db)]
    PD --> NT[(Notion Todos)] & GC[(Google Calendar)]
```

After:

```mermaid
flowchart LR
    H[Herdr startup] -->|mise notion| S[server.js]
    S --> RU[shared/runner.js: per-module lock + timer]
    RU --> G[modules/notion-to-gcal]
    RU --> F[modules/notion-to-fleeting-notes]
    G & F --> SH[shared: proxy, notion, dates, sqlite, lock]
    SH --> PD[(Pipedream Connect)]
    G --> GDB[(data/notion-to-gcal.db)]
    F --> FDB[(data/notion-to-fleeting-notes.db)]
    F <--> V[(Odyssey vault)]
    PD --> NT[(Notion Todos)] & GC[(Google Calendar)] & NF[(Notion Fleeting Notes)]
```

Layout:

```text
tools/pipedream/notion-integrations/
├── server.js                  # load config, build ctx, mount shared + module routes, start runners, shutdown
├── config.js                  # shared schema + modules.<name> via each module's schema; env overrides
├── integrations.config.json   # replaces sync.config.json
├── data/                      # gitignored: <module>.db
├── public/index.html          # shared cards + one panel per module
├── shared/
│   ├── pipedream.js   # createBackendClient + /api/token, /api/accounts
│   ├── proxy.js lock.js dates.js          # moved unchanged
│   ├── runner.js      # runSync/tick/guard/scheduler from server.js, one per module
│   ├── sqlite.js      # open WAL db + corrupt-file error
│   └── notion.js      # BASE, queryDatabase (paginated), getPage, createPage, updatePage, getDatabase, getMarkdown
├── modules/
│   ├── notion-to-gcal/
│   │   ├── index.js   # module contract; routes /api/gcal/*
│   │   ├── config.js  # schema + defaults (today's notion/calendar/reminders/twoWay)
│   │   ├── tasks.js   # buildFilter/toTask/queryTasks/markDropped (from notion.js)
│   │   ├── calendar.js mapping.js reconcile.js reminders.js legacy.js state.js sync.js
│   │   └── test/
│   └── notion-to-fleeting-notes/
│       ├── index.js   # routes /api/fleeting-notes/*
│       ├── config.js  # schema + defaults
│       ├── notes.js   # Notion row ↔ note model (title, status, tags, created, id)
│       ├── vault.js   # scan folder, parse/write frontmatter (yaml Document), rename, create, vault tag index
│       ├── mapping.js # status + tag mapping both ways, filename sanitize, id normalize
│       ├── reconcile.js # pure planActions
│       ├── state.js sync.js
│       └── test/
└── scripts/proxy-spike.js
```

Module contract:

```js
export default {
  name: 'notion-to-fleeting-notes',
  route: 'fleeting-notes',
  schema, defaults,
  create({ cfg, shared, proxy, notion, dataDir, log }) {
    return { sync({ guard, dryRun }), routes(router, { run }), status(), close() };
  },
};
```

Fleeting notes run:

```text
sync({ guard, dryRun })
  statuses  = read tasknotes customStatuses
  rows      = notion.queryDatabase(databaseId)            # all rows, ~65
  files     = vault.scan(folder) where tags ∋ matchTag    # parsed frontmatter, no body
  vaultTags = vault.tagIndex()                             # all tags in vault, for Notion→Obsidian tag reuse
  actions   = planActions({ rows, files, state, mapping })
  if dryRun return actions
  for a in actions (creates capped at maxCreatesPerRun)
    guard(); apply(a); save(state)

planActions
  pair by state.pageId ↔ relPath, else file.source_url id == row id (adopt)
  adopt:   baseline.notion = row values, baseline.obsidian = file values   # no writes
  paired:  for prop in [title, status, tags]
             n = row[prop] != baseline.notion[prop]
             o = file[prop] != baseline.obsidian[prop]
             o        → pushToNotion(prop)  (+ [conflict] if n)
             n only   → pullToFile(prop)
  tags:    delta per side (added/removed vs that side's baseline), applied to the other side
  row unpaired  → createFile (frontmatter + body once)
  file unpaired (no source_url) → createRow, then write source_url + Source
  paired but row gone / file gone → forget
```

### Design Questions

None.

### Resolved Design Questions

#### Hierarchical vault tags with no Notion option

B: root-segment fallback. Obsidian → Notion tries alias, full tag, leaf, then root segment (`philosophy/ethics` → `Philosophy` if that option exists), else pass through. Keeps Notion's option list clean while carrying the topic.

Rejected: A (pass through as-is; creates options like `philosophy/ethics`), C (skip unmatched; loses tags).

#### Adopting the 56 already-linked notes

A: adopt silently - baseline each side to its current values, no writes; only later edits sync. Safest; existing divergence untouched.

Rejected: B (treat as conflict, Obsidian wins → mass Notion overwrite + many new tag options), C (Notion wins → rewrite 56 files).

#### Per-side baselines

A: store `baseline.notion` and `baseline.obsidian` separately, each in its own vocabulary. Status/tag mappings are lossy, so comparing each side to its own last value avoids false changes (e.g. Archived/Dropped never flips to Done).

Rejected: B (one normalized baseline, gcal pattern) - lossy mapping causes spurious diffs.

#### Status mapping

A: default tables with config overrides (`statusMap.toObsidian`, `statusMap.toNotion`); reverse matched by full TaskNotes value, then prefix.

| TaskNotes value | → Notion |
|---|---|
| `0-open/none`, `0-open/backlog`, `0-open/pending` | Not started |
| `1-onHold/blocked`, `1-onHold/on-hold` | On-hold |
| `2-inProgress/in-progress` | In progress |
| `3-completed/done` | Done |
| missing | not pushed |

Forward: Not started → `0-open/backlog`, In progress → `2-inProgress/in-progress`, On-hold → `1-onHold/on-hold`, Done / Archived/Dropped → `3-completed/done`. Mapped value not in TaskNotes `customStatuses` / Notion options → skip property + log.

Rejected: B (explicit full table only) - breaks silently when TaskNotes statuses are added.

#### Notion → Obsidian tag naming

A: `tagAliases` config checked first (both directions), then skill rule (kebab match on vault tag or leaf, else `notion/<kebab>`). Seed `{ "Software Engineer": "software-engineering" }`.

Rejected: B (skill rule only) - `Software Engineer` would become `notion/software-engineer` beside existing `software-engineering`.

#### Body copy on create

A: native `GET /v1/pages/{id}/markdown?markdown_version=v2`; on error → empty body + log. Verify through the Pipedream proxy in `scripts/proxy-spike.js` first.

Rejected: B (`notion-to-md` + proxy adapter; extra deps, kept as fallback if the proxy rejects A), C (own converter; most code).

#### Old route paths

A: no aliases; routes move to `/api/gcal/*`, UI and README updated. Only the UI calls them.

Rejected: B (aliases) - dead weight.

#### Vault tag index scope

A: scan frontmatter `tags` of all vault `.md` files each run (~1600 files, every 6 h), excluding `.obsidian`, `.git`, `.trash`, `--Attachments--`. Matches skill rule.

Rejected: B (fleeting folder only) - misses existing vault tags, creates more `notion/*` tags.

#### Tool location and runtime

`tools/pipedream/notion-integrations`, one server process, one port (3100 via Herdr), per-module lock/interval/`enabled`/`runOnStart` - shares Pipedream client, UI, shutdown. Separate processes per module rejected (duplicate wiring, more ports).

#### Config shape

One `integrations.config.json`: shared keys (`timeZone`, `staleLockMinutes`, `pipedream`, `http`) + `modules.<name>`; each module exports its own zod schema/defaults. Existing env overrides map to `modules.notion-to-gcal`; `ODYSSEY_VAULT_PATH` overrides vault path. Per-module config files rejected (two files to keep in sync with shared keys).

#### State location

`data/<module>.db`; move `sync-state.db*` → `data/notion-to-gcal.db*` once with the server stopped. One shared DB with namespaced tables rejected (couples module schemas).

#### Link signal

`source_url` + `Source: Notion`, matched by normalized 32-hex page id (strip dashes, last 32 hex). Existing forms: `app.notion.com/<id>` ×47, `app.notion.com/p/<id>` ×9. New links written as the page `url` returned by Notion (`https://app.notion.com/p/<id>`). New `notionPageId` key rejected (duplicates the vault's convention, would re-link all 56).

#### Sync scope

Two-way properties only: title ↔ filename, `Status` ↔ `status`, `Tags` ↔ `tags`. Obsidian wins per property on conflict. Bodies copied once on create if non-blank, never again. Deletes forget the pair only. Mirror-all-properties and Notion-wins rejected by user.

#### Title ↔ filename

Both ways. Notion title change → `fs.rename` (no Obsidian link updates); file rename → Notion `Name`. Target exists → error, skip. Sanitize `/ \ : * ? " < > |`? **Keep `?`** — 28 existing filenames contain `?` and macOS allows it; only strip `/` and `:` plus control chars, and normalize to NFC when comparing.

#### Schedule and safety

`enabled: true`, `runOnStart: true`, `pollIntervalMinutes: 360`, `maxCreatesPerRun: 25`, `?dryRun=1` preview. Dry-run-until-approved and `enabled: false` gates rejected by user.

#### Herdr tasks

`notion`, `notion:stop` (SIGTERM, wait ≤ 15 s, then KILL), `notion:restart`. No Herdr actions; `LANGFUSE_DIR` unchanged.

#### Skill doc

`fleeting-notes-sync.md` rewritten to drive the tool (dry run → show → sync); mapping rules stay as spec.

### Patterns to follow

#### Factory modules with injected deps

Every module is a `createX(deps)` returning an object of async methods; no classes, no globals - `notion.js`, `calendar.js`, `proxy.js`.

```js
// notion.js:35
export function createNotion(proxy, cfg) {
  const call = (url, opts) => proxy.request('notion', url, opts);
  return { async queryTasks(today) { ... }, async getTask(pageId) { ... }, ... };
}
```

```js
// shared/notion.js
export function createNotion(proxy) {
  const call = (url, opts) => proxy.request('notion', url, opts);
  return { queryDatabase(id, body), getPage(id), createPage(body), updatePage(id, properties), getDatabase(id), getMarkdown(id) };
}
```

#### Pure planner + executor loop with guard and save-per-action

`reconcile.js:6-41` returns plain action objects; `sync.js:12-95` applies each after `guard()`, saves after each, collects errors without aborting.

```js
// sync.js:82-91
for (const a of planActions({ tasks, removed, changes: events, full, state, twoWay: cfg.twoWay })) {
  guard();
  try { await apply(a); save(state); }
  catch (err) { summary.errors.push({ pageId: a.task?.pageId ?? a.pageId, action: a.type, error: err.message }); }
}
```

Fleeting notes reuses this with `{ type: 'adopt' | 'pullProps' | 'pushProps' | 'rename' | 'createFile' | 'createRow' | 'forget' }`.

#### Run lock + guard + scheduler

`server.js:41-71`: `lock.acquire()` → `runId`; `guard` throws `ABORTED` when stopping or superseded; `finally` saves last-run times and releases. Moves to `shared/runner.js` as `createRunner({ name, lock, sync, state, save, intervalMinutes, runOnStart, log })` → `{ run(trigger, opts), start(), stop(), current, running }`.

#### Zod config with defaults merge and readable errors

`config.js:43-97`: `.strict()` objects, `merge(DEFAULTS, file)`, env overrides, `safeParse` → `Invalid config:\n- path: msg`. Module schemas plug into `modules: z.object({ 'notion-to-gcal': gcal.schema, 'notion-to-fleeting-notes': fleeting.schema }).strict()`.

#### SQLite store with transactional save

`state.js:7-64`: WAL, `CREATE TABLE IF NOT EXISTS`, prepared statements, `db.transaction(...).immediate`, readable corrupt-db error. `shared/sqlite.js` owns open + error; each module `state.js` owns its tables. Fleeting: `meta(key,value)`, `pairs(page_id PK, rel_path, baseline_notion JSON, baseline_obsidian JSON)`.

#### Tests: node:test, hand-made fakes, temp dirs

`test/proxy.test.js:8-17` fake `pd`; `test/state.test.js:8-11` `fs.mkdtempSync`; `test/reconcile.test.js:5-11` pure builders; imports `../x.js`. Moving tests to `modules/<m>/test/` and `shared/test/` keeps `../x.js` imports; `node --test` from tool root discovers `**/test/**/*.test.js`. Fleeting tests: planner (pure), frontmatter round-trip on fixture strings (temp dir), mapping, id normalize, sanitize.

```js
// test/state.test.js:8-11
const tmp = () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'state-'));
  return path.join(dir, 'sync-state.db');
};
```

#### Frontmatter round-trip with `yaml` Document API

Vault uses block lists indented 2 spaces, offset-free `dateCreated` strings, LF, sometimes no final newline, `tags: ` with trailing space (QuickAdd template), one Dataview `related::` key. Use `yaml` v2 `parseDocument` (core schema keeps timestamps as strings), change values in place (`doc.setIn`, replace `tags` seq items via `doc.createNode`), `toString({ lineWidth: 0 })` (default `indentSeq: true` matches vault). Only rewrite frontmatter when a mapped value changed; body bytes copied verbatim. Atomic write: temp file in same dir + `rename`.

#### Notion proxy calls

`proxy.js:28-46`: `request(slug, url, { method, body, idempotent })`; `Notion-Version: 2022-06-28`; retries on 429/5xx/timeout for idempotent, 429 only for creating POST. Database `2ad50704f72a8016a2a4e8992409a6ee` is single-source, so 2022-06-28 query/create work (multi-source would 400 `multiple_data_sources_for_database`). Status names must exist in the schema (unknown → 400); unknown multi_select names auto-create options; option names cannot contain commas.

#### Detached mise task

`tools/herdr-plugins/mise.toml:11-22`: port check with `lsof`, `mise run install`, `nohup perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' mise x -- node server.js`, log to `$TMPDIR`. Stop uses `lsof -ti tcp:3100` → `kill -TERM`, poll until gone, then `kill -KILL`.
