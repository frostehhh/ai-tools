# Notion integrations

Express app using Pipedream Connect. One server hosts integration modules; each has its own config section, schedule, lock, state DB, routes and tests. Repo-wide rules are in the root `AGENTS.md`. See `README.md` for behavior and config keys.

Modules:
- `notion-to-gcal`: two-way sync between the Notion Todos database and a dedicated "Notion Tasks" Google Calendar.
- `notion-to-fleeting-notes`: two-way property sync between the Notion Fleeting Notes database and `~/Obsidian/Odyssey/Fleeting Notes/Notes/`.

## Layout

| Path | Purpose |
|------|---------|
| `server.js` | Loads config, mounts shared + module routes, starts one runner per module, shutdown |
| `config.js` / `integrations.config.json` | Shared keys + `modules.<name>` (each module owns its `zod` schema/defaults), env overrides; committed config (no secrets) |
| `shared/pipedream.js` | Backend client + `/api/token`, `/api/accounts` |
| `shared/proxy.js` | Pipedream proxy client: accounts, timeout, retry |
| `shared/lock.js` / `shared/runner.js` | Run lock with stale detection; per-module run/guard/scheduler |
| `shared/notion.js` | Generic Notion REST client (query/get/create/update page, database, markdown), `pageId` normalizer |
| `shared/dates.js` / `shared/sqlite.js` / `shared/schema.js` | Zone-aware date helpers; SQLite open; shared zod helpers |
| `modules/index.js` | Module registry |
| `modules/<name>/index.js` | Module contract: `{ name, route, defaults, schema, create(ctx) → { ready, sync({ guard, dryRun }), onStart, onFinish, status(), routes(router), close() } }` |
| `modules/notion-to-gcal/` | `tasks.js` (Todos query/mapping), `calendar.js`, `mapping.js`, `reconcile.js` (pure `planActions`), `reminders.js`, `legacy.js`, `state.js`, `sync.js` |
| `modules/notion-to-fleeting-notes/` | `notes.js` (Notion row model), `frontmatter.js` (`yaml` Document codec), `vault.js` (scan, tag index, atomic writes, rename), `mapping.js` (status/tag/filename), `reconcile.js` (pure `planActions`, `diffPair`), `state.js`, `sync.js` |
| `**/test/*.test.js` | `node:test` suites next to the code they test |
| `data/<module>.db` | SQLite state per module (gitignored) |
| `scripts/proxy-spike.js` | Checks proxy supports PATCH/DELETE/syncToken |
| `public/index.html` | UI |
| `.env` / `.env.example` | Pipedream secrets and optional overrides. `.env` is gitignored. Never read it or commit it. |

Routes: shared `/api/token`, `/api/accounts`, `/api/modules`; per module `/api/<route>/sync[?dryRun=1]`, `/api/<route>/sync-status`, plus module routes (`notion-to-gcal` → `/api/gcal/*`, `notion-to-fleeting-notes` → `/api/fleeting-notes/*`).

## Run

```bash
npm install
npm run dev              # default port 3000
PORT=3001 npm run dev    # if 3000 is taken
```

Herdr starts it detached on port 3100 (`tools/herdr-plugins`: `mise run notion`, `notion:stop`, `notion:restart`; log `$TMPDIR/notion-integrations.log`). Port 3000 is often used by another Next.js app or Langfuse on this machine. If `/api/*` returns a Next.js 404, you are hitting the wrong server.

## Environment

- Config file first (`integrations.config.json`), env overrides second, validated by `zod`. Add any new override to `.env.example` and to `ENV` in `config.js`.
- Project `proj_Das5blo`, environment `development`. The free plan has no production access.
- Required env: `PIPEDREAM_CLIENT_ID`, `PIPEDREAM_CLIENT_SECRET`, `PIPEDREAM_PROJECT_ID`, `PIPEDREAM_ENVIRONMENT`.

## Pipedream SDK quirks

The installed `@pipedream/sdk` is v1.8.x, older than the current docs. Do not copy examples from the docs unchanged.

- Use `createBackendClient({ credentials: { clientId, clientSecret }, projectId, environment })`.
- Methods are flat: `createConnectToken`, `getAccounts`, `makeProxyRequest`. Params and responses are snake_case.
- `makeProxyRequest({ searchParams: { external_user_id, account_id } }, { url, options: { method, headers, body } })`; `body` is a JSON string.
- Non-2xx responses throw `Error("HTTP error! status: <code>, ...")`; the status is only in the message (`proxy.js` extracts it). No timeout or abort signal, so timeouts are a `Promise.race`.
- Check `node_modules/@pipedream/sdk/dist/server.d.ts` before changing SDK calls.

## Invariants

- Poll interval, `enabled`, `runOnStart` are per module; stale-lock timeout and HTTP limits are shared config. Runs of one module never overlap.
- State lives in `data/<module>.db` (SQLite), saved in one transaction after each action.
- Retries by method: `GET`/`PATCH`/`DELETE`/read-only `POST` on timeout, 429, 5xx; creating `POST` on 429 only.
- New module: add `modules/<name>/` with the contract above, register in `modules/index.js`, add a UI panel.

### notion-to-gcal
- Baselines are normalized: dates `YYYY-MM-DD`, datetimes UTC ISO.
- Only `/api/gcal/cleanup-legacy` touches the `primary` calendar.
- Notion wins conflicts. `patchEvent` never sends `reminders`.

### notion-to-fleeting-notes
- Link signal is `source_url` + `Source: Notion` only, matched by normalized page id. Never match by title.
- Only title (filename), `status`, `tags` sync. Note bodies are written once on create, never again. Other frontmatter keys are preserved.
- Frontmatter edits go through `frontmatter.js` (`yaml` Document API, in-place changes); a file is rewritten only when a mapped value changes. Writes are atomic (dot-prefixed temp file + rename).
- Per-side baselines; Obsidian wins conflicts; tag changes are applied as deltas. First sight of a linked pair adopts it with no writes.
- Deletes only unlink. Creates are capped by `maxCreatesPerRun`.
- Tests use a temp vault (`test/helpers.js`) and an in-memory Notion fake (`test/fake-notion.js`); never point tests at the real vault.

## Testing

```bash
npm test
node scripts/proxy-spike.js [throwawayNotionPageId]
curl -s localhost:3100/api/gcal/sync-status
curl -s -X POST localhost:3100/api/gcal/sync
curl -s -X POST localhost:3100/api/gcal/cleanup-legacy -H 'Content-Type: application/json' -d '{}'
curl -s -X POST 'localhost:3100/api/fleeting-notes/sync?dryRun=1' | jq .counts
curl -s localhost:3100/api/fleeting-notes/schema
```
