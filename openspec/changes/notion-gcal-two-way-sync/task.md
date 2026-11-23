# Task

Make `tools/pipedream/notion-to-google-calendar` a two-way sync between one Notion tasks database and a dedicated Google Calendar. Currently one-way, create-only, unfiltered, 60s hardcoded poll.

## Goal

Tasks due today or later, with active statuses, show in a "Notion Tasks" Google Calendar with notifications: all-day for date-only `Due`, timed for `Due` with a time. Edits sync both ways. The tool is for real daily use, not a demo.

## Context

- Notion DB: "Todos" (`8b56a66a74b0470aa8bfaf8dabd78b87`). Title prop `Name`, date prop `Due`, status prop `Status`, tags prop `Tags`, duration prop `Duration Minutes`.
- Current behavior (`server.js`): polls every 60s, unfiltered query (100 max, no pagination), creates event on `primary` calendar, stores only page IDs in `synced-tasks.json`. No update, delete, status, or reminder handling. Date-only becomes 09:00 UTC, 1h.
- Legacy events in `primary` have description `Synced from Notion task: <title>`.

## Requirements

1. **Config file** `sync.config.json` (no secrets): poll interval, time zone, Notion DB/property names, statuses, calendar name, reminders, two-way options. Env vars still override. Validated at startup with `zod`; unknown keys are rejected.
2. **Interval and runs**: run at startup, then every 30 min (`pollIntervalMinutes: 30`). `0` disables auto-poll. `POST /api/sync` stays for on-demand. Runs never overlap: an in-process lock `{ runId, startedAt }` is treated as stale after `staleLockMinutes` (15), and a superseded run stops before its next write. `lastRunStartedAt` / `lastRunFinishedAt` are kept and reported.
3. **Window**: pages with `Due >= start of today` (config time zone), no upper bound. Paginate Notion query.
4. **Statuses**: sync Pending, In progress, On-hold. Configurable list.
5. **Calendar**: dedicated "Notion Tasks" calendar, auto-created if missing. Never touch other calendars.
6. **Entries**: title = task `Name`. Date-only `Due` -> all-day; date range -> multi-day all-day (Google end exclusive); datetime -> timed, length from `Duration Minutes` or `calendar.defaultDurationMinutes` (60); datetime range -> timed start to end. Time zone: Notion `time_zone`, else the value's offset, else config `timeZone`.
7. **Notion → Calendar**: create, update on title/date change, delete when task leaves status list or window.
8. **Calendar → Notion**: entries changed since the last run (Google `syncToken` incremental listing, full resync on HTTP 410) write title to `Name` and date/time to `Due`. Deleted entry sets `Status` to `Archived/Dropped` (`onEventDeleted: markDropped`). New entries created in Calendar are ignored.
9. **Mapping/state**: entry carries `extendedProperties.private.notionPageId`. State (`sync-state.json`, new file) stores `calendarId`, `syncToken`, last-run times, and `pageId -> { eventId, baseline }`. Baseline = normalized title/date/time at last sync.
10. **Conflicts**: compare each side to baseline. One side changed -> copy. Both changed -> Notion wins, log the conflict. Refresh baseline after every write to avoid echo loops.
11. **Reminders**: popup notifications set on create. Presets `light`, `standard` (default), `heavy`, separate for all-day and timed. Custom presets and per-tag override (`byTag`, first matching tag wins). Max 5 per entry, validated. `POST /api/reapply-reminders` refreshes existing.
12. **Legacy cleanup**: `POST /api/cleanup-legacy`, dry run by default, lists `primary` entries with the legacy description. Deletes only after explicit confirm.
13. **Docs**: update `.env.example`, `README.md`, `AGENTS.md` (60s polling note, "demo" wording).
14. **Hardening**: `sync-state.json` written to a temp file then renamed; per-request timeout and retry with backoff (429, 5xx; non-idempotent writes only on 429); graceful shutdown on SIGINT/SIGTERM; a run summary logged every run; `pipedream.userId` configurable (default `demo-user-1`).

## Out of scope

- Syncing reminders, status, or tags back to Notion.
- Creating Notion pages from Calendar entries.
- Multiple databases or users (one configurable `pipedream.userId`).
- Process supervision (`launchd`/`pm2`) and a health route.
- Production Pipedream environment.

## Acceptance

- Task due today with an active status appears in "Notion Tasks" within one poll, with default reminders. A task with a time appears as a timed entry at that time.
- Changing title/date in Notion updates the entry. Changing it in Calendar updates Notion. No echo loops across consecutive runs.
- Completing a task in Notion removes its entry.
- Deleting an entry sets the task to `Archived/Dropped`, and it is not recreated.
- Restart does not duplicate entries.
- Legacy dry run lists old entries, deletes none.
- A run stuck past `staleLockMinutes` does not block the next run.

## Risks

- Pipedream dev proxy may block `PATCH`/`DELETE` on Google Calendar or Notion. Verify first.
- All-day end dates are exclusive in Google. Date ranges need mapping tests.
- Edits take up to 30 min to appear on the other side.
- Calendar all-day reminders count from 00:00 of event day. Verify in testing.
- Time-zone conversion between Notion and Google values must round-trip exactly, or every run would see a false change.
- The SDK has no request timeout option; a timed-out request may still complete in the background.

## Open Questions

- None.
