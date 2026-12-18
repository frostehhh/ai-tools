# AGENTS.md

Repo-specific instructions for `ai-tools`. User-wide conventions live in `src/AGENTS.md` and also apply. See `README.md` for the full layout.

## What this repo is

Shareable AI config (skills, Claude Code and opencode config, OpenSpec) under `src/`. The by-category skill view is generated junctions, so a careless edit or move can break other places.

## Rules

- Edit skills only in `src/.agents/skills/<name>`. `src/skills/<category>/` are generated junctions (gitignored). Never put real content there.
- `src/.claude/skills/<name>` are pointer files (git symlinks) into `src/.agents/skills`; don't replace them with real folders.
- After adding, removing or renaming a skill, or after a fresh clone, run `python tools/linkSkillsInternal/sync.py`.
- Skill category comes from `tools/linkSkillsInternal/categories.json` (explicit lists, then prefixes, default `general`). Skill names must not change.
- `openspec/config.yaml` and `openspec/schemas/` are manual copies of `src/openspec/`. `src/openspec/` is the source of truth. Edit there first, then copy the change to `openspec/` by hand (e.g. `cp -R`). Never copy `openspec/changes/` or `openspec/specs/` back to `src/`. Not linked, so `linkExternal` won't detect drift.
- Any link added, moved or removed: update `tools/linkExternal/links.jsonc`, then run `uv run tools/linkExternal/sync.py --check` to audit (needs `json5`; with plain `python`, run `pip install -r tools/linkExternal/requirements.txt` first). Do not run `mklink` by hand.

## Git and filesystem safety

- Do not run `git checkout` / `git switch` / `git stash` / `git clean` / `git reset --hard` with generated junctions present. Git follows them badly on Windows and can delete files through them.
- Delete a junction or symlink with `rm <link>` (Unix) or `rmdir <link>` (Windows). Never recursively delete a link: it can delete the target's contents.
- Symlinks need admin or developer mode. Junctions (directories only) do not.

## Tools

Each tool has its own README. Read it before changing the tool or its data file.

- `tools/linkSkillsInternal/README.md`: builds the generated skill junctions from `src/.agents/skills` and `categories.json`.
- `tools/linkExternal/README.md`: creates, repairs and audits every link in `links.jsonc`.
- `tools/herdr-plugins/`: local Herdr plugins (machine-specific).
- `tools/pipedream/notion-integrations/`: Notion integrations server (Google Calendar sync, Odyssey fleeting-notes sync). Run via `mise //notion:dev` / `:test`; Herdr starts it (`tools/herdr-plugins`: `mise run notion`, `notion:stop`, `notion:restart`).

Root `mise.toml` is a mise monorepo root. New mise projects: add to `[monorepo].config_roots` (and an alias if wanted).
