# Fleeting Notes Sync

Parent page: **Fleeting Notes** — https://app.notion.com/p/Fleeting-Notes-2b650704f72a80ee9273c857fe94af2f
Inline database: https://app.notion.com/p/2ad50704f72a8016a2a4e8992409a6ee
Data source: `collection://2ad50704-f72a-808b-9243-000b43fb3b1e`

The sync is automated by the `notion-to-fleeting-notes` module of the `notion-integrations` tool (`tools/pipedream/notion-integrations/` in the ai-tools repo). It runs at server startup (Herdr boot) and every 6 hours. This doc is the workflow for an on-demand sync plus the mapping spec the tool implements.

## What this syncs

Two fleeting-note inboxes: the Odyssey vault's `Fleeting Notes/Notes/` folder (notes tagged `fleeting-note`) and the Notion Fleeting Notes database. A note is **linked** only when its Obsidian file carries **both** `source_url` and `Source: Notion` in frontmatter. Never fuzzy-match by title, even when two entries look alike.

- Title (filename) ↔ `Name`, `status` ↔ `Status`, `tags` ↔ `Tags` sync both ways. Both sides changed the same property → Obsidian wins.
- Notion row without a note → new note (body copied once if non-blank). Vault note without a link → new Notion row, link written back.
- Bodies are never synced after creation. Deletes only unlink.

## Core workflow (on demand)

1. Check the server: `curl -sf localhost:3100/api/fleeting-notes/sync-status`. If it is down: `cd tools/herdr-plugins && mise run notion` (ai-tools repo), wait a few seconds.
2. Dry run: `curl -s -X POST 'localhost:3100/api/fleeting-notes/sync?dryRun=1'`. Show the user `counts` and the grouped `actions` compactly: new notes (`createFile`), new Notion rows (`createRow`), property changes (`sync` → `changes`), and `orphan` / `duplicateLink` items. For 25+ same-type items show a few samples plus counts.
3. Ask one explicit question (proceed / adjust mapping in `integrations.config.json` / cancel). Never proceed on an assumed yes.
4. On confirmation: `curl -s -X POST localhost:3100/api/fleeting-notes/sync` and report the summary (`adopted`, `pulled`, `pushed`, `renamed`, `createdFiles`, `createdRows`, `conflicts`, `errors`).
5. Mapping changes (aliases, status overrides) go in `modules.notion-to-fleeting-notes` of `integrations.config.json`, then `cd tools/herdr-plugins && mise run notion:restart`.

If the API is unreachable or Pipedream auth fails, report it; do not fall back to hand-editing notes and pages.

## Notion schema

```sql
CREATE TABLE "collection://2ad50704-f72a-808b-9243-000b43fb3b1e" (
  url TEXT UNIQUE,
  "Created time" TEXT NOT NULL, -- auto-set by Notion, NOT settable via the API
  "Last edited time" TEXT NOT NULL,
  "Name" TEXT,             -- title; the fleeting note/question itself
  "Status" TEXT,           -- one of ["Not started","In progress","On-hold","Archived/Dropped","Done"]
  "Tags" TEXT              -- multi_select
)
```

Live schema: `curl -s localhost:3100/api/fleeting-notes/schema`.

## Obsidian side

Folder: `Fleeting Notes/Notes/`, one file per note, filename = the note text (`/` and `:` replaced by `-`).

Notes created by the tool:
```yaml
tags:
  - fleeting-note
  - task
  - <mapped tags>
dateCreated: 2026-09-13T02:29:44   # Notion Created time, local, no offset
author: <config or most common author in folder>
isDraft: true
status: <mapped TaskNotes value>
source_url: https://app.notion.com/p/<page-id>
Source: Notion
```

## Status mapping (Notion ↔ TaskNotes)

TaskNotes values come from `.obsidian/plugins/tasknotes/data.json` → `customStatuses` (read each run; `status` frontmatter key).

| Notion | → vault | vault value | → Notion |
|---|---|---|---|
| Not started | `0-open/backlog` | `0-open/none`, `0-open/backlog`, `0-open/pending` | Not started |
| In progress | `2-inProgress/in-progress` | `1-onHold/blocked`, `1-onHold/on-hold` | On-hold |
| On-hold | `1-onHold/on-hold` | `2-inProgress/in-progress` | In progress |
| Done, Archived/Dropped | `3-completed/done` | `3-completed/done` | Done |

Reverse lookup uses the full value, then the prefix before `/`. Missing vault `status` is never pushed. Each side keeps its own baseline, so Archived/Dropped is not flipped to Done unless the vault status changes. Overrides: `statusMap.toObsidian` / `statusMap.toNotion`.

## Tag mapping

Only added/removed tags since the last sync are applied.

- **Notion → Obsidian:** `tagAliases` first; else reuse an existing vault tag whose kebab-case name or last segment matches (e.g. `Psychology` → `psychology`, `Religion` → `notion/religion`); else `notion/<kebab>`.
- **Obsidian → Notion:** `fleeting-note` and `task` are never pushed; reverse `tagAliases`; strip a leading `notion/`; match an existing option by full name, last segment, then first segment (`philosophy/ethics` → `Philosophy`); else pass through (Notion creates the option; commas stripped).

## Caveats

- Notion `Created time` of a row pushed from the vault is the push time, not the note's `dateCreated` (API limitation).
- Renaming a Notion row renames the vault file; Obsidian wikilinks to it are not updated.
- Already-linked notes are adopted silently on the tool's first run; existing differences stay until one side changes.
