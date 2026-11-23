---
date: 2026-11-11T19:15:00+08:00
git_commit: 5ce89dd6af2cbf5b7ec6db08b7ea5430ddf873e7
branch: feature/notion-gcal-integration
repository: ai-tools
---

### Summary of change request

Turn the Pipedream demo into a usable two-way sync between one Notion tasks database ("Todos") and a dedicated "Notion Tasks" Google Calendar. Active tasks due today or later appear as calendar entries (all-day for date-only `Due`, timed for `Due` with a time) with notifications. Edits sync both ways every 30 minutes. Behavior is set in a `sync.config.json` file.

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
- Tasks with status Pending, In progress, or On-hold and `Due` today or later appear in the "Notion Tasks" calendar. A date-only `Due` becomes an all-day entry, a date range a multi-day all-day entry, and a `Due` with a time a timed entry (range end respected).
- A run happens at startup and every 30 minutes after, plus on demand.
- Title or date edits on either side reach the other side within one interval.
- A task that leaves the status list is removed from the calendar.
- Deleting a calendar entry sets the task's status to `Archived/Dropped`, and it is not recreated.
- Restarting never duplicates entries.

#### Notifications
- Each new entry gets popup reminders from a preset (`standard` by default, separate sets for all-day and timed entries), chosen per task tag if configured.

#### Configuration and housekeeping
- One `sync.config.json`, validated with a schema library, holds interval, time zone, Notion mapping, statuses, calendar name, reminders, and two-way options.
- The tool is for real daily use, not a demo: state writes are safe against crashes, and a hung run cannot block later runs.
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
  L --> GQ[list changed events in Notion Tasks via syncToken, full resync on 410]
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
state = { calendarId, syncToken, lastRunStartedAt, lastRunFinishedAt, pages }
state.pages[pageId] = { eventId, baseline: { title, start, end, isDatetime, timeZone } }

reconcile(page, event, base)       # event = changed event from the syncToken delta, or undefined
  if no event and no base          -> create event, store baseline
  if event cancelled               -> set page Status = Archived/Dropped, drop state
  if event undefined (not in delta)-> calendar side unchanged

  nChanged = page.fields != base
  gChanged = event.fields != base
  if nChanged and not gChanged     -> patch event from page
  if gChanged and not nChanged     -> patch page from event
  if both                          -> conflict rule
  baseline = normalized values written (dates as YYYY-MM-DD, datetimes as UTC instants)
  page leaves status list/window   -> delete event, drop state
```

Config shape:

```json
{
  "pollIntervalMinutes": 30,
  "runOnStart": true,
  "staleLockMinutes": 15,
  "timeZone": "Asia/Manila",
  "pipedream": { "userId": "demo-user-1" },
  "http": { "timeoutSeconds": 30, "maxRetries": 3 },
  "notion": {
    "databaseId": "8b56a66a74b0470aa8bfaf8dabd78b87",
    "titleProperty": "Name",
    "dateProperty": "Due",
    "statusProperty": "Status",
    "statusPropertyType": "status",
    "tagsProperty": "Tags",
    "durationProperty": "Duration Minutes",
    "statuses": ["Pending", "In progress", "On-hold"],
    "droppedStatus": "Archived/Dropped"
  },
  "calendar": { "name": "Notion Tasks", "defaultDurationMinutes": 60 },
  "reminders": {
    "default": { "allDay": "standard", "timed": "standard" },
    "byTag": { "Foundation Task": { "allDay": "heavy" } },
    "presets": {}
  },
  "twoWay": { "enabled": true, "onEventDeleted": "markDropped" }
}
```

`statusPropertyType` is `status` or `select`, because the two Notion property types use different filter keys. The Notion schema output did not say which one `Status` is. The old `startFrom` key is dropped: the window always starts today.

Built-in reminder presets (minutes are derived from the plain-language fields):

| Preset | All-day | Timed |
|---|---|---|
| `light` | popup day before 18:00 | popup 10 min before |
| `standard` | popup day before 18:00, day before 09:00 | popup 60 and 10 min before |
| `heavy` | `standard` + popup 2 days before 09:00 + email day before 09:00 | `standard` + popup and email 1 day before |

### Design Questions

None. All questions are resolved.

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

#### Are date-only tasks all-day or timed?

All-day - user choice. This covers tasks whose `Due` has no time. Tasks with a time follow the date mapping question below.

Not chosen: a date-only task becoming a timed entry at a default hour.

#### How are notifications configured?

Popup notifications by preset, default `standard` for all-day and timed, with custom presets and a per-tag override (`byTag`, first matching tag wins) - user choice. Reminders are applied when an entry is created, not on every update, so manual changes in Calendar are kept. `POST /api/reapply-reminders` refreshes existing entries.

Not chosen: calendar defaults only (not configurable), and syncing reminder edits back (out of scope).

#### How is a conflict resolved when both sides changed?

Notion wins - user choice. The overwritten calendar edit is logged as a conflict. Notion's `last_edited_time` changes on any property edit, so it cannot compare title/date edits fairly.

Not chosen: latest edit wins (unreliable timestamp) and Calendar wins (risks overwriting structured Notion data).

#### How are calendar changes detected?

Google `syncToken` incremental listing - user choice, because the calendar will grow over time. Rules:

```text
first run or no token  -> list all events (paged), store nextSyncToken from the last page
later runs             -> list with syncToken, only changed events come back
HTTP 410 Gone          -> drop token, do a full list, rebuild
```

- Deltas include our own writes. Comparing each changed event with its baseline drops them, so there is no echo.
- A tracked page whose event is not in the delta means "calendar side unchanged", not "deleted". Deletions arrive as `status: cancelled` entries.
- Orphan adoption (an untracked event carrying a known `notionPageId`) only runs on a full list.
- A request with `syncToken` cannot also use `timeMin`, `q`, or `updatedMin`. Deleted events are always returned.
- The token is saved to `sync-state.json` only after the run applies its actions.

Not chosen: listing every event each run (cost grows with the calendar) and `updatedMin` (misses edits after a failed run).

#### Is the "Notion Tasks" calendar created automatically?

Yes (Option A) - user choice. Created through `calendars.insert` if no calendar has that exact name, and its ID is cached in state so a rename does not create a second one.

Not chosen: requiring manual setup.

#### How does the new state file relate to `synced-tasks.json`?

New file `sync-state.json` (Option A) - user choice. The old file is ignored and no longer written. Both are added to `.gitignore`.

Not chosen: extending the old file in place (mixed formats, the page-ID array has no further use).

#### How do Notion dates map to calendar entries?

Faithful mapping (Option B) - user choice, so times and ranges from Notion are kept. This is consistent with the earlier "all-day" answer, which was about date-only tasks. The earlier text in this document overstated it as "all entries are all-day".

| Notion `Due` | Calendar entry |
|---|---|
| date only (`2026-11-12`) | all-day, 11-12 |
| date range (`11-12` to `11-14`) | all-day, `start.date` 11-12, `end.date` 11-15 (Google's end is exclusive) |
| datetime (`2026-11-12T09:00+08:00`) | timed 09:00, length from the `Duration Minutes` property if set, else `calendar.defaultDurationMinutes` (60) |
| datetime range (`09:00` to `11:00`) | timed 09:00 to 11:00 |

- Time zone for timed entries: Notion `time_zone` if set, else the offset in the value, else config `timeZone`.
- Baseline stores `{ title, start, end, isDatetime, timeZone }`, so the comparison covers times and zones.
- Pull from Calendar: an all-day event writes date strings (`is_datetime` off); a timed event writes a datetime with the zone. A calendar edit that turns an all-day event into a timed one flips the Notion value to a datetime.
- A derived end time (from duration) is not written back to Notion when the Notion value had no end.
- The `timed` reminder presets are now used, not just prepared.

Not chosen: always all-day (drops times and range ends).

#### What happens to unfinished tasks whose date has passed?

Keep the entries already created (Option B) - user choice. Only new past-dated tasks are skipped. Removal on status change still applies, so completed tasks vanish.

Not chosen: deleting an entry once its date passes.

#### How are overlapping runs avoided?

In-process lock (Option A) with a stale-lock check - user choice. The lock holds `{ runId, startedAt }`. A new trigger that finds a lock older than `staleLockMinutes` (default 15) logs a warning, replaces the lock with a new `runId`, and starts. The superseded run checks its `runId` before each write and stops if it no longer holds the lock, so a hung run cannot write late. `lastRunStartedAt` and `lastRunFinishedAt` are kept in state and shown in `/api/sync-status`. `POST /api/sync` returns 409 while a fresh lock is held. The timer stays on `setInterval`. Per-request timeouts (see the hardening question) make a hang unlikely in the first place.

Not chosen: chained `setTimeout` (the route would still need a lock).

#### How is the config loaded and validated?

A schema library, `zod` (Option B) - user choice. Env vars override file values, then the merged object is parsed once at startup, with readable errors. `zod` is added to `package.json`. The user also noted the tool is now for real use, which feeds the hardening question above.

Not chosen: a hand-written validator.

#### How is the code organized and tested?

Pure logic in modules, tested with the built-in `node:test` runner (Option A) - user choice. Provider calls sit behind small client modules so tests can stub them. No test framework dependency.

Not chosen: one file verified with `curl` only (the reconcile and echo rules would be untestable).

#### What happens to the calendar entries the existing app already created?

Dry-run cleanup (Option B) - user choice. `POST /api/cleanup-legacy` lists events in `primary` whose description starts with `Synced from Notion task:` and that carry no `notionPageId`. Nothing is deleted until a second call with `confirm: true` and the previewed IDs. Only those events are removed.

Not chosen: leaving them (duplicates stay) and auto-deleting on first run (no review).

#### Which real-usage hardening is in scope?

Core hardening (Option A) - user choice:

- `sync-state.json` written to a temp file and renamed.
- Per-request timeout and retry with backoff on HTTP 429 and 5xx (Notion and Google). The SDK cannot cancel a request, so the timeout is a `Promise.race`, and the status is parsed from the SDK's `HTTP error! status: N` message. Retries are limited by method, because a retried `POST` that already succeeded would create a duplicate event:

  | Request | Retried on |
  |---|---|
  | `GET`, `PATCH`, `DELETE`, Notion query (`POST`, read-only) | timeout, 429, 5xx |
  | Event or calendar create (`POST`) | 429 only |

  `DELETE` that returns 404 or 410 counts as done.
- Graceful shutdown on SIGINT/SIGTERM: stop scheduling, let the current run finish or abort at its next safe point.
- A run summary logged on every run.
- "Demo" wording removed from README and `AGENTS.md`; `pipedream.userId` configurable, default `demo-user-1`.

Not chosen: `launchd`/`pm2` supervision and a health route (can follow once the sync is proven) and no hardening.

#### Is it safe to assume `PATCH` and `DELETE` work through the Pipedream proxy?

Spike first (Option A) - user choice. Phase 1 starts with a script that creates, patches, and deletes a throwaway Calendar event and patches a throwaway Notion page, and records what an error response looks like. If `PATCH` or `DELETE` fail, the design is revisited before more is built.

Not chosen: assuming it works.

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
const Config = z.object({ pollIntervalMinutes: z.number().min(0), timeZone: z.string(), notion: z.object({ databaseId: z.string().min(1), titleProperty: z.string() /* ... */ }) });
export const loadConfig = () => Config.parse(applyEnvOverrides(readFile()));
```

#### State load and save is synchronous JSON

Existing in `server.js:28-39`.

```js
function loadSyncedTasks() {
  try { return JSON.parse(fs.readFileSync(SYNC_STATE_FILE, 'utf8')); }
  catch { return { lastSyncAt: null, syncedPageIds: [] }; }
}
```

Proposed: same approach for `sync-state.json`, written to a temp file and renamed so a crash cannot corrupt it, after each run and after each created or deleted entry so a crash does not lose event IDs.

```js
{ "lastRunStartedAt": "...", "lastRunFinishedAt": "...", "calendarId": "...", "syncToken": "...", "pages": { "<pageId>": { "eventId": "...", "baseline": { "title": "...", "start": "2026-11-12", "end": null, "isDatetime": false, "timeZone": null } } } }
```
