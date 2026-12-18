# Task

Rename `tools/pipedream/notion-to-google-calendar` to `tools/pipedream/notion-integrations`. Turn it into one server that hosts integration modules, with shared code split out. Two modules: the existing **notion-to-gcal** sync (behavior unchanged) and a new **notion-to-fleeting-notes** sync between the Notion Fleeting Notes database and the local Odyssey Obsidian vault.

## Goal

Notion Fleeting Notes and the vault's `Fleeting Notes/Notes/` folder stay in sync automatically: properties sync both ways, notes created on either side appear on the other, links use the existing `source_url` + `Source: Notion` convention. Today this is a manual agent workflow (`notion` skill, `references/fleeting-notes-sync.md`).

## Context

- Current tool: Express + Pipedream Connect proxy, `sync.config.json` + `zod`, SQLite state `sync-state.db`, run lock, retries, graceful shutdown. See its `README.md` / `AGENTS.md`.
- Started on Herdr boot by `tools/herdr-plugins/mise.toml` task `notion-gcal` (port 3100, detached). Root `mise.toml` alias `notion-gcal` with `:dev` / `:test`.
- Notion Fleeting Notes: parent page `2b650704f72a80ee9273c857fe94af2f`, inline database `2ad50704f72a8016a2a4e8992409a6ee`, data source `collection://2ad50704-f72a-808b-9243-000b43fb3b1e`. Props: `Name` (title), `Status` (Not started, In progress, On-hold, Archived/Dropped, Done), `Tags` (multi_select), `Created time`, `Last edited time`.
- Vault: `~/Obsidian/Odyssey`, folder `Fleeting Notes/Notes/` (65 files: 56 linked, 9 unlinked). Filename = note title. Frontmatter: `tags` (incl. `fleeting-note`, often `task`), `dateCreated` (`YYYY-MM-DDTHH:mm:ss`, no offset), `author`, `isDraft`, `status` (TaskNotes value), `source_url`, `Source: Notion`. Statuses defined in `.obsidian/plugins/tasknotes/data.json` → `customStatuses`. Vault is git-backed (obsidian-git auto backup).
- Manual workflow rules: `src/.agents/skills/notion/references/fleeting-notes-sync.md`, `sync-workflow-guidelines.md`.

## Requirements

### Restructure

1. Rename dir to `tools/pipedream/notion-integrations` (`git mv`; untracked `.env`, state, `node_modules` move with it). `package.json` name `notion-integrations`.
2. Layout: `shared/` (pipedream client + connect routes, proxy, lock, runner, dates, generic Notion client, Notion property codec, sqlite helper) and `modules/<name>/` (module code + tests). One server process, one port, one UI with a panel per module.
3. Module contract: `{ name, schema, create(ctx) → { sync({ guard, dryRun }), routes(router), status() } }`. Routes under `/api/<module>/…`; `/api/token`, `/api/accounts` stay shared.
4. Per-module lock, poll interval, `runOnStart`, `enabled`.
5. Config: one `integrations.config.json` (shared keys + `modules.<name>`), each module owns its `zod` schema. Existing env overrides keep working (map to `modules.notion-to-gcal`).
6. State: `data/<module>.db`. Move existing `sync-state.db*` to `data/notion-to-gcal.db*` (server stopped). No re-adoption needed.
7. notion-to-gcal behavior and tests unchanged.

### notion-to-fleeting-notes

8. **Link**: a note is linked only when frontmatter has `source_url` and `Source: Notion`. Match by normalized 32-hex page id (strip dashes, last 32 hex chars). Never match by title. Existing 56 linked notes are adopted on first run without duplicates.
9. **Two-way property sync**: config-driven mapping of Notion properties ↔ frontmatter keys (title ↔ filename, `Status` ↔ `status`, `Tags` ↔ `tags`). Unmapped properties/keys are ignored and preserved.
10. **Baselines**: per pair, store last-synced values from both sides. Per property: only Notion changed → write frontmatter; only Obsidian changed → write Notion; both → Obsidian wins, log `[conflict]`.
11. **Title**: Notion title change renames the file; file rename changes the Notion title. Target filename exists → error, skip. Filenames sanitized (`/ \ : * ? " < > |`).
12. **Status**: map via TaskNotes `customStatuses` read each run (Not started→`0-open/backlog`, In progress→`2-inProgress/in-progress`, On-hold→`1-onHold/on-hold`, Done and Archived/Dropped→`3-completed/done`); config overrides. Lossy Archived/Dropped must not flip to Done (only push when Obsidian value changed vs baseline).
13. **Tags**: Notion→Obsidian reuse existing vault tag (case-insensitive, flat or leaf segment) else `notion/<kebab>`. Obsidian→Notion strip `notion/`, match existing option case-insensitively, else pass through. Vault-only tags (`fleeting-note`, `task`, unmatched) never pushed. Apply per-tag add/remove deltas vs baseline, not whole-list overwrite.
14. **Create from Notion**: new `.md` in `Fleeting Notes/Notes/` with `tags` (`fleeting-note` + mapped), `dateCreated` (Notion `Created time`, local offset-free), `author`, `isDraft: true`, `status`, `source_url`, `Source: Notion`. Body: Notion page content converted to Markdown once if non-blank, else empty.
15. **Create from Obsidian**: file with `fleeting-note` tag and no link → new Notion row (`Name` = filename, mapped tags/status, default `Not started`), then write `source_url` + `Source: Notion` back immediately. Log that Notion `Created time` = push time.
16. **Bodies never synced** after creation; frontmatter rewrites preserve body, key order and unknown keys. Atomic file writes.
17. **Deletes**: Notion archived or file deleted → forget the pair only.
18. **Scheduling**: `enabled: true`, `runOnStart: true`, `pollIntervalMinutes: 360`. `maxCreatesPerRun: 25`. `POST /api/fleeting-notes/sync?dryRun=1` returns the plan without writing.
19. Vault path config `~/Obsidian/Odyssey` (`~` expanded), env override `ODYSSEY_VAULT_PATH`.

### Wiring and docs

20. Root `mise.toml`: alias `notion`, tasks `notion:dev`, `notion:test`.
21. `tools/herdr-plugins/mise.toml`: task `notion` (start detached if port 3100 free, log `$TMPDIR/notion-integrations.log`), `notion:stop` (SIGTERM, wait up to 15 s, then force kill), `notion:restart` (stop then start). `startup` depends on `langfuse`, `notion`. No new Herdr actions; `LANGFUSE_DIR` handling unchanged.
22. Update root `AGENTS.md`, `README.md`, tool `AGENTS.md` / `README.md`, `.env.example`, `.gitignore`.
23. Update `src/.agents/skills/notion/references/fleeting-notes-sync.md` and `notion/SKILL.md` row: workflow uses the tool's API (dry run → show plan → sync); mapping rules kept as the spec.

## Out of scope

- Syncing note bodies after creation.
- Propagating deletes.
- File watcher / real-time sync.
- Herdr actions for stop/restart; making Langfuse optional.
- Rewriting old OpenSpec change docs that reference the old path.
- Changing notion-to-gcal behavior.

## Acceptance

- `mise //notion:test` passes; notion-to-gcal sync after restructure gives the same summary as before and no duplicates.
- Herdr startup starts the server; `notion:stop` / `notion:restart` work.
- First fleeting-notes run adopts the 56 linked notes with no duplicates, creates Notion rows for unlinked notes (≤25/run) and writes links back.
- New Notion row → new `.md` within one run, with mapped frontmatter and body copied if non-blank.
- Changing status/tags/title on one side reaches the other on the next run; no echo across consecutive runs.
- Both sides changed → Obsidian value kept, `[conflict]` logged.
- Archived/Dropped in Notion not flipped to Done.
- Body of existing notes never modified.

## Risks

- Pipedream Notion connection may lack access to the Fleeting Notes DB. Share it with the integration first.
- Notion API version `2022-06-28` and inline database query — verify.
- Obsidian or obsidian-git writing a file during a run. Mitigated by atomic writes and baseline comparison.
- YAML round-trip may reformat frontmatter (quoting, list style) and cause diffs in the vault.
- Tag pass-through can create unwanted Notion options.
- Notion writes have no backup.

## Open Questions

- None.
