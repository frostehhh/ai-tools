---
name: git-structure-commits
description: Restructure uncommitted changes or unpushed local commits into clean, logical, atomic commits (split, squash, reorder, reword) with a tree-equality check and a backup ref when rewriting history. Use when user asks to split changes into commits, organize/clean up/restructure commits, rewrite local history before pushing, or "commit this in logical chunks".
tags:
  - git
---

# Git Structure Commits

Turn a messy diff or messy local history into a reviewable sequence of atomic commits. Final tree must be byte-identical to the starting tree.

## Rules

- Never rewrite pushed commits. If the range has commits on the upstream (`git branch -r --contains <sha>`), stop and tell the user.
- Abort if range contains merge commits.
- Non-interactive git only (no `git add -p`, `rebase -i`, editors). Use patch files + `git apply --cached`. See [REFERENCE.md](REFERENCE.md).
- Avoid `git stash`, `git checkout`, `git clean`, `git reset --hard`. Only `git reset --soft` / `--mixed`.
- Always show plan table, end turn, wait for user's reply approving it before creating commits.
- Backup branch only when existing commits get rewritten (flatten, or amend beyond HEAD-only reword). Never for uncommitted-only work, rejected plans, or no-op plans.

## Workflow

### 1. Inspect

```bash
git status --short
git log --oneline -20          # learn message style
git log @{u}..HEAD --oneline   # unpushed commits (if rewriting history)
```

Message style: infer from `git log` (Conventional Commits? scopes used? casing? length?). Match it.

### 2. Snapshot

```bash
START=$(git rev-parse HEAD)
TMPIDX=$(mktemp); cp "$(git rev-parse --git-path index)" "$TMPIDX"
GIT_INDEX_FILE="$TMPIDX" git add -A
TARGET_TREE=$(GIT_INDEX_FILE="$TMPIDX" git write-tree)   # tree incl. worktree changes
rm "$TMPIDX"
```

If user excluded some files from restructuring, exclude them from snapshot too (`git add -A -- . ':!path'`).

Shell vars don't persist across tool calls: note `START` and `TARGET_TREE` values and reuse them literally.

### 3. Plan

Uncommitted only: read `git diff HEAD` + untracked files (`git ls-files -o --exclude-standard`).
Existing commits: read `git diff <base>` (commits + worktree vs base; base = oldest commit to rewrite's parent, e.g. `@{u}`) + untracked files. Don't flatten yet.

Group into commits by intent: one logical change each, each commit ideally builds. Order: refactors/deps → features → tests → docs.

Show plan as markdown table in chat output first, with these exact columns. Number commits 1..N in commit order. Body column: commit message body, or description of changes if commit has no body. List files/hunks in it.

```md
| # | Commit title | Commit message body / description of changes |
|---|--------------|----------------------------------------------|
| 1 | refactor(auth): extract token parser | Move parsing to `src/auth/token.ts` (new); `src/auth/login.ts` hunks 1-2 |
| 2 | feat(auth): add refresh flow | Refresh expired tokens on 401; `src/auth/login.ts` hunk 3 |
```

If plan matches existing history exactly, say so and stop.

Approval = plain-text turn, not a tool call:
- Table must be the final reply text of the turn. End with: `Reply "ok" to execute, or describe changes.` Then stop.
- No question/ask-user tool for plan approval (overrides any global "use question tool" rule; tool UI hides the table).
- No tool calls after table in same turn.
- User's next message = approval or adjustments. Don't execute until explicit approval.
- If user adjusts, show full updated table, end turn again.

### 4. Backup + flatten (existing commits only, after approval)

Skip for uncommitted-only. HEAD-only reword: `git commit --amend -m "<msg>"`, no backup (old SHA = `START`).

```bash
TS=$(date +%Y%m%d-%H%M%S)
git branch backup/structure-$TS
git reset --mixed <base>
```

All changes now uncommitted; same flow as uncommitted case from here.

### 5. Execute

Per planned commit:
- Whole files: `git add -- <paths>`
- Partial files: build patch, `git apply --cached` (REFERENCE.md)
- `git diff --cached --stat` sanity check, then `git commit -m "<msg>"`

### 6. Verify

```bash
git diff --stat $TARGET_TREE HEAD   # must be empty
git status --short                   # only intentionally excluded files left
git log --oneline <base>..HEAD       # base = START if uncommitted-only
```

If diff non-empty: commit remaining pieces or fix. To fully undo (worktree untouched):
- Uncommitted-only: `git reset --mixed $START`
- With backup: `git reset --mixed backup/structure-$TS`

### 7. Report

Show new log.
- Backup created: mention branch name; suggest `git branch -D backup/structure-$TS` once user is happy.
- No backup: mention undo point `START` SHA.
