# linkExternal

As this repository is used as a source of truth for skills, agent configuration, etc., this tool is for linking specified files and configs to external directories, projects and/or repositories. creates, repairs and audits every link in `links.jsonc`, where the links are specified. 

## Why

`src/` is the canonical AI config, and consumers read it through links. Doing that by hand with `mklink` drifts and breaks silently. `links.jsonc` is the single map; this script makes the filesystem match it.

```mermaid
flowchart LR
  L["links.jsonc<br/>vars + groups"] --> S(["sync.py"])
  S -->|create / repair| FS["links or copies on disk"]
  S -->|--check| R["report + exit code"]
```

## Configuring `links.jsonc`

`links.jsonc` lives next to the script. For a fresh setup, copy `links.example.jsonc` over it and customize it for your machine. It may contain line (`//`) and block comments, and `links.example.jsonc` documents every field inline. Keep the mode line `// -*- mode: jsonc -*-` as its first line so editors treat it as [JSONC](https://jsonc.org). The file is read with the [`json5`](https://pypi.org/project/json5/) package, which is a superset of JSONC (it also accepts trailing commas and unquoted keys). Write standard JSONC, with block comments that do not nest and no trailing commas, so editors and other tools can still read it:

```bash
cp tools/linkExternal/links.example.jsonc tools/linkExternal/links.jsonc
```

### Variables

The `vars` object defines reusable path fragments. `${var}` expands in both `link` and `target` values.

| Variable | Description |
|---|---|
| `${self}` | The repo root |
| `${home}` | Your home directory (`~` on Unix, `%USERPROFILE%` on Windows) |

You can add your own variables and nest them:

```json
{
  "vars": {
    "repo": "${self}",
    "src": "${repo}/src",
    "nvim": "${home}/.config/nvim"
  }
}
```

### Entries

Each entry under `groups.<name>.links` describes one link or copy:

```json
{
  "link": "${home}/.config/opencode/skills",
  "target": "${repo}/src/skills",
  "method": "link",
  "scope": "folder",
  "linkType": "symlink"
}
```

| Field | Required | Values | Default | Applies to |
|---|---|---|---|---|
| `link` | Yes | path | | all |
| `target` | Yes | path | | all |
| `method` | No | `link`, `copy` | `link` | all |
| `scope` | No | `folder`, `items` | `folder` | all |
| `linkType` | No | `symlink`, `junction` | `symlink` | `method: "link"` only |
| `include` | No | glob list | `["*"]` | `scope: "items"` only |
| `exclude` | No | glob list | `[]` | `scope: "items"` only |

`method` and `scope` are independent:

| `method` | `scope` | Result |
|---|---|---|
| `link` | `folder` | `link` is one symlink or junction to `target` |
| `link` | `items` | `link` stays a real folder; each matching child of `target` is linked into it |
| `copy` | `folder` | `link` becomes a real copy of `target` |
| `copy` | `items` | `link` stays a real folder; each matching child of `target` is copied into it |

- **`method`** is what is made at `link`: a link, or a real copy.
- **`scope`** is the unit: `link` itself, or each child of `target` matching `include` and not `exclude`.
- **`linkType`** is how a link is physically made: `symlink`, or a Windows `junction` (directories only, no admin needed; falls back to symlink on macOS and Linux). It does nothing for `copy`.
- With `scope: "items"`, list `include` names explicitly. The default `["*"]` takes everything in `target`.

### Copy

Use `copy` where a link would break, for example a repo that other people clone. The copy is one-way: the source in this repo is truth, and re-running overwrites differing files and removes files that only exist in the copy. `.DS_Store` is ignored. Edit the source, not the copy.

```json
{
  "link": "${home}/Obsidian/some-template/.agents/skills",
  "target": "${src}/.agents/skills",
  "method": "copy",
  "scope": "items",
  "include": ["defuddle", "json-canvas"],
  "exclude": [".DS_Store"]
}
```

### Legacy keys

`type` (now `linkType`) and `mode` (`link` becomes `method: "link"` with `scope: "folder"`; `perFile` becomes `scope: "items"`) are still read, with a deprecation warning.

### Example: full `links.jsonc`

```json
{
  "vars": {
    "repo": "${self}",
    "src": "${repo}/src",
    "home": "${home}"
  },
  "groups": {
    "opencode": {
      "links": [
        { "link": "${home}/.config/opencode/skills", "target": "${src}/skills", "linkType": "symlink" }
      ]
    }
  }
}
```

## Usage

The only dependency is `json5`, declared in the script's header and in `requirements.txt`. Easiest is [`uv`](https://docs.astral.sh/uv/), which fetches it on demand:

```bash
uv run tools/linkExternal/sync.py --check
```

With plain `python`, install it once (`pip install -r tools/linkExternal/requirements.txt`). Without it the script exits with an error message that says so. The examples below use `python`; prefix with `uv run` instead if you prefer.

```bash
python tools/linkExternal/sync.py              # create missing / fix wrong links, refresh copies
python tools/linkExternal/sync.py --check      # audit only (links and copy drift), exit 1 if anything is off
python tools/linkExternal/sync.py --group <name>   # one or more groups (names from links.jsonc)
python tools/linkExternal/sync.py --dry-run    # preview without changing anything
python tools/linkExternal/sync.py --config <path>  # use another links file
```

On Windows, symlinks need an **elevated shell or Windows Developer Mode**. Junctions (directories only) do not.

## What it does per link (`method: "link"`)

| State on disk | Action |
|---|---|
| link missing | create it (parent folders too) |
| link with the wrong target | remove the link only, recreate it |
| empty real folder in the way | remove the empty folder, create the link |
| non-empty real folder or file in the way | warning, left alone (counts as not ok) |
| target missing | warning, skipped (counts as not ok) |
| correct link | nothing |

It never recurses into a link and never deletes link targets. Links that exist but are not declared in `links.jsonc` are ignored.

## What it does per copy (`method: "copy"`)

| State on disk | Action |
|---|---|
| destination missing | copy it |
| destination identical (same files and SHA-256) | nothing |
| files differ, missing or extra | report `drift`, then overwrite changed files and remove extras |
| symlink or junction in the way | warning, left alone (counts as not ok) |
| target missing | warning, skipped (counts as not ok) |

It only touches files inside the destination. `--check` and `--dry-run` change nothing.

Add, move or remove a link or copy by editing `links.jsonc`, then re-run the script.

## Cross-platform notes

- **macOS / Linux**: Uses symbolic links for everything.
- **Windows**: Uses directory junctions when `linkType: "junction"` is specified (no admin needed). File symlinks and directory symlinks with `linkType: "symlink"` require admin or Developer Mode.

## Out of scope

- Skill junctions inside `src` (`src/skills/<category>/`) belong to `tools/linkSkillsInternal/sync.py`.
