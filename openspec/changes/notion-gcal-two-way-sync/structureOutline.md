---
date: 2026-11-11T19:20:00+08:00
git_commit: 5ce89dd6af2cbf5b7ec6db08b7ea5430ddf873e7
branch: feature/notion-gcal-integration
repository: ai-tools
---

# Notion ↔ Google Calendar Two-Way Sync

Rework the Pipedream demo into a config-driven, two-way sync between the Notion "Todos" database and a dedicated "Notion Tasks" calendar. Work is split into five slices. Each slice runs end-to-end against the real APIs and is covered by `node:test` unit tests for its pure logic.

All paths are under `tools/pipedream/notion-to-google-calendar/`.

## Desired End State

#### Sync behavior
- Active tasks (Pending, In progress, On-hold) due today or later appear as all-day entries in "Notion Tasks".
- Syncs run at startup, every 30 minutes, and on demand, never overlapping.
- Title/date edits flow both ways; status exits remove entries; a deleted entry sets `Archived/Dropped`.

#### Configuration and housekeeping
- `sync.config.json` controls interval, mapping, statuses, calendar, reminders, and two-way options, with env overrides and startup validation.
- Reminder presets with per-tag override; `POST /api/reapply-reminders`.
- Dry-run `POST /api/cleanup-legacy` for old `primary` entries.

## Implementation Overview

- [ ] Phase 1: Config file, scheduler, proxy spike
- [ ] Phase 2: Notion → Calendar create (filtered, all-day, reminders, dedicated calendar)
- [ ] Phase 3: Notion → Calendar update and delete
- [ ] Phase 4: Calendar → Notion pull, conflicts, delete handling
- [ ] Phase 5: Reapply reminders, legacy cleanup, UI and docs

---

## Phase 1: Config file, scheduler, proxy spike

Thinnest slice through config → server → UI: the interval and database come from `sync.config.json`, a run happens at startup, runs cannot overlap, and the status route and badge show the configured interval. A throwaway script proves `PATCH`/`DELETE` work through the proxy before later phases depend on them.

### File Changes

- **`config.js`** (new): load `sync.config.json`, apply env overrides, validate, export a frozen config. Defaults match the design.
- **`sync.config.json`** (new): committed defaults with the Todos database ID, `Asia/Manila`, 30 minutes.
- **`server.js`**: replace env constants and `POLL_INTERVAL_MS` with `config`; add `runSync()` with an in-process lock; run on start when `runOnStart`; `409` from `POST /api/sync` when busy; `pollIntervalMinutes` and `running` in `/api/sync-status`.
- **`public/index.html`**: badge shows the interval from `/api/sync-status` instead of `Active (60s)`.
- **`scripts/proxy-spike.js`** (new): create, `PATCH`, and `DELETE` a temporary Calendar event; `PATCH` then restore a title on a temporary Notion page.
- **`test/config.test.js`** (new): defaults, env override, validation errors.
- **`package.json`**: `test` script `node --test`.

```js
export function loadConfig(env = process.env, file = 'sync.config.json'): Config { ... }
async function runSync(trigger): Promise<RunSummary> { ... }
```

### Validation

#### Automated Verification

- [ ] `npm test`
- [ ] `node -e "import('./config.js').then(m=>m.loadConfig())"` exits 0; a bad interval exits non-zero with a clear message

#### Manual Verification

- [ ] `node scripts/proxy-spike.js` prints success for all four calls (if not, stop and revisit the design)
- [ ] Server logs a startup run, then `GET /api/sync-status` shows `pollIntervalMinutes: 30`

---

## Phase 2: Notion → Calendar create (filtered, all-day, reminders, dedicated calendar)

Real value slice: a filtered, paginated Notion query feeds all-day entries with reminders into a dedicated, auto-created calendar, with a new state file that stores event IDs.

### File Changes

- **`notion.js`** (new): `queryTasks(config, todayISO)` with status/date filter and cursor pagination; `toTask(page)` returning `{ pageId, title, start, end, status, tags, lastEdited }`.
- **`calendar.js`** (new): `ensureCalendar(name)`, `createEvent(calendarId, task, reminders)` with `extendedProperties.private.notionPageId`, all-day mapping with exclusive end.
- **`reminders.js`** (new): presets, `resolveReminders(task, config)`, plain-language → `{ method, minutes }`, validation (max 5).
- **`dates.js`** (new): `todayInZone(tz)`, `toAllDay({start,end})`.
- **`state.js`** (new): load/save `sync-state.json` (`calendarId`, `pages`).
- **`server.js`**: `syncTasks` uses the new modules for create.
- **`.gitignore`**: add `sync-state.json`, `synced-tasks.json`.
- **`test/dates.test.js`**, **`test/reminders.test.js`**, **`test/notion.test.js`** (new): date mapping (single, range, with time), reminder minutes and limits, filter body and `toTask` on a fixture page.

```js
async function queryTasks(config, today): Promise<Task[]> { ... }
function resolveReminders(task, config): { useDefault: false, overrides: Array<{method, minutes}> } { ... }
function toAllDay({ start, end }): { start: { date }, end: { date } } { ... }
```

### Validation

#### Automated Verification

- [ ] `npm test`

#### Manual Verification

- [ ] `POST /api/sync` creates "Notion Tasks" if missing and one all-day entry per active task due today or later
- [ ] Opening an entry in Google Calendar shows the `standard` notifications
- [ ] A second `POST /api/sync` creates nothing; restarting the server creates nothing

---

## Phase 3: Notion → Calendar update and delete

Make existing entries follow Notion: title/date changes patch the event, and tasks that leave the status list are removed.

### File Changes

- **`reconcile.js`** (new): pure `planActions({ tasks, events, state })` returning `create | patchEvent | deleteEvent` actions using baselines.
- **`calendar.js`**: `patchEvent`, `deleteEvent`, `listEvents(calendarId)`.
- **`server.js`**: execute actions, update baselines from API responses, per-action error collection.
- **`state.js`**: save after each created/deleted entry.
- **`test/reconcile.test.js`** (new): table-driven cases (new task, title changed, date changed, status left list, no-op).

```js
function planActions({ tasks, events, state }): Action[] { ... }
```

### Validation

#### Automated Verification

- [ ] `npm test`

#### Manual Verification

- [ ] Rename a task and move its `Due` in Notion; after `POST /api/sync` the entry matches
- [ ] Set a task to Completed; the entry disappears after the next sync

---

## Phase 4: Calendar → Notion pull, conflicts, delete handling

Close the loop: calendar edits update Notion, conflicts resolve by the chosen rule, and deleting an entry marks the task dropped, without echo loops.

### File Changes

- **`reconcile.js`**: add `patchPage`, `markDropped`, and conflict actions (Notion wins, logged); baseline refresh rules.
- **`notion.js`**: `updatePage(pageId, { title, start, end })`, `markDropped(pageId, status)`.
- **`calendar.js`**: `listEvents` with `showDeleted=true`; `fromAllDay(event)`.
- **`server.js`**: honor `twoWay.enabled`, execute pull actions before pushes, report `pulled`, `conflicts` in the summary.
- **`test/reconcile.test.js`**: calendar-only edit, both edited, event cancelled, and a two-consecutive-runs no-op case that proves there is no echo.
- **`test/dates.test.js`**: `fromAllDay` inverse of `toAllDay` (exclusive end).

```js
function planActions(...): Action[]  // adds patchPage | markDropped | conflict
async function updatePage(pageId, fields): Promise<void> { ... }
```

### Validation

#### Automated Verification

- [ ] `npm test`

#### Manual Verification

- [ ] Rename and move an entry in Google Calendar; after sync the Notion `Name` and `Due` match
- [ ] Delete an entry; the Notion task becomes `Archived/Dropped` and is not recreated
- [ ] Two syncs in a row after an edit produce zero writes on the second

---

## Phase 5: Reapply reminders, legacy cleanup, UI and docs

Operational tools and documentation.

### File Changes

- **`server.js`**: `POST /api/reapply-reminders`; `POST /api/cleanup-legacy` (dry run by default, `confirm=true` to delete only the listed IDs).
- **`legacy.js`** (new): list `primary` events whose description starts with `Synced from Notion task:`.
- **`public/index.html`**: last-run summary (created, updated, deleted, pulled, conflicts) and a cleanup panel.
- **`test/legacy.test.js`** (new): matcher only selects the legacy description.
- **`.env.example`**, **`README.md`**, **`AGENTS.md`**: document the config file, new routes, new state file; update the "60s" rule in "Behavior to preserve".

### Validation

#### Automated Verification

- [ ] `npm test`
- [ ] `curl -s -X POST localhost:3000/api/cleanup-legacy` returns a list and deletes nothing

#### Manual Verification

- [ ] Dry run lists exactly the old entries; `confirm=true` removes only those
- [ ] `POST /api/reapply-reminders` changes notifications on an existing entry

---

## Open Questions

- Design questions in `design.md` are still open; this outline assumes each recommendation (Notion wins on conflict, full-list change detection, `sync-state.json`, auto-create calendar, always all-day, keep past entries, in-process lock, hand-written validator, `node:test`).
- Timed reminder presets are built but unused while all entries are all-day; keep or drop?
