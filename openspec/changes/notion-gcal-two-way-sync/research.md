---
date: 2026-11-11T19:10:00+08:00
git_commit: 5ce89dd6af2cbf5b7ec6db08b7ea5430ddf873e7
branch: feature/notion-gcal-integration
repository: ai-tools
---

## Research Question

Derived from `task.md`:

1. How does the current Notion → Google Calendar sync run (trigger, query, mapping, create, state)?
2. How is configuration loaded today (env vars, files, defaults)?
3. How does the app talk to Notion and Google Calendar (Pipedream SDK, proxy, accounts)?
4. What state is persisted and how is dedupe done?
5. What HTTP routes and UI exist, and what do they depend on?
6. What docs, tests, and repo conventions govern this tool?

## Research Methodology (verbatim)

This document will remain objective and factual. It does not contain any recommendations or implementation suggestions.
Open questions will not ask Why things haven't been built or what should be built in the future.

There is no "implementation" section - that is intentional.

## Summary

The tool is a single-file Express app (`server.js`, 267 lines) plus a static page. It uses the Pipedream Connect backend SDK to call Notion and Google Calendar through an authenticated proxy, for one hardcoded user (`demo-user-1`). A sync run queries one Notion database, creates one Google Calendar event per page that has a title and a date, and records the page ID in `synced-tasks.json` so the page is never processed again.

Configuration is environment-only (`dotenv`). There is no config file. The poll interval is a module constant (60 s) and the poll only starts when `NOTION_DATABASE_ID` is set. The Notion query sends no filter, sort, or cursor. The Calendar write goes to `primary` and sets no reminders, no extended properties, and no all-day fields.

State holds only `lastSyncAt` and a flat array of page IDs. Nothing records event IDs, so no later code path can update or delete an event. Calendar is never read. There are no tests, no lint config, and no build step.

## Detailed Findings

### 1. A sync run is query → filter → create → persist, triggered by a timer or a POST

`syncTasks()` (`server.js:142-171`) is the only sync entry point. It is called from `POST /api/sync` (`server.js:208-216`) and from a `setInterval` (`server.js:249-262`).

```text
syncTasks
  throw if NOTION_DB_ID unset
  queryNotionDatabase                       # POST /v1/databases/{id}/query, page_size 100
  for page in results
    extractTaskFromPage -> { pageId, title, date }
    skip if no title or no date
    skip if pageId in syncState.syncedPageIds
    createCalendarEvent(title, date)
      ok    -> push pageId to syncedPageIds, record in newTasks
      error -> record in errors (pageId not saved, so retried next run)
  syncState.lastSyncAt = now
  saveSyncedTasks
  return { synced, tasks, errors }
```

Per-page errors are caught inside the loop (`server.js:162-164`), so one failed page does not stop the run. State is written once at the end (`server.js:167-168`), not after each page. A thrown error from the Notion query aborts the run before any write.

#### Testing patterns

No test files, test runner, or test script exist. `package.json` has only a `dev` script. Verification is manual `curl` against the running server (documented in `AGENTS.md`).

### 2. The Notion read is one unfiltered, unpaginated query returning title and date start only

`queryNotionDatabase()` (`server.js:53-78`) looks up the connected Notion account, then calls the Pipedream proxy with `POST https://api.notion.com/v1/databases/${NOTION_DB_ID}/query`, header `Notion-Version: 2022-06-28`, and body `{ page_size: 100 }` (`server.js:57-75`). The body has no `filter`, `sorts`, or `start_cursor`, and the code never reads `has_more` or `next_cursor`.

`extractTaskFromPage()` (`server.js:80-98`) reads two properties by name:

| Field | Source | Rule |
|---|---|---|
| title | `properties[NOTION_TITLE_PROP].title[]` | joins `plain_text` |
| date | `properties[NOTION_DATE_PROP].date.start` | start only; `end` and `time_zone` ignored |
| pageId | `page.id` | - |

`Status`, `Tags`, `last_edited_time`, and any duration property are not read. The property names come from `NOTION_TITLE_PROPERTY` (default `Name`) and `NOTION_DATE_PROPERTY` (default `Due date`) (`server.js:23-24`).

#### Testing patterns

None. See finding 1.

### 3. The Calendar write creates a timed UTC event on `primary` with no reminders or metadata

`createCalendarEvent(title, dateStr)` (`server.js:102-138`) looks up the `google_calendar` account, builds the event, and `POST`s to `https://www.googleapis.com/calendar/v3/calendars/primary/events` through the proxy.

```text
createCalendarEvent(title, dateStr)
  startTime = new Date(dateStr)
  if dateStr.length <= 10          # date-only
    startTime = 09:00 UTC that day
  endTime = startTime + 60 min
  body = {
    summary: title,
    start: { dateTime: ISO, timeZone: "UTC" },
    end:   { dateTime: ISO, timeZone: "UTC" },
    description: "Synced from Notion task: <title>"
  }
```

Every event is timed (`dateTime`), never all-day (`date`). Duration is fixed at one hour (`server.js:111`). The body has no `reminders`, `extendedProperties`, or `source` fields. The calendar is hardcoded as `primary` (`server.js:128`). The response is returned to the caller, and only `event?.id` is used, in the sync result (`server.js:161`). Only `POST` is used against the Calendar API; there is no `GET`, `PATCH`, or `DELETE` call anywhere in the file.

The same function backs the manual route `POST /api/notion-to-google-calendar` (`server.js:232-245`), which takes `{ title, date }`.

#### Testing patterns

None. See finding 1.

### 4. All provider calls go through the Pipedream proxy with a hardcoded user

```mermaid
flowchart LR
  A[server.js] -->|createBackendClient| P[Pipedream SDK v1.8.x]
  P -->|getAccounts external_user_id| PA[Pipedream accounts API]
  P -->|makeProxyRequest| X[Pipedream proxy]
  X --> N[api.notion.com]
  X --> G[googleapis.com calendar v3]
```

- The client is created once at startup with OAuth client ID/secret, project ID, and `environment` (default `development`) (`server.js:11-18`).
- `USER_ID` is the constant `'demo-user-1'` (`server.js:20`).
- `getAccountBySlug(slug)` (`server.js:45-49`) calls `pd.getAccounts({ external_user_id })` and finds the account whose `app.name_slug` matches (`notion` or `google_calendar`). It is called on every Notion query and every event create; there is no caching.
- `makeProxyRequest({ searchParams: { external_user_id, account_id } }, { url, options: { method, headers, body } })` is the only call shape used. `body` is a JSON string (`server.js:57-75`, `120-135`).
- The connect flow `GET /api/token?app=<slug>` creates a Connect token and appends `&app=<slug>` to `connect_link_url` (`server.js:178-190`).

`AGENTS.md` records that the installed SDK is v1.8.x with a flat, snake_case API and that docs for the newer SDK do not apply. The SDK types (`node_modules/@pipedream/sdk/dist/server.d.ts:1517-1559`) define `ProxyTargetApiOpts.method` as `"GET" | "POST" | "PUT" | "DELETE" | "PATCH"`, `headers?` and `body?: string` as optional, and the response as `ProxyResponse = Record<string, unknown> | string`: a parsed object only for `application/json`, otherwise a string. The status code is not part of the return type. Query parameters for the target must be in the `url` string. The SDK implementation (`node_modules/@pipedream/sdk/dist/chunk-6YAOVEMV.js`, minified, SDK 1.8.0) shows how a proxy call runs:

```text
makeProxyRequest({ searchParams }, { url, options })
  path    = /connect/{projectId}/proxy/{base64url(url)}
  headers = each target header renamed x-pd-proxy-<name>
  makeConnectRequest(path, { method, headers, params: searchParams, body })
    makeRequest
      fetch(url, { method, headers, body only for POST/PUT/PATCH })   # no timeout, no AbortSignal
      if !response.ok -> throw Error("HTTP error! status: <code>, body: <text>")
      if Content-Type json -> JSON.parse(text) else text
```

- A non-2xx response throws a plain `Error`. The status code is only available by parsing the message.
- No timeout or abort signal is passed to `fetch`, and `makeProxyRequest` does not forward extra options, so callers cannot cancel a request.
- A `DELETE` body is dropped. A `204` reply comes back as an empty string.
- `getAccounts` uses the same request path, so it fails the same way.

Only `POST` through the proxy has been exercised by this code. No code or doc in the tool states whether the dev-environment proxy forwards `PATCH` or `DELETE`, or passes upstream status codes through unchanged.

#### Testing patterns

None. See finding 1.

### 5. State is a flat list of page IDs in a local JSON file

```text
synced-tasks.json  (path.resolve cwd-relative, server.js:21)
  { "lastSyncAt": ISO | null, "syncedPageIds": [pageId, ...] }
```

- `loadSyncedTasks()` (`server.js:28-35`) reads the file once at module load into the `syncState` variable (`server.js:41`). Any read or parse error returns the empty default.
- `saveSyncedTasks()` (`server.js:37-39`) overwrites the whole file synchronously.
- Dedupe is `syncedPageIds.includes(pageId)` (`server.js:156`), an array scan per page.
- No event ID, content hash, or last-edited time is stored. Once a page ID is in the list, it is skipped for the life of the file. `AGENTS.md` states: delete the file to re-sync everything.
- The file is created at runtime. `.gitignore` lists only `node_modules` and `.env`, so `synced-tasks.json` is not ignored.
- `GET /api/sync-status` (`server.js:221-227`) returns `lastSyncAt`, `syncedCount` (array length), and `databaseId`.

#### Testing patterns

None. See finding 1.

### 6. Configuration is env-only, and the poll loop is a hardcoded 60 s timer gated on the database ID

| Setting | Source | Default | Used at |
|---|---|---|---|
| `PIPEDREAM_CLIENT_ID` / `_SECRET` / `_PROJECT_ID` | env | none | `server.js:12-16` |
| `PIPEDREAM_ENVIRONMENT` | env | `development` | `server.js:17` |
| `NOTION_DATABASE_ID` | env | none | `server.js:22` |
| `NOTION_TITLE_PROPERTY` | env | `Name` | `server.js:23` |
| `NOTION_DATE_PROPERTY` | env | `Due date` | `server.js:24` |
| `PORT` | env | `3000` | `server.js:264` |
| poll interval | constant | `60_000` ms | `server.js:249` |

`dotenv/config` is imported at the top (`server.js:1`). No JSON/YAML config file is read. The auto-poll block (`server.js:247-262`) runs only if `NOTION_DB_ID` is truthy, registers a `setInterval` that calls `syncTasks()`, logs only when `synced > 0`, and logs errors. There is no first run at startup: the first poll happens 60 s after boot. The timer has no overlap guard, so a run longer than the interval can overlap the next. The UI badge hardcodes the text `Active (60s)` (`public/index.html:~105`).

`.env.example` lists the Pipedream variables, `NOTION_DATABASE_ID`, `NOTION_TITLE_PROPERTY=Name`, and `NOTION_DATE_PROPERTY=Due date`. `.env` is gitignored, and `AGENTS.md` forbids reading or committing it.

#### Testing patterns

None. See finding 1.

### 7. The HTTP surface is six routes and one static page

| Route | Method | Handler | Purpose |
|---|---|---|---|
| `/api/token?app=` | GET | `server.js:178-190` | Connect token and link |
| `/api/accounts` | GET | `server.js:195-203` | list connected accounts |
| `/api/sync` | POST | `server.js:208-216` | run `syncTasks` |
| `/api/sync-status` | GET | `server.js:221-227` | last sync, count, DB ID |
| `/api/notion-to-google-calendar` | POST | `server.js:232-245` | one-off event |
| `/` (static) | GET | `express.static('public')`, `server.js:9` | UI |

`public/index.html` (179 lines) has four panels: connect buttons, sync status with a "Sync Now" button, an accounts dump, and a manual event form. It calls `/api/token`, `/api/accounts`, `/api/sync-status`, `/api/sync`, and `/api/notion-to-google-calendar` with `fetch` (`public/index.html:69,82,92,120,148`). Sync status reads `lastSyncAt`, `syncedCount`, and `databaseId`.

#### Testing patterns

None. See finding 1.

### 8. The Notion tasks database exposes the fields the code does not yet read

From a Notion fetch of a page in the "Todos" data source (collection `23c9f45a-e2f8-43f7-a90c-d74d2dd9952d`, database `8b56a66a74b0470aa8bfaf8dabd78b87`) on 2026-11-08:

| Property | Type / values |
|---|---|
| `Name` | title |
| `Due` | date (`date:Due:start/end/is_datetime`) |
| `Date Finished` | date |
| `Status` | `Pending`, `Backlog`, `Archived/Dropped`, `On-hold`, `Perpetual`, `In progress`, `Completed` (default `Pending`) |
| `Tags` | multi-select, includes `Foundation Task`, `Effort`, `Work`, `Self-help`, `Health` and others |
| `Board` | select |
| `Duration Minutes` | number |
| `Energy`, `Assignee`, `Place`, `Recur Interval (Days)` | misc |
| `Sub-item`, `Blocked by` | relations |
| `Scheduled` | date (present on pages, not in the truncated schema) |
| `Created time`, `Last edited time` | system timestamps |

The default `NOTION_DATE_PROPERTY` (`Due date`) does not match this database's `Due` property. The Notion API version pinned in the code is `2022-06-28` (`server.js:69`).

#### Testing patterns

Not applicable (external data).

### 9. Repo rules scope how this tool can change

- Root `AGENTS.md`: edit only inside the owning folder; generated skill junctions are not to be edited; `git checkout/switch/stash/clean/reset --hard` are restricted when junctions exist.
- Tool `AGENTS.md` (`tools/pipedream/notion-to-google-calendar/AGENTS.md`): lists "behavior to preserve" (60 s local polling, dedupe via `synced-tasks.json`, hardcoded `USER_ID`, 09:00 UTC/1 h defaults), forbids switching to `production`, requires new env vars in `.env.example`, and says to check `node_modules/@pipedream/sdk/dist/server.d.ts` for real signatures before changing SDK calls.
- User-wide `src/AGENTS.md`: concise output, minimal inline comments in code, MermaidJS for diagrams.
- `README.md` (111 lines) documents the 60 s poll, `synced-tasks.json`, 09:00 UTC, 1 h events, and the five endpoints.

#### Testing patterns

No automated checks for this tool. The documented verification is `curl` against `/api/accounts`, `/api/token?app=google_calendar`, and `POST /api/sync`.

## Code References

### Tool source (exhaustive for the tool, excluding `node_modules`)
- `tools/pipedream/notion-to-google-calendar/server.js:1-267` — entire backend
- `server.js:11-24` — SDK client, `USER_ID`, state path, env-derived constants
- `server.js:28-41` — state load/save and in-memory `syncState`
- `server.js:45-49` — `getAccountBySlug`
- `server.js:53-98` — Notion query and page extraction
- `server.js:102-138` — Calendar event creation
- `server.js:142-171` — `syncTasks`
- `server.js:178-245` — routes
- `server.js:247-262` — auto-poll interval
- `tools/pipedream/notion-to-google-calendar/public/index.html` — UI (poll badge text, sync status, fetch calls)
- `tools/pipedream/notion-to-google-calendar/package.json` — ESM, scripts `dev`, deps `@pipedream/sdk`, `dotenv`, `express`
- `tools/pipedream/notion-to-google-calendar/.env.example` — documented variables
- `tools/pipedream/notion-to-google-calendar/.gitignore` — `node_modules`, `.env`
- `tools/pipedream/notion-to-google-calendar/README.md`, `AGENTS.md` — docs and rules
- `node_modules/@pipedream/sdk/dist/chunk-6YAOVEMV.js` — SDK request implementation (error format, no timeout)

### Related
- `node_modules/@pipedream/sdk/dist/server.d.ts:1517-1559` — proxy option and response types (installed only in the main checkout, not in this worktree)
- `openspec/changes/notion-gcal-two-way-sync/task.md` — change request

## Architecture Documentation

The tool is one process with module-level singletons: a Pipedream backend client, an in-memory `syncState`, and one `setInterval`. Provider access is uniform: resolve the connected account by app slug, then `makeProxyRequest` with a full provider URL. Notion is read-only and Calendar is write-only (create). There is no layering: routes call `syncTasks` or `createCalendarEvent` directly, and config values are read at module load into constants.

Flow is strictly one-way and idempotent by page ID. State is the only memory between runs, and it holds no information about what was written to Calendar beyond the fact that a write once succeeded. Time handling is UTC-only. Date-only values become 09:00 UTC and are never all-day. The tool runs only while the Node process runs; the timer does not persist across restarts and the first poll waits one interval.

## Open Questions

- Does the Pipedream dev-environment proxy actually forward `PATCH` and `DELETE` to `googleapis.com` and `api.notion.com`, and does it pass upstream status codes (404, 410, 429) through unchanged? The SDK allows the methods, but nothing in the code or docs exercises them.
- Does the connected Notion integration have access to the Todos database (`8b56a66a…`)? The code has not been run against it.

### Resolved (live proxy spike, 2026-11-24)

- Proxy forwards `POST`, `PATCH`, and `DELETE` to `googleapis.com` and returns upstream status codes (404 pass-through confirmed). `DELETE` returns an empty body. `syncToken` delta works through the proxy. Notion `PATCH` (title, date, status, archive) and page create also work through the proxy (verified end to end with test pages).
- The Notion integration can read the Todos database (`8b56a66a…`) with `Name`, `Due`, `Status`, `Tags`, `Duration Minutes`. The `status` filter works (no 400), so `statusPropertyType: status` is correct.
- Pipedream's managed Google Calendar client requests `calendar.events`, `calendar.readonly`, `calendar.settings.readonly`. It cannot create calendars (403), so "Notion Tasks" must be created by hand. `ensureCalendar` finds it by name.
