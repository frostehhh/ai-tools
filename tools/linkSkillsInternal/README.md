# linkSkillsInternal

From the skills source of truth in `src/.agents/skills` and `categories.json`, builds the generated categorized skill junctions outputted in `src/skills`.

## Why

Skills are edited in one place only: `src/.agents/skills/<name>`. opencode reads them grouped by category (each config lists `src/skills/<category>` in `skills`), and the grouped view is easier for humans to browse. The script generates it as directory links. Nothing is copied, so edits to a skill show up everywhere at once.

```mermaid
flowchart LR
  A["src/.agents/skills/&lt;name&gt;<br/>source of truth"] --> S(["sync.py"])
  M["categories.json"] --> S
  S --> C["src/skills/&lt;category&gt;/&lt;name&gt;"]
```

## Usage

```bash
python tools/linkSkillsInternal/sync.py
```

Run it:
- after a fresh clone (`src/skills` is gitignored and starts empty)
- after adding, removing or renaming a skill in `src/.agents/skills`
- after editing `categories.json`

## What it does

1. Reads every entry in `src/.agents/skills`.
   - A folder is used as is.
   - A plain file is a pointer: a git symlink checked out with `core.symlinks=false`. Its content is the target directory. If the target doesn't exist, the entry is skipped with a warning.
2. Deletes the existing links under `src/skills/<category>/`, then creates one link per skill. Real files and folders are never deleted, only reported. Empty category folders are removed.

## categories.json

```json
{
  "default": "general",
  "prefixes": {},
  "categories": { "frontend": ["angular-developer"] }
}
```

A skill's category is the first match of:
1. an explicit name in `categories`
2. the longest matching prefix in `prefixes`
3. `default`

Categories only affect the folder under `src/skills/`. They don't change the skill name.

## Cross-platform notes

- **macOS / Linux**: Uses symbolic links.
- **Windows**: Uses directory junctions (no admin needed).

## Notes

- **Only links are rebuilt.** Never put real content in `src/skills/*`. Edit `src/.agents/skills` instead.
- **Gitignored output.** Git can't track junctions on Windows, so `src/skills/*` is in `.gitignore`.
- **opencode.** `src/.opencode/opencode.jsonc` lists `src/skills/general` and `src/skills/frontend`; renaming a category means updating those paths.
