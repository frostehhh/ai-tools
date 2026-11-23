# Notion ↔ Google Calendar sync

Express app using Pipedream Connect for a two-way sync between a Notion database and a dedicated "Notion Tasks" Google Calendar. Repo-wide rules are in the root `AGENTS.md`. See `README.md` for behavior and config keys.

## Layout

| File | Purpose |
|------|---------|
| `server.js` | Routes, scheduler, lock wiring, shutdown |
| `config.js` / `sync.config.json` | Defaults, env overrides, `zod` schema; committed config (no secrets) |
| `proxy.js` | Pipedream proxy client: accounts, timeout, retry |
| `lock.js` | Run lock with stale detection |
| `reminders.js` | Presets, minutes, per-tag resolution |
| `dates.js` | Zone-aware date helpers |
| `mapping.js` | Notion ↔ Calendar field mapping and comparison |
| `notion.js` / `calendar.js` | Provider clients (query/get/update, calendar CRUD, `syncToken` listing) |
| `reconcile.js` | Pure `planActions` |
| `state.js` | `sync-state.db` store (`better-sqlite3`), transactional saves, one-time JSON import |
| `sync.js` | One run: fetch, plan, execute, save |
| `legacy.js` | Old `primary`-calendar entries |
| `scripts/proxy-spike.js` | Checks proxy supports PATCH/DELETE/syncToken |
| `test/*.test.js` | `node:test` suites |
| `public/index.html` | UI |
| `.env` / `.env.example` | Pipedream secrets and optional overrides. `.env` is gitignored. Never read it or commit it. |

## Run

```bash
npm install
npm run dev              # default port 3000
PORT=3001 npm run dev    # if 3000 is taken
```

Port 3000 is often used by another Next.js app on this machine. If `/api/*` returns a Next.js 404, you are hitting the wrong server.

## Environment

- Config file first (`sync.config.json`), env overrides second, validated by `zod`. Add any new override to `.env.example`.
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

- Poll interval, stale-lock timeout, and HTTP limits come from config. Runs never overlap.
- State lives in `sync-state.db` (SQLite), saved in one transaction after each action.
- Baselines are normalized: dates `YYYY-MM-DD`, datetimes UTC ISO.
- Retries by method: `GET`/`PATCH`/`DELETE`/read-only `POST` on timeout, 429, 5xx; creating `POST` on 429 only.
- Only `/api/cleanup-legacy` touches the `primary` calendar.
- Notion wins conflicts. `patchEvent` never sends `reminders`.

## Testing

```bash
npm test
node scripts/proxy-spike.js [throwawayNotionPageId]
curl -s localhost:3000/api/sync-status
curl -s -X POST localhost:3000/api/sync
curl -s -X POST localhost:3000/api/cleanup-legacy -H 'Content-Type: application/json' -d '{}'
```
