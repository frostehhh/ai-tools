# Notion integrations

One local Node server hosting Notion integration modules, using Pipedream Connect for auth:

- **notion-to-gcal**: two-way sync between a Notion "Todos" database and a dedicated **Notion Tasks** Google Calendar.
- **notion-to-fleeting-notes**: two-way property sync between the Notion Fleeting Notes database and the Odyssey vault's `Fleeting Notes/Notes/`.

Each module has its own config section, schedule, run lock, state DB (`data/<module>.db`), routes (`/api/<route>/*`) and UI panel.

## Setup

1. `cp .env.example .env` and fill in the Pipedream credentials (`PIPEDREAM_CLIENT_ID`, `PIPEDREAM_CLIENT_SECRET`, `PIPEDREAM_PROJECT_ID`, `PIPEDREAM_ENVIRONMENT=development`).
2. Edit `integrations.config.json` (see below). Database ids are the part of the database URL before `?v=`.
3. `npm install`, then `npm run dev` (`PORT=3001 npm run dev` if 3000 is taken).
4. Open the UI, connect Notion and Google Calendar. Share each synced Notion database with the Pipedream Notion connection.

## Running with Herdr

Herdr's startup plugin runs `mise run startup` in `tools/herdr-plugins`, which starts this server detached on port 3100. From `tools/herdr-plugins`:

```bash
mise run notion           # start if not running
mise run notion:stop      # SIGTERM (finishes the current run, up to 10 s), force kill after 15 s
mise run notion:restart   # stop + start; needed after code or config changes
```

Log: `$TMPDIR/notion-integrations.log`. UI: http://localhost:3100.

## Configuration (`integrations.config.json`)

Values are merged over defaults and validated with `zod`. Unknown keys fail at startup with a readable message. Shared keys at the top level, each module under `modules.<name>`.

Shared keys (env overrides `SYNC_TIME_ZONE`, `PIPEDREAM_USER_ID`):

| Key | Default | Meaning |
|-----|---------|---------|
| `staleLockMinutes` | `15` | A run holding the lock longer is superseded |
| `timeZone` | `Asia/Manila` | IANA zone for date-only math and zone-less datetimes |
| `pipedream.userId` | `demo-user-1` | Pipedream `external_user_id` |
| `http.timeoutSeconds` / `http.maxRetries` | `30` / `3` | Per-request timeout and retry cap (0–5) |

Every module also has `enabled` (mount it), `pollIntervalMinutes` (`0` disables polling, otherwise ≥ 1) and `runOnStart`.

## Google Calendar sync (`notion-to-gcal`)

### What it does

- Active tasks (`Pending`, `In progress`, `On-hold`) with `Due` today or later (or within `lookbackDays` before today) appear as calendar entries with reminders.
- Title, date, and time edits sync both ways at startup, every 30 minutes, and on demand.
- Notion wins conflicts. Deleting an entry in Calendar marks the Notion task `Archived/Dropped`.

### Config: `modules.notion-to-gcal`

Env overrides `POLL_INTERVAL_MINUTES`, `NOTION_DATABASE_ID`, `NOTION_TITLE_PROPERTY`, `NOTION_DATE_PROPERTY`.

| Key | Default | Meaning |
|-----|---------|---------|
| `pollIntervalMinutes` | `30` | |
| `notion.databaseId` | | Database to sync |
| `notion.titleProperty` / `dateProperty` | `Name` / `Due` | Title and date properties |
| `notion.statusProperty` / `statusPropertyType` | `Status` / `status` | Use `select` if the property is a select |
| `notion.tagsProperty` / `durationProperty` | `Tags` / `Duration Minutes` | Tags for reminders, minutes for timed length |
| `notion.statuses` | `Pending`, `In progress`, `On-hold` | Statuses that stay on the calendar |
| `notion.lookbackDays` | `0` | Also sync tasks due up to N days ago (this repo sets `7`) |
| `notion.droppedStatus` | `Archived/Dropped` | Set when an entry is deleted in Calendar |
| `calendar.name` | `Notion Tasks` | Auto-created calendar |
| `calendar.defaultDurationMinutes` | `60` | Length of a timed entry with no end and no duration |
| `reminders.default` / `byTag` / `presets` | `standard` | See Reminders |
| `twoWay.enabled` | `true` | Pull Calendar edits into Notion |
| `twoWay.onEventDeleted` | `markDropped` | Or `ignore` (entry is recreated) |

### Date mapping

| Notion `Due` | Calendar entry |
|--------------|----------------|
| Date only | All-day entry |
| Date range | Multi-day all-day entry |
| Datetime, no end | Timed entry, length = `Duration Minutes` or default |
| Datetime range | Timed entry with that range |

A datetime without an offset uses the Notion `time_zone`, else `timeZone`.

### Reminders

Presets: `light`, `standard` (default), `heavy`. All-day entries count back from midnight of the start date, so `standard` = day before 18:00 and 09:00; timed = 60 and 10 minutes before. `reminders.byTag` maps a Notion tag to a preset per kind (`allDay`, `timed`); `reminders.presets` defines or overrides presets (a list, or `{ allDay, timed }`). Max 5 reminders per entry. Edits in Calendar to reminders survive syncs; use `POST /api/gcal/reapply-reminders` after changing presets.

### How sync works

- **Calendar delta:** Calendar changes are read with `syncToken`; the first run, or HTTP 410, does a full list. A full list adopts untracked events carrying a known `notionPageId`, so losing state never duplicates entries.
- **Baselines:** `data/notion-to-gcal.db` stores the last-synced fields per page. A pure planner compares Notion, the calendar delta, and the baseline, so own writes never echo.
- **Conflicts:** both sides changed → Notion wins, logged as `[conflict]`.
- **Not synced:** status, tags, reminders from Calendar to Notion; Notion pages are never created from Calendar; recurring Calendar events are left alone.

### State

`data/notion-to-gcal.db` (SQLite, WAL, gitignored; tables `meta` and `pages`). An old `sync-state.json` next to it is imported once and renamed to `sync-state.json.migrated`. To reset, stop the server and delete `data/notion-to-gcal.db*`; entries are re-adopted on the next run. Delete it too if the "Notion Tasks" calendar was deleted.

### Legacy cleanup

The old demo wrote entries to your **primary** calendar. `POST /api/gcal/cleanup-legacy` with `{}` lists them (`dryRun: true`, nothing deleted). To delete, send `{ "confirm": true, "ids": [...] }` with IDs from the dry run. The UI has Preview and Delete buttons. This is the only code that touches `primary`.

## Fleeting notes sync (`notion-to-fleeting-notes`)

### What it does

- Keeps the Notion Fleeting Notes database and the vault's `Fleeting Notes/Notes/` (notes tagged `fleeting-note`) in sync at startup, every 6 hours, and on demand.
- **Link:** a note is linked only when its frontmatter has `source_url: <Notion page url>` and `Source: Notion`, matched by the 32-hex page id (`app.notion.com/<id>`, `/p/<id>`, dashed forms all match). Never matched by title.
- **Properties sync both ways:** title ↔ filename, `Status` ↔ `status`, `Tags` ↔ `tags`. Other frontmatter keys and the note body are never touched.
- **Conflicts:** per property; both sides changed → Obsidian wins, logged as `[conflict]`.
- **New Notion row** → new note with `tags` (`fleeting-note`, `task`, mapped tags), `dateCreated` (Notion created time, local, no offset), `author`, `isDraft: true`, `status`, `source_url`, `Source: Notion`. The page body is copied once (Notion's markdown endpoint) if not blank.
- **New vault note** (tagged `fleeting-note`, no link) → new Notion row (`Name` = filename, mapped tags, mapped status or `Not started`), then the link is written back. Notion's `Created time` is the push time (API limitation; logged).
- **Deletes** (Notion archived/trashed, file deleted or untagged) only unlink the pair.
- **First run** adopts already-linked notes silently: baselines are taken from both sides with no writes; only later edits sync.

### Mapping

Status (TaskNotes `customStatuses` are read each run; mapped values missing there or in Notion are skipped and logged as `[unmapped]`):

| Notion | → vault | vault value | → Notion |
|---|---|---|---|
| Not started | `0-open/backlog` | `0-open/*` | Not started |
| In progress | `2-inProgress/in-progress` | `1-onHold/*` | On-hold |
| On-hold | `1-onHold/on-hold` | `2-inProgress/*` | In progress |
| Done, Archived/Dropped | `3-completed/done` | `3-completed/*` | Done |

Reverse lookup tries the full value, then the prefix before `/`. Each side keeps its own baseline, so Archived/Dropped never flips to Done unless the vault status changes.

Tags (only deltas since the last sync are applied, never whole lists):

- Notion → vault: `tagAliases`, else an existing vault tag whose kebab name or last segment matches, else `notion/<kebab>`.
- Vault → Notion: `vault.fixedTags` (`fleeting-note`, `task`) never pushed; reverse `tagAliases`; strip `notion/`; match an existing option by full name, last segment, then first segment (`philosophy/ethics` → `Philosophy`); else pass through (Notion creates the option; commas stripped).

Filenames: Notion title with `/` and `:` replaced by `-`; `?` and other characters kept. Notion rename → file rename (Obsidian links are not updated); file rename → Notion title. Target exists → error, skipped.

### Config: `modules.notion-to-fleeting-notes`

Env override `ODYSSEY_VAULT_PATH`.

| Key | Default | Meaning |
|-----|---------|---------|
| `pollIntervalMinutes` | `360` | Every 6 hours |
| `databaseId` | | Fleeting Notes inline database (this repo: `2ad50704f72a8016a2a4e8992409a6ee`) |
| `maxCreatesPerRun` | `25` | Notes + rows created per run; the rest follow next run |
| `notion.titleProperty` / `statusProperty` / `statusPropertyType` / `tagsProperty` | `Name` / `Status` / `status` / `Tags` | |
| `notion.defaultStatus` | `Not started` | For new rows whose vault status does not map |
| `vault.path` / `vault.folder` | `~/Obsidian/Odyssey` / `Fleeting Notes/Notes` | |
| `vault.matchTag` | `fleeting-note` | Notes in the folder without it are ignored |
| `vault.fixedTags` | `fleeting-note`, `task` | Always on new notes, never pushed |
| `vault.tagScanExclude` | `.obsidian`, `.git`, `.trash`, `--Attachments--`, `node_modules` | Skipped when indexing vault tags |
| `vault.tasknotesData` | `.obsidian/plugins/tasknotes/data.json` | Source of `customStatuses` |
| `newNote.author` / `newNote.isDraft` | `""` / `true` | Empty author → most common `author` in the folder |
| `statusMap.toObsidian` / `toNotion` | table above | Override status mapping |
| `tagAliases` | `{}` | Notion option → vault tag (this repo: `Software Engineer` → `software-engineering`) |

### Dry run

`POST /api/fleeting-notes/sync?dryRun=1` (or the UI's Dry run button) returns `{ counts, actions }` with every planned action (`adopt`, `sync` with its `changes`, `createFile`, `createRow`, `forget`, `orphan`, `duplicateLink`) and writes nothing.

### State

`data/notion-to-fleeting-notes.db` (SQLite; tables `meta` and `pairs` = page id, file path, Notion and vault baselines). To reset, stop the server and delete `data/notion-to-fleeting-notes.db*`; linked notes are re-adopted silently on the next run.

## Routes

| Route | Method | Purpose |
|-------|--------|---------|
| `/api/token?app=` | GET | Connect token and link |
| `/api/accounts` | GET | Connected accounts |
| `/api/modules` | GET | Mounted modules and route prefixes |
| `/api/gcal/sync` | POST | Run a calendar sync now; returns `created/updated/deleted/pulled/conflicts/errors` |
| `/api/gcal/sync-status` | GET | Run times, synced count, interval, `running` |
| `/api/gcal/reapply-reminders` | POST | Re-set reminders on all tracked entries |
| `/api/gcal/cleanup-legacy` | POST | Dry run by default; see Legacy cleanup |
| `/api/gcal/manual-event` | POST | Create a one-off timed entry (`{ title, date }`) |
| `/api/fleeting-notes/sync[?dryRun=1]` | POST | Run (or preview) a fleeting-notes sync |
| `/api/fleeting-notes/sync-status` | GET | Run times, paired count, folder, interval, `running` |
| `/api/fleeting-notes/schema` | GET | Notion database property names, types, options |

Shared behavior: runs of one module never overlap (`/sync` returns 409 while busy); a lock older than `staleLockMinutes` is superseded and the old run aborts at its next step. `GET`, `PATCH`, `DELETE`, and read-only `POST` retry on timeout, 429, 5xx with backoff; creating `POST`s retry only on 429. SIGINT/SIGTERM stops polling, waits up to 10 s for current runs, and exits.

## Tests

```bash
npm test                                              # or: mise //notion:test
node scripts/proxy-spike.js [throwawayNotionPageId]   # PATCH/DELETE/syncToken, fleeting DB access, page markdown via the proxy
```

## Notes

- `development` Pipedream environment only (free plan).
- Polling runs only while the Node process runs.
