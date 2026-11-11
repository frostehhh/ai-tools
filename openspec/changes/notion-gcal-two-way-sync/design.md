---
date: 2026-11-11T19:15:00+08:00
git_commit: 5ce89dd6af2cbf5b7ec6db08b7ea5430ddf873e7
branch: feature/notion-gcal-integration
repository: ai-tools
---

### Summary of change request

Turn the Pipedream demo into a usable two-way sync between one Notion tasks database ("Todos") and a dedicated "Notion Tasks" Google Calendar. Active tasks due today or later appear as all-day entries with notifications. Edits sync both ways every 30 minutes. Behavior is set in a `sync.config.json` file.

### Current State

#### Sync behavior
- Tasks with a title and a date are copied to Google Calendar once, then never touched again.
- Changing, completing, or deleting a task in Notion leaves the old calendar entry behind.
- Editing or deleting the calendar entry does nothing in Notion.
- Every task with a date is synced, whatever its status, including Completed, Dropped, and Perpetual ones, and including past dates.
- Only the first 100 tasks are read.

#### Calendar output
- Entries land on the main calendar, mixed with personal events.
- Entries are timed (09:00 UTC, 1 hour), not all-day.
- No notification settings: the calendar's defaults apply.

#### Configuration
- Only environment variables. The 60 s poll interval cannot be changed without editing code.
- The default date property (`Due date`) does not match the real database (`Due`).

### Desired End State

#### Sync behavior
- Tasks with status Pending, In progress, or On-hold and `Due` today or later appear in the "Notion Tasks" calendar as all-day entries.
- A run happens at startup and every 30 minutes after, plus on demand.
- Title or date edits on either side reach the other side within one interval.
- A task that leaves the status list is removed from the calendar.
- Deleting a calendar entry sets the task's status to `Archived/Dropped`, and it is not recreated.
- Restarting never duplicates entries.

#### Notifications
- Each new entry gets popup reminders from a preset (`standard` by default), chosen per task tag if configured.

#### Configuration and housekeeping
- One `sync.config.json` holds interval, time zone, Notion mapping, statuses, calendar name, reminders, and two-way options.
- Old entries created by the previous version in the main calendar can be found and removed after a dry-run review.

### What we're not doing

- Syncing status, tags, or reminders from Calendar back to Notion.
- Creating Notion tasks from new calendar entries.
- Multiple databases, multiple calendars, or multiple users.
- Switching to the Pipedream `production` environment.
- Webhooks or push notifications (polling only).

### Proposed End State Architecture

Before:

```mermaid
flowchart LR
  T[setInterval 60s] --> S[syncTasks]
  M[POST /api/sync] --> S
  S -->|query, no filter| N[(Notion DB)]
  S -->|create only| G[(Google primary calendar)]
  S --> F[synced-tasks.json: page IDs]
```

After:

```mermaid
flowchart TB
  B[startup run] --> R
  T[setInterval from config] --> R
  M[POST /api/sync] --> R
  R[runSync with overlap guard] --> L[load config + state]
  L --> NQ[query Notion: status in list AND Due >= today, paginated]
  L --> GQ[list events in Notion Tasks calendar incl. deleted]
  NQ --> D[diff each pair vs baseline]
  GQ --> D
  D -->|notion changed| GU[create / patch / delete event]
  D -->|calendar changed| NU[patch Notion page Name, Due, Status]
  D -->|both changed| C[conflict rule, log]
  GU --> ST[sync-state.json: pageId -> eventId, baseline]
  NU --> ST
```

Pairing and baseline, per task:

```text
state[pageId] = { eventId, baseline: { title, start, end } , syncedAt }

reconcile(page, event, base)
  if no event and no base          -> create event, store baseline
  if event deleted (cancelled)     -> set page Status = Archived/Dropped, drop state
  nChanged = page.fields != base
  gChanged = event.fields != base
  if nChanged and not gChanged     -> patch event from page
  if gChanged and not nChanged     -> patch page from event
  if both                          -> conflict rule
  baseline = values written (from API response)
  page leaves status list/window   -> delete event, drop state
```

Config shape:

```json
{
  "pollIntervalMinutes": 30,
  "runOnStart": true,
  "timeZone": "Asia/Manila",
  "notion": {
    "databaseId": "8b56a66a74b0470aa8bfaf8dabd78b87",
    "titleProperty": "Name",
    "dateProperty": "Due",
    "statusProperty": "Status",
    "tagsProperty": "Tags",
    "statuses": ["Pending", "In progress", "On-hold"],
    "droppedStatus": "Archived/Dropped",
    "startFrom": "today"
  },
  "calendar": { "name": "Notion Tasks" },
  "reminders": {
    "default": { "allDay": "standard", "timed": "standard" },
    "byTag": { "Foundation Task": { "allDay": "heavy" } },
    "presets": {}
  },
  "twoWay": { "enabled": true, "onEventDeleted": "markDropped" }
}
```

Built-in reminder presets (minutes are derived from the plain-language fields):

| Preset | All-day | Timed |
|---|---|---|
| `light` | popup day before 18:00 | popup 10 min before |
| `standard` | popup day before 18:00, day before 09:00 | popup 60 and 10 min before |
| `heavy` | `standard` + popup 2 days before 09:00 + email day before 09:00 | `standard` + popup and email 1 day before |

### Design Questions

#### How should a conflict be resolved when both sides changed since the last sync?

Both Notion and Calendar differ from the stored baseline.

- Option A: Latest edit wins, comparing Notion `last_edited_time` with the event `updated`. Matches intuition, but Notion's timestamp is bumped by any property edit, not just title/date, so it can wrongly beat a real calendar edit.
- Option B: Notion always wins. Predictable, and Notion is the source of truth for tasks. A calendar edit made in the same window is lost.
- Option C: Calendar always wins. Matches a "plan my day in Calendar" workflow, but risks overwriting structured Notion data.

Reccomendation: Option B, with the loss logged, because the Notion timestamp is unreliable for field-level comparison.

#### How should changes made in Calendar be detected?

The sync must find which events changed since the last run.

- Option A: List all events in the dedicated calendar each run (`showDeleted=true`) and compare every field with the baseline. Simple, stateless, cheap for one small calendar. Cost grows with calendar size.
- Option B: Use Google `syncToken` incremental listing. Fewer events per run, but needs token storage, handling of expired tokens (HTTP 410), and a full resync fallback.
- Option C: Filter with `updatedMin` = last run. Small, but misses edits if a run fails midway, and Google updates `updated` for our own writes.

Reccomendation: Option A. The calendar is dedicated and small, and baseline comparison is needed anyway for echo prevention.

#### What happens to the main-calendar entries from the old version?

The old code wrote entries to `primary` with description `Synced from Notion task: <title>` and kept no event IDs.

- Option A: Leave them, user deletes manually. No risk, but duplicates sit next to the new entries.
- Option B: Add `POST /api/cleanup-legacy`. Dry run lists matches by description prefix. A second call with `confirm=true` deletes only those listed. Safe and reviewable, and it needs the description match to be precise.
- Option C: Delete automatically at first run. Fast, but destroys data with no review.

Reccomendation: Option B.

#### Should the "Notion Tasks" calendar be created automatically?

- Option A: Create via `calendars.insert` if no calendar with that name exists, and cache its ID in state. No manual setup. Needs permission for the calendar scope, and a name match could pick the wrong calendar.
- Option B: Require the user to create it and fail with a clear error if missing. Explicit, but one more setup step.

Reccomendation: Option A, matching by exact name and storing the ID so a rename does not create a second one.

#### How should the new state file relate to `synced-tasks.json`?

The old file has page IDs but no event IDs.

- Option A: New file `sync-state.json` with the mapping. Old file is ignored and kept for the cleanup command.
- Option B: Extend `synced-tasks.json` in place. One file, but mixes formats and the old array has no use.

Reccomendation: Option A, and add the new file to `.gitignore`.

#### How should a Notion date range or time map to all-day entries?

`Due` can be a single date, a range, or have a time. The user chose all-day entries. Google all-day `end.date` is exclusive.

- Option A: Always all-day. Time is dropped, a range becomes start to end+1 day. Matches the stated choice; the "timed" reminder presets then apply only if a timed mode is added later.
- Option B: All-day when `Due` has no time, timed when it has one. More faithful, but conflicts with "all-day" and requires the timed reminder presets and time-zone handling.

Reccomendation: Option A.

#### What happens to unfinished tasks whose date has passed?

"From today onward" excludes yesterday and earlier. An entry created earlier stays valid until its date, then the task falls out of the window.

- Option A: Delete the entry once the task leaves the window. Calendar shows only today and future.
- Option B: Keep entries already created and only skip new past tasks. History remains on the calendar, but overdue tasks look done.

Reccomendation: Option B. Removal on status change still applies, so completed tasks vanish while history of past days is preserved.

#### How should sync runs avoid overlapping?

A run may exceed the interval, and `POST /api/sync` can race the timer.

- Option A: In-process boolean lock. If a run is active, skip the timer tick and return 409 for the route. Simple, and fits one process.
- Option B: Chain runs with `setTimeout` after each run completes instead of `setInterval`. Natural spacing, but the route still needs a lock.

Reccomendation: Option A with the timer on `setInterval`, preserving the current structure.

#### How should the config be loaded and validated?

- Option A: Hand-written validator in a `config.js` module, no new dependencies. Env vars override the file. Clear errors at startup.
- Option B: Add a schema library such as `zod`. Less code to write, but a new dependency in a demo with three.

Reccomendation: Option A.

#### How should the code be organized and tested?

Today everything is in `server.js` and there are no tests.

- Option A: Extract pure logic (config, reminder building, date mapping, reconcile) into modules, tested with the built-in `node:test` runner. Provider calls stay behind a small client module so tests can stub them. No new dependencies.
- Option B: Keep one file, verify with `curl` only. Smallest diff, but the reconcile logic and echo-loop rules are not safely testable.

Reccomendation: Option A.

#### Is it safe to assume `PATCH` and `DELETE` work through the Pipedream proxy?

The SDK types allow them. Nothing in the repo has run them.

- Option A: Make the first implementation step a spike that issues `PATCH` and `DELETE` on a throwaway event and a throwaway Notion page, and decide on that result.
- Option B: Assume it works and find out during the full build.

Reccomendation: Option A.

### Resolved Design Questions

#### Which tasks are synced?

Pending, In progress, On-hold, with `Due` today or later, no upper bound - the user chose these statuses and "from today onwards". Statuses are a config list. Excluded: Backlog, Completed, Archived/Dropped, Perpetual.

Not chosen: including Backlog (unscheduled work, noise) and a one-week window (user asked for open-ended).

#### How often does it sync, and when?

At startup and every 30 minutes (`pollIntervalMinutes`, `0` disables) - user specified the interval and a run on start. `POST /api/sync` remains.

Not chosen: keeping 60 s (too chatty for Notion/Google rate limits at no benefit).

#### Which calendar is used?

A dedicated calendar named "Notion Tasks" - user choice. The sync reads and writes only that calendar, so personal events are never touched.

Not chosen: `primary` (mixed with personal events, and expensive to scan).

#### Is the sync two-way, and what flows back?

Two-way - user choice. Calendar edits to title and date go to `Name` and `Due`. Nothing else flows back (status, tags, reminders stay Notion-side).

Not chosen: one-way mirror (does not meet the request).

#### What happens when a calendar entry is deleted?

`markDropped`: set the Notion `Status` to `Archived/Dropped` - user choice. Reversible, and the status leaves the sync list so the entry is not recreated.

Not chosen: `ignore` (entry would be recreated, delete would not stick) and `archivePage` (destructive).

#### Are entries all-day or timed?

All-day - user choice.

Not chosen: timed at a default hour.

#### How are notifications configured?

Popup notifications by preset, default `standard` for all-day and timed, with custom presets and a per-tag override (`byTag`, first matching tag wins) - user choice. Reminders are applied when an entry is created, not on every update, so manual changes in Calendar are kept. `POST /api/reapply-reminders` refreshes existing entries.

Not chosen: calendar defaults only (not configurable), and syncing reminder edits back (out of scope).

### Patterns to follow

These show the patterns found in the existing codebase that will be followed to implement the proposed end state architecture.

#### Provider calls go through `makeProxyRequest` with a resolved account

Existing in `server.js:57-75` and `120-135`: look up the account by slug, call the proxy with the full URL and a JSON string body.

```js
const proxyResp = await pd.makeProxyRequest(
  { searchParams: { external_user_id: USER_ID, account_id: gcalAccount.id } },
  {
    url: 'https://www.googleapis.com/calendar/v3/calendars/primary/events',
    options: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(eventBody),
    },
  }
);
```

Proposed: one `request(appSlug, url, method, body)` helper reused for `GET`, `PATCH`, and `DELETE`, with the account cached per run.

```js
async function request(slug, url, { method = 'GET', body } = {}) {
  const account = await getAccount(slug);
  return pd.makeProxyRequest(
    { searchParams: { external_user_id: USER_ID, account_id: account.id } },
    { url, options: { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) } }
  );
}
```

#### Per-item errors are collected, not thrown

Existing in `server.js:158-164`: a failed page is recorded and the loop continues.

```js
try {
  const event = await createCalendarEvent(title, date);
  newTasks.push({ pageId, title, date, eventId: event?.id });
} catch (err) {
  errors.push({ pageId, title, error: err.message });
}
```

Proposed: the same shape for every action (`create`, `update`, `delete`, `pull`), returned in the run summary.

```js
summary.errors.push({ pageId, action, error: err.message });
```

#### Env-backed constants with defaults

Existing in `server.js:22-24`.

```js
const NOTION_TITLE_PROP = process.env.NOTION_TITLE_PROPERTY || 'Name';
```

Proposed: the config loader keeps env vars as overrides on top of the file values.

```js
const titleProperty = process.env.NOTION_TITLE_PROPERTY ?? file.notion?.titleProperty ?? 'Name';
```

#### State load and save is synchronous JSON

Existing in `server.js:28-39`.

```js
function loadSyncedTasks() {
  try { return JSON.parse(fs.readFileSync(SYNC_STATE_FILE, 'utf8')); }
  catch { return { lastSyncAt: null, syncedPageIds: [] }; }
}
```

Proposed: same approach for `sync-state.json`, with a write after each run (and after each created or deleted entry, so a crash does not lose event IDs).

```js
{ "lastSyncAt": "...", "calendarId": "...", "pages": { "<pageId>": { "eventId": "...", "baseline": { "title": "...", "start": "2026-11-12", "end": "2026-11-13" } } } }
```
