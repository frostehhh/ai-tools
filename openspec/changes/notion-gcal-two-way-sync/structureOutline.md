---
date: 2026-11-24T12:00:00+08:00
git_commit: dd937e9d251a0f8428c9f7f47e4b585d4d417d55
branch: feature/notion-gcal-integration
repository: ai-tools
---

# Notion ↔ Google Calendar Two-Way Sync

Rework the Pipedream app into a config-driven, two-way sync between the Notion "Todos" database and a dedicated "Notion Tasks" calendar, built for daily use. Work is split into five slices. Each slice runs end to end against the real APIs, and `node:test` unit tests cover its pure logic.

All paths are under `tools/pipedream/notion-to-google-calendar/`.

## Desired End State

#### Sync behavior
- Active tasks (Pending, In progress, On-hold) due today or later appear in "Notion Tasks": all-day for date-only `Due`, timed for `Due` with a time, ranges respected.
- Runs happen at startup, every 30 minutes, and on demand. They never overlap, and a stale lock (15 min) cannot block later runs.
- Title, date, and time edits flow both ways. Calendar changes are read incrementally with `syncToken`. Notion wins conflicts. Status exits remove entries. A deleted entry sets `Archived/Dropped`.

#### Configuration and operations
- `sync.config.json` is validated with `zod`, with env overrides.
- Reminder presets for all-day and timed entries, with per-tag override, plus `POST /api/reapply-reminders`.
- Dry-run `POST /api/cleanup-legacy` for old `primary` entries.
- Atomic state writes, request timeouts and retries, graceful shutdown, run summaries, no "demo" wording, configurable `pipedream.userId`.

## Implementation Overview

- [ ] Phase 1: Config, proxy client, run lock and scheduler, proxy spike
- [ ] Phase 2: Notion → Calendar create (filtered query, all-day and timed mapping, reminders, dedicated calendar, atomic state)
- [ ] Phase 3: Notion → Calendar update and delete, incremental calendar listing
- [ ] Phase 4: Calendar → Notion pull, conflicts, delete handling
- [ ] Phase 5: Reapply reminders, legacy cleanup, UI and docs

---

## Phase 1: Config, proxy client, run lock and scheduler, proxy spike

The thinnest slice through config, transport, scheduling, and UI. The interval and database come from a `zod`-validated `sync.config.json`. All provider calls go through one proxy client with timeouts and retries. A run happens at startup and runs never overlap. Shutdown is graceful. The status route and badge show the configured interval and last-run times. A spike script proves `PATCH` and `DELETE` work through the proxy before later phases depend on them.

### File Changes

- **`package.json`**: add `zod`; add `test` script `node --test`.
- **`config.js`** (new): defaults, file load, env overrides, `zod` schema (strict), readable errors.
- **`sync.config.json`** (new): committed config with the Todos database ID, `Asia/Manila`, 30 minutes.
- **`reminders.js`** (new): presets, `toMinutes`, `resolveReminders(task, cfg, kind)`, preset-name checks used by the config schema.
- **`proxy.js`** (new): `createProxy(pd, userId, http)` with account cache, timeout, retry policy, `err.status`.
- **`lock.js`** (new): `createLock({ staleMs })` with `acquire`, `holds`, `release`.
- **`server.js`**: config and `userId` from `config.js`; old sync keeps working through `proxy.request`; `runSync` with lock and `guard`; startup run; 409 when busy; graceful shutdown; status route adds interval, `running`, last-run times.
- **`public/index.html`**: badge shows the configured interval.
- **`scripts/proxy-spike.js`** (new): create, patch, delete a throwaway event; patch a throwaway Notion page; print the error shape for a 404.
- **`test/config.test.js`**, **`test/reminders.test.js`**, **`test/proxy.test.js`**, **`test/lock.test.js`** (new).

```js
export function loadConfig({ env, file } = {}): Config { ... }
export function createProxy(pd, userId, http, { sleep } = {}): { request(slug, url, { method, body, idempotent }), reset() } { ... }
export function createLock({ staleMs, now }): { acquire(): string | null, holds(runId): boolean, release(runId): void, current() } { ... }
export function resolveReminders(task, remindersCfg, kind): { useDefault: false, overrides } { ... }
```

### Validation

#### Automated Verification

- [ ] `npm install && npm test`
- [ ] A bad interval in env makes `loadConfig()` exit non-zero with a readable message

#### Manual Verification

- [ ] `node --env-file=.env scripts/proxy-spike.js <throwawayPageId>` prints create, patch, delete, 404 error shape, and Notion patch. If `PATCH` or `DELETE` fail, stop and revisit `design.md`.
- [ ] `npm run dev` logs a startup run; `GET /api/sync-status` shows `pollIntervalMinutes: 30` and last-run times; Ctrl-C logs a clean shutdown

---

## Phase 2: Notion → Calendar create (filtered query, all-day and timed mapping, reminders, dedicated calendar, atomic state)

The first real value. A filtered, paginated Notion query feeds entries into an auto-created "Notion Tasks" calendar. Date-only tasks become all-day entries, and tasks with a time become timed entries, each with reminders of the matching kind. A new atomic state file stores event IDs.

### File Changes

- **`dates.js`** (new): `todayInZone`, `addDays`, `wallInZone`, `zonedWallToInstant`, `toInstant`.
- **`mapping.js`** (new): `taskFields(task, cfg)` normalized fields; `toEventTimes(fields)`; `sameFields(a, b)`.
- **`notion.js`** (new): `buildFilter`, `toTask` (title, date, time zone, status, tags, duration), `createNotion(proxy, cfg)` with paginated `queryTasks` and `getTask`.
- **`calendar.js`** (new): `ensureCalendar(name, tz)`, `createEvent(calendarId, task, fields, reminders)` with `extendedProperties.private.notionPageId`.
- **`state.js`** (new): `loadState`, `saveState` (temp file + rename) for `sync-state.json`.
- **`sync.js`** (new): `createSync(...)` create-only run, calling `guard()` before each write, returning a summary.
- **`server.js`**: remove the old Notion/Calendar helpers and `synced-tasks.json` code; wire `createSync`; last-run times move into state; `/api/notion-to-google-calendar` creates on the managed calendar.
- **`.gitignore`**: `sync-state.json`, `sync-state.json.tmp`, `synced-tasks.json`.
- **`test/dates.test.js`**, **`test/mapping.test.js`**, **`test/notion.test.js`**, **`test/state.test.js`** (new).

```js
export function taskFields(task, cfg): { title, isDatetime, start, end, derivedEnd, timeZone } { ... }
export function toEventTimes(fields): { start: { date } | { dateTime, timeZone }, end: ... } { ... }
export function zonedWallToInstant(wall, tz): number { ... }
```

### Validation

#### Automated Verification

- [ ] `npm test` (includes round-trip tests for Manila and a DST zone)

#### Manual Verification

- [ ] `POST /api/sync` creates "Notion Tasks" if missing, one all-day entry per date-only task and one timed entry per task with a time
- [ ] If the Notion query returns 400 on the status filter, set `notion.statusPropertyType` to `select`
- [ ] Entry notifications match `standard` (all-day: day before 18:00 and 09:00; timed: 60 and 10 min before)
- [ ] A second sync and a restart both report `created: 0`

---

## Phase 3: Notion → Calendar update and delete, incremental calendar listing

Existing entries follow Notion. Calendar events are read with `syncToken`: a full list on the first run or after HTTP 410, and only changes afterwards. A pure `planActions` decides every write. Untracked events that carry a known `notionPageId` are adopted on a full list, so a lost state file never duplicates entries.

### File Changes

- **`calendar.js`**: `listChanges(calendarId, syncToken)` returning `{ events, nextSyncToken, full }`; `patchEvent` (clears the unused `date`/`dateTime` field); `deleteEvent` (404/410 count as done).
- **`reconcile.js`** (new): `planActions({ tasks, removed, changes, full, state, twoWay })` for `create | adopt | patchEvent | deleteEvent | forget`. A tracked event missing from a delta means unchanged.
- **`sync.js`**: build `removed` and the out-of-window active tasks with `getTask`; plan and execute; save after each action; save `syncToken` after the run.
- **`test/reconcile.test.js`** (new): new task, no-op, title, date, and time changed, status left list, past-dated task kept, adoption on full list, missing-from-delta is unchanged.

```js
export function planActions({ tasks, removed, changes, full, state, twoWay }): Action[] { ... }
async listChanges(calendarId, syncToken): Promise<{ events, nextSyncToken, full }> { ... }
```

### Validation

#### Automated Verification

- [ ] `npm test`

#### Manual Verification

- [ ] Rename a task and change its `Due` (date and time) in Notion; after sync the entry matches
- [ ] Set a task to Completed; the entry disappears
- [ ] Delete `sync-state.json` and sync: no duplicates (adoption)

---

## Phase 4: Calendar → Notion pull, conflicts, delete handling

Close the loop. Calendar edits to title, date, and time update Notion. Conflicts resolve to Notion and are logged. A deleted entry marks the task dropped. There are no echo loops.

### File Changes

- **`mapping.js`**: `eventFields(event)`; `pullToNotion(eventFields, baseline, cfg)` returning the Notion date value and the new baseline (keeps a derived end as "no end").
- **`reconcile.js`**: `patchPage`, `markDropped`, `forget`; conflict flag; honours `twoWay.enabled` and `onEventDeleted`.
- **`notion.js`**: `updatePage(pageId, { title, date })`, `markDropped(pageId)`.
- **`sync.js`**: execute pull actions; do not advance `syncToken` if a pull failed; report `pulled` and `conflicts`.
- **`test/reconcile.test.js`**, **`test/mapping.test.js`**: calendar-only edit, both edited, cancelled event, ignore mode, two-run no-echo for all-day and timed, derived end kept, all-day ↔ timed switch.

```js
export function eventFields(event): { title, isDatetime, start, end, timeZone } { ... }
export function pullToNotion(evFields, baseline, cfg): { date: { start, end, time_zone }, baseline } { ... }
```

### Validation

#### Automated Verification

- [ ] `npm test`

#### Manual Verification

- [ ] Move an entry and change its time in Google Calendar; Notion `Due` matches after sync
- [ ] Delete an entry; the task becomes `Archived/Dropped` and is not recreated
- [ ] Two syncs in a row after any edit: the second makes no writes

---

## Phase 5: Reapply reminders, legacy cleanup, UI and docs

Operational tools, the run summary, and documentation for daily use.

### File Changes

- **`calendar.js`**: `setReminders(calendarId, eventId, reminders)`.
- **`legacy.js`** (new): `isLegacy`, `findLegacy(proxy)` for `primary` events with `Synced from Notion task:` and no `notionPageId`.
- **`server.js`**: `POST /api/reapply-reminders`; `POST /api/cleanup-legacy` (dry run; `confirm: true` with previewed `ids`).
- **`public/index.html`**: last-run summary and errors; legacy preview and delete buttons; title without "demo".
- **`test/legacy.test.js`** (new).
- **`.env.example`**, **`README.md`**, **`AGENTS.md`**: config file and keys, date mapping, reminders, two-way rules, new routes, cleanup flow, hardening behavior, `npm test`; drop "demo" wording and the 60 s / 09:00 UTC / `synced-tasks.json` notes.

### Validation

#### Automated Verification

- [ ] `npm test`
- [ ] `curl -s -X POST localhost:3000/api/cleanup-legacy -H 'Content-Type: application/json' -d '{}'` returns `dryRun: true`

#### Manual Verification

- [ ] Dry run lists exactly the old entries; confirmed delete removes only those
- [ ] Change the `standard` preset, reapply, and see new notifications on an existing entry

---

## Open Questions

- None.
