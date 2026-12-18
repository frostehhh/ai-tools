---
date: 2026-12-19T02:23:29+08:00
git_commit: cd9b8d703d6dd6a05590a93cb8b7bbeb9edfa753
branch: main
repository: ai-tools
---

# Notion Integrations Implementation Plan

## Overview

Rename `tools/pipedream/notion-to-google-calendar` → `tools/pipedream/notion-integrations`, split shared code from a `notion-to-gcal` module, and add a `notion-to-fleeting-notes` module that two-way syncs properties between the Notion Fleeting Notes database and the Odyssey vault's `Fleeting Notes/Notes/`. Update mise/Herdr wiring (incl. `notion:stop` / `notion:restart`), docs, and the `notion` skill's fleeting-notes reference.

All tool paths below are relative to `tools/pipedream/notion-integrations/` (`<tool>/`) unless they start with `tools/`, `src/`, or `~`.

All design questions in `design.md` are resolved; this plan follows them.

## Current State Analysis

Flat single-integration Express app; everything wired in `server.js`. Started detached by Herdr on port 3100. Fleeting notes synced manually by an agent following the `notion` skill.

### Key Discoveries:
- cwd-relative paths: `server.js:17` `express.static('public')`, `state.js:5` `path.resolve('sync-state.db')`, `import 'dotenv/config'` (`.env` from cwd). All run paths use the tool root as cwd (`package.json` `dev`, tool `mise.toml`, herdr `dir`).
- `config.js:5` resolves `sync.config.json` via `import.meta.url` (moves with the file).
- Tests import `../x.js`; `node --test` from the tool root discovers `**/test/**/*.test.js`. No tests for `sync.js`, `calendar.js`, `server.js`.
- `dates.js` is used by `mapping.js`, `notion.js`, `sync.js`; `reminders.js` by `config.js`, `sync.js`, `server.js`.
- `scripts/proxy-spike.js` imports `../config.js`, `../proxy.js`.
- UI (`public/index.html`) calls `/api/token`, `/api/accounts`, `/api/sync-status` (5 s poll), `/api/sync`, `/api/notion-to-google-calendar`, `/api/cleanup-legacy`, `/api/reapply-reminders`.
- Vault (`~/Obsidian/Odyssey`, 1604 `.md` files): `Fleeting Notes/Notes/` has 65 notes, 56 linked (`source_url` `app.notion.com/<id>` ×47, `/p/<id>` ×9, all with `Source: Notion`). Block tag lists indented 2 spaces; `dateCreated` offset-free; 17 notes without `status`; 28 filenames contain `?`; 10 lack a final newline; one has a `related::` key.
- TaskNotes `customStatuses` values: `0-open/none`, `0-open/backlog`, `0-open/pending`, `1-onHold/blocked`, `1-onHold/on-hold`, `2-inProgress/in-progress`, `3-completed/done` (`.obsidian/plugins/tasknotes/data.json`).
- Notion API `2022-06-28` works on the single-source inline database `2ad50704f72a8016a2a4e8992409a6ee`. Unknown `status` names → 400; unknown `multi_select` names auto-create; option names cannot contain commas. `GET /v1/pages/{id}/markdown?markdown_version=v2` returns page Markdown.
- `yaml` v2 `parseDocument` keeps key order/comments/quoting; core schema keeps `2026-02-22T23:08:46` as a string; `toString({ lineWidth: 0 })` with default `indentSeq: true` matches vault formatting.

## Desired End State

- `mise //notion:test` green; `mise //notion:dev` serves both modules.
- Herdr boot starts the server; `mise run notion:stop` / `notion:restart` (from `tools/herdr-plugins`) work.
- Calendar sync unchanged, state reused from `data/notion-to-gcal.db`.
- Fleeting notes: first run adopts 56 linked notes silently, creates Notion rows for the 9 unlinked notes and links them; later edits to title/status/tags on either side propagate; new Notion rows appear as notes; runs every 6 h + on demand; `?dryRun=1` preview.

Verify: tests, a dry run against the real vault, a real run, then a scripted edit round-trip (Phase 4 manual steps).

## What We're NOT Doing

- Body sync after creation, delete propagation, file watching.
- Herdr actions for stop/restart; `LANGFUSE_DIR` changes.
- Calendar sync behavior changes (only route prefix + file moves).
- Notion API version / SDK upgrades.
- Editing `openspec/changes/notion-gcal-two-way-sync/*` or other historical docs.

## Implementation Approach

Phase 1 is a pure move/refactor of the existing tool behind the module contract, plus all path/wiring updates so the renamed tool runs from Herdr immediately. Phase 2 adds the fleeting-notes module end to end in read-only form (scan, pair, adopt, dry run, UI panel), which proves Notion access and vault parsing before anything is written. Phase 3 adds property sync on paired notes. Phase 4 adds creates in both directions. Phase 5 updates the skill doc and tool docs.

---

## Phase 1: Rename and restructure (calendar sync unchanged)

### Overview
Move the tool, introduce `shared/` + `modules/notion-to-gcal/`, a per-module runner, a module-aware config, prefixed routes, `data/` state, and new mise/Herdr tasks.

### Changes Required:

- [x] 1.1 Stop server, move directory and state

```sh
kill -TERM $(lsof -ti tcp:3100 -sTCP:LISTEN) 2>/dev/null; sleep 11
git mv tools/pipedream/notion-to-google-calendar tools/pipedream/notion-integrations
cd tools/pipedream/notion-integrations
mkdir -p data
for f in sync-state.db sync-state.db-wal sync-state.db-shm; do [ -e "$f" ] && mv "$f" "data/${f/sync-state/notion-to-gcal}"; done
mv sync-state.json.migrated data/ 2>/dev/null || true
```

Untracked `.env`, `node_modules`, state move with the directory (`git mv` renames on disk). Verify `ls -a` afterwards.

- [x] 1.2 File moves

```sh
mkdir -p shared/test modules/notion-to-gcal/test
git mv proxy.js lock.js dates.js shared/
git mv test/proxy.test.js test/lock.test.js test/dates.test.js shared/test/
git mv calendar.js mapping.js reconcile.js reminders.js legacy.js state.js sync.js modules/notion-to-gcal/
git mv notion.js modules/notion-to-gcal/tasks.js
git mv test/mapping.test.js test/reconcile.test.js test/reminders.test.js test/legacy.test.js test/state.test.js modules/notion-to-gcal/test/
git mv test/notion.test.js modules/notion-to-gcal/test/tasks.test.js
git mv sync.config.json integrations.config.json
# test/config.test.js stays at tool root test/
```

Fix imports: in `modules/notion-to-gcal/*.js` `./dates.js` → `../../shared/dates.js`; `tasks.js` keeps its exports (`buildFilter`, `toTask`, `createNotion` → rename `createTasks`). Module tests: `../config.js` → `../config.js` (module config, see 1.4), `../notion.js` → `../tasks.js`.

- [x] 1.3 `shared/sqlite.js` and `shared/notion.js`

**File**: `shared/sqlite.js` (new)

```js
import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';

export function openDb(file, schemaSql) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    const db = new Database(file);
    db.pragma('journal_mode = WAL');
    db.exec(schemaSql);
    return db;
  } catch (err) {
    if (err.code === 'SQLITE_NOTADB' || err.code === 'SQLITE_CORRUPT') {
      throw new Error(`${file} is not a valid SQLite database. Fix or delete it (entries are re-adopted on the next run).`);
    }
    throw err;
  }
}
```

`modules/notion-to-gcal/state.js`: replace the inline `new Database` / pragma / try-catch with `openDb(file, SCHEMA)`; `createStore(file)` now requires `file` (no cwd default).

**File**: `shared/notion.js` (new) — generic Notion REST client used by both modules (gcal `tasks.js` switches its raw `call()` URLs to these).

```js
export const BASE = 'https://api.notion.com/v1';
export const pageId = (s) => s?.replace(/-/g, '').match(/[0-9a-f]{32}/gi)?.at(-1)?.toLowerCase() ?? null;

export function createNotion(proxy) {
  const call = (url, opts) => proxy.request('notion', url, opts);
  return {
    async queryDatabase(databaseId, body = {}) {
      const out = [];
      let cursor;
      do {
        const r = await call(`${BASE}/databases/${databaseId}/query`, {
          method: 'POST', idempotent: true, body: { page_size: 100, ...body, ...(cursor && { start_cursor: cursor }) },
        });
        out.push(...(r.results ?? []));
        cursor = r.has_more ? r.next_cursor : undefined;
      } while (cursor);
      return out;
    },
    getDatabase: (id) => call(`${BASE}/databases/${id}`),
    getPage: (id) => call(`${BASE}/pages/${id}`),
    updatePage: (id, properties) => call(`${BASE}/pages/${id}`, { method: 'PATCH', body: { properties } }),
    createPage: (databaseId, properties) => call(`${BASE}/pages`, { method: 'POST', body: { parent: { database_id: databaseId }, properties } }),
    async getMarkdown(id) {
      const r = await call(`${BASE}/pages/${id}/markdown?markdown_version=v2`);
      return r?.markdown ?? '';
    },
  };
}
```

**File**: `modules/notion-to-gcal/tasks.js` — `createTasks(notion, cfg)` uses `notion.queryDatabase(cfg.notion.databaseId, { filter })`, `notion.getPage`, `notion.updatePage`; `buildFilter`/`toTask` unchanged.

- [x] 1.4 Config split

**File**: `modules/notion-to-gcal/config.js` (new) — move gcal-specific `DEFAULTS` + schema pieces out of root `config.js`.

```js
import { z } from 'zod';
import { presetErrors } from './reminders.js';

export const defaults = {
  enabled: true,
  pollIntervalMinutes: 30,
  runOnStart: true,
  notion: { databaseId: '', titleProperty: 'Name', dateProperty: 'Due', statusProperty: 'Status', statusPropertyType: 'status',
    tagsProperty: 'Tags', durationProperty: 'Duration Minutes', statuses: ['Pending', 'In progress', 'On-hold'],
    droppedStatus: 'Archived/Dropped', lookbackDays: 0 },
  calendar: { name: 'Notion Tasks', defaultDurationMinutes: 60 },
  reminders: { default: { allDay: 'standard', timed: 'standard' }, byTag: {}, presets: {} },
  twoWay: { enabled: true, onEventDeleted: 'markDropped' },
};

export const schema = z.object({
  enabled: z.boolean(),
  pollIntervalMinutes: interval,          // moved from root
  runOnStart: z.boolean(),
  notion: /* unchanged notion object */,
  calendar: /* unchanged */,
  reminders: /* unchanged */,
  twoWay: /* unchanged */,
}).strict().superRefine((cfg, ctx) => {
  for (const message of presetErrors(cfg.reminders)) ctx.addIssue({ code: 'custom', path: ['reminders'], message });
});
```

**File**: `config.js` (root) — shared keys + module registry; `FILE` → `integrations.config.json`.

```diff
-const FILE = new URL('./sync.config.json', import.meta.url);
+const FILE = new URL('./integrations.config.json', import.meta.url);
+import { MODULES } from './modules/index.js';

 export const DEFAULTS = {
-  pollIntervalMinutes: 30,
-  runOnStart: true,
   staleLockMinutes: 15,
   timeZone: 'Asia/Manila',
   pipedream: { userId: 'demo-user-1' },
   http: { timeoutSeconds: 30, maxRetries: 3 },
-  notion: { ... }, calendar: { ... }, reminders: { ... }, twoWay: { ... },
+  modules: Object.fromEntries(MODULES.map((m) => [m.name, m.defaults])),
 };

 export const Schema = z.object({
-  pollIntervalMinutes: ..., runOnStart: ..., notion: ..., calendar: ..., reminders: ..., twoWay: ...,
+  modules: z.object(Object.fromEntries(MODULES.map((m) => [m.name, m.schema]))).strict(),
   staleLockMinutes: ..., timeZone: ..., pipedream: ..., http: ...,
-}).strict().superRefine(...);
+}).strict();

 export function loadConfig({ env = process.env, file = FILE } = {}) {
   ...
-  if (env.POLL_INTERVAL_MINUTES) cfg.pollIntervalMinutes = Number(env.POLL_INTERVAL_MINUTES);
+  const gcal = cfg.modules['notion-to-gcal'];
+  if (env.POLL_INTERVAL_MINUTES) gcal.pollIntervalMinutes = Number(env.POLL_INTERVAL_MINUTES);
   if (env.SYNC_TIME_ZONE) cfg.timeZone = env.SYNC_TIME_ZONE;
   if (env.PIPEDREAM_USER_ID) cfg.pipedream.userId = env.PIPEDREAM_USER_ID;
-  if (env.NOTION_DATABASE_ID) cfg.notion.databaseId = env.NOTION_DATABASE_ID;
+  if (env.NOTION_DATABASE_ID) gcal.notion.databaseId = env.NOTION_DATABASE_ID;
   ... (same for NOTION_TITLE_PROPERTY / NOTION_DATE_PROPERTY)
 }
+
+export const moduleConfig = (cfg, name) => ({ timeZone: cfg.timeZone, http: cfg.http, ...cfg.modules[name] });
```

`moduleConfig` gives gcal code the same `cfg.timeZone`, `cfg.notion`, `cfg.calendar`, `cfg.reminders`, `cfg.twoWay` shape it reads today, so `mapping.js`, `sync.js`, `tasks.js`, `reminders.js` need no logic changes. Module tests that used `DEFAULTS as cfg` import `{ defaults }` from `../config.js` and spread `{ timeZone: 'Asia/Manila', ...defaults }`.

**File**: `integrations.config.json`

```json
{
  "timeZone": "Asia/Manila",
  "modules": {
    "notion-to-gcal": {
      "pollIntervalMinutes": 30,
      "runOnStart": true,
      "notion": { "databaseId": "8b56a66a74b0470aa8bfaf8dabd78b87", "dateProperty": "Due", "lookbackDays": 7 },
      "reminders": { "byTag": { "Foundation Task": { "allDay": "heavy", "timed": "heavy" } } }
    }
  }
}
```

**File**: `modules/index.js` (new)

```js
import gcal from './notion-to-gcal/index.js';
export const MODULES = [gcal];
```

- [x] 1.5 `shared/runner.js` (from `server.js:37-71`)

```js
export function createRunner({ name, lock, proxy, sync, onStart = () => {}, onFinish = () => {}, log = console }) {
  let stopping = false;
  let current = Promise.resolve();
  let timer;

  function run(trigger, { dryRun = false } = {}) {
    const runId = lock.acquire();
    if (!runId) return Promise.reject(Object.assign(new Error(`${name}: sync already running`), { code: 'BUSY' }));
    const guard = () => {
      if (stopping || !lock.holds(runId)) throw Object.assign(new Error('Run stopped or superseded'), { code: 'ABORTED' });
    };
    const started = Date.now();
    if (!dryRun) onStart(new Date(started).toISOString());
    proxy.reset();
    current = (async () => {
      try {
        const summary = await sync({ guard, dryRun });
        log.log(`[${name}] [${trigger}]${dryRun ? ' [dry-run]' : ''} ${summary.text ?? ''} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
        return summary;
      } finally {
        if (!dryRun && lock.holds(runId)) onFinish(new Date().toISOString());
        lock.release(runId);
      }
    })();
    return current;
  }

  const tick = (trigger) => run(trigger).catch((err) => {
    if (err.code !== 'BUSY') log.error(`[${name}] [${trigger}] sync error:`, err.message);
  });

  return {
    run,
    start({ intervalMinutes, runOnStart }) {
      if (intervalMinutes > 0) timer = setInterval(() => tick('auto-poll'), intervalMinutes * 60_000);
      if (runOnStart) tick('startup');
    },
    async stop(ms = 10_000) {
      stopping = true;
      clearInterval(timer);
      await Promise.race([current.catch(() => {}), new Promise((r) => setTimeout(r, ms))]);
    },
    running: () => Boolean(lock.current()),
  };
}
```

`proxy.reset()` clears only the account cache; safe if two modules overlap.

- [x] 1.6 Module contract + gcal `index.js`

**File**: `modules/notion-to-gcal/index.js` (new) — routes from `server.js:99-171` moved under a router; `formatSummary` result put in `summary.text`.

```js
import path from 'path';
import { defaults, schema } from './config.js';
import { createStore } from './state.js';
import { createTasks } from './tasks.js';
import { createCalendar } from './calendar.js';
import { createSync, formatSummary } from './sync.js';
import { resolveReminders } from './reminders.js';
import { findLegacy } from './legacy.js';

export default {
  name: 'notion-to-gcal',
  route: 'gcal',
  defaults,
  schema,
  create({ cfg, proxy, notion, dataDir }) {
    const store = createStore(path.join(dataDir, 'notion-to-gcal.db'));
    const state = store.load();
    const tasks = createTasks(notion, cfg);
    const calendar = createCalendar(proxy);
    const syncTasks = createSync({ cfg, notion: tasks, calendar, state, save: store.save });
    return {
      ready: Boolean(cfg.notion.databaseId),
      async sync({ guard }) {
        const s = await syncTasks({ guard });
        return { ...s, text: formatSummary(s) };
      },
      onStart: (t) => { state.lastRunStartedAt = t; },
      onFinish: (t) => { state.lastRunFinishedAt = t; store.save(state); },
      status: () => ({ lastRunStartedAt: state.lastRunStartedAt, lastRunFinishedAt: state.lastRunFinishedAt,
        syncedCount: Object.keys(state.pages).length, databaseId: cfg.notion.databaseId || null,
        calendarId: state.calendarId, pollIntervalMinutes: cfg.pollIntervalMinutes }),
      routes(router) {
        router.post('/manual-event', ...);       // was /api/notion-to-google-calendar
        router.post('/reapply-reminders', ...);  // unchanged body
        router.post('/cleanup-legacy', ...);     // unchanged body
      },
      close: () => store.close(),
    };
  },
};
```

- [x] 1.7 `shared/pipedream.js` + `server.js`

**File**: `shared/pipedream.js` (new) — `createPd(env)` (from `server.js:19-26`) and `pipedreamRoutes(app, pd, userId)` (`/api/token`, `/api/accounts` from `server.js:75-97`).

**File**: `server.js` (rewrite)

```js
import 'dotenv/config';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import { loadConfig, moduleConfig } from './config.js';
import { MODULES } from './modules/index.js';
import { createPd, pipedreamRoutes } from './shared/pipedream.js';
import { createProxy } from './shared/proxy.js';
import { createLock } from './shared/lock.js';
import { createNotion } from './shared/notion.js';
import { createRunner } from './shared/runner.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const config = loadConfig();
const app = express();
app.use(express.json());
app.use(express.static(path.join(root, 'public')));

const pd = createPd(process.env);
const proxy = createProxy(pd, config.pipedream.userId, config.http);
const notion = createNotion(proxy);
pipedreamRoutes(app, pd, config.pipedream.userId);

const mounted = MODULES.filter((m) => config.modules[m.name].enabled).map((m) => {
  const cfg = moduleConfig(config, m.name);
  const instance = m.create({ cfg, proxy, notion, dataDir: path.join(root, 'data'), rootDir: root });
  const runner = createRunner({ name: m.name, lock: createLock({ staleMs: config.staleLockMinutes * 60_000 }), proxy,
    sync: instance.sync, onStart: instance.onStart, onFinish: instance.onFinish });
  const router = express.Router();
  router.post('/sync', async (req, res) => {
    try {
      res.json({ success: true, ...(await runner.run('manual', { dryRun: req.query.dryRun === '1' })) });
    } catch (err) {
      if (err.code === 'BUSY') return res.status(409).json({ error: err.message });
      if (err.code === 'ABORTED') return res.status(503).json({ error: err.message });
      res.status(500).json({ error: err.message });
    }
  });
  router.get('/sync-status', (req, res) => res.json({ ...instance.status(), running: runner.running() }));
  instance.routes(router);
  app.use(`/api/${m.route}`, router);
  if (instance.ready) runner.start({ intervalMinutes: cfg.pollIntervalMinutes, runOnStart: cfg.runOnStart });
  return { m, instance, runner };
});

app.get('/api/modules', (req, res) => res.json(mounted.map(({ m }) => ({ name: m.name, route: m.route }))));

const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, () => console.log(`notion-integrations running at http://localhost:${PORT} (${mounted.map((x) => x.m.name).join(', ')})`));

async function shutdown(signal) {
  console.log(`[shutdown] ${signal}: stopping`);
  await Promise.all(mounted.map((x) => x.runner.stop()));
  server.close(() => { mounted.forEach((x) => x.instance.close?.()); process.exit(0); });
  setTimeout(() => process.exit(0), 2_000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
```

- [x] 1.8 UI

**File**: `public/index.html` — keep styles. Shared cards: Connect Accounts, Connected Accounts. "Calendar sync" panel: replace `/api/sync-status` → `/api/gcal/sync-status`, `/api/sync` → `/api/gcal/sync`, `/api/notion-to-google-calendar` → `/api/gcal/manual-event`, `/api/cleanup-legacy` → `/api/gcal/cleanup-legacy`, `/api/reapply-reminders` → `/api/gcal/reapply-reminders`. Drop `lastSyncAt` fallback. Title "Notion integrations".

- [x] 1.9 Tests for new shared pieces

**File**: `shared/test/runner.test.js` (new)

```js
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRunner } from '../runner.js';
import { createLock } from '../lock.js';

const quiet = { log() {}, error() {}, warn() {} };
const mk = (sync) => createRunner({ name: 't', lock: createLock({ staleMs: 60_000, log: quiet }), proxy: { reset() {} }, sync, log: quiet });

test('rejects overlapping runs with BUSY', async () => {
  let release;
  const r = mk(() => new Promise((res) => { release = () => res({}); }));
  const first = r.run('a');
  await assert.rejects(r.run('b'), { code: 'BUSY' });
  release();
  await first;
});

test('dryRun is passed through and skips onFinish', async () => {
  let seen; let finished = false;
  const r = createRunner({ name: 't', lock: createLock({ staleMs: 60_000, log: quiet }), proxy: { reset() {} },
    sync: async (o) => { seen = o.dryRun; return {}; }, onFinish: () => { finished = true; }, log: quiet });
  await r.run('m', { dryRun: true });
  assert.equal(seen, true);
  assert.equal(finished, false);
});
```

**File**: `shared/test/notion.test.js` (new) — `pageId` normalizes `https://app.notion.com/2ae50704f72a80d0a2fde885400a0ae4`, `https://app.notion.com/p/3de50704f72a81a7ab7ec001781080da`, `2ae50704-f72a-80d0-a2fd-e885400a0ae4`, `https://app.notion.com/p/Fleeting-Notes-2b650704f72a80ee9273c857fe94af2f`; `queryDatabase` paginates with a fake proxy (pattern `shared/test/proxy.test.js` fakes).

**File**: `test/config.test.js` — update to module shape: env `POLL_INTERVAL_MINUTES` lands in `modules['notion-to-gcal'].pollIntervalMinutes`; unknown module key rejected; `moduleConfig` exposes `timeZone` + module keys.

- [x] 1.10 Package, ignore, scripts

- `package.json`: `"name": "notion-integrations"`.
- `.gitignore`: add `data/`; keep `sync-state*` lines for safety.
- `scripts/proxy-spike.js`: imports `../shared/proxy.js`; reads `config.http` (unchanged key).

- [x] 1.11 Root mise, Herdr tasks, repo docs

**File**: `mise.toml` (root)

```diff
 config_roots = [
-  "tools/pipedream/notion-to-google-calendar",
+  "tools/pipedream/notion-integrations",
   "tools/herdr-plugins",
 ]
 [monorepo.path_aliases]
-"notion-gcal" = "tools/pipedream/notion-to-google-calendar"
+"notion" = "tools/pipedream/notion-integrations"
-[tasks."notion-gcal:dev"]
-description = "Run the notion-gcal sync server"
-depends = ["//tools/pipedream/notion-to-google-calendar:dev"]
-[tasks."notion-gcal:test"]
-description = "Run notion-gcal tests"
-depends = ["//tools/pipedream/notion-to-google-calendar:test"]
+[tasks."notion:dev"]
+description = "Run the notion-integrations server"
+depends = ["//tools/pipedream/notion-integrations:dev"]
+[tasks."notion:test"]
+description = "Run notion-integrations tests"
+depends = ["//tools/pipedream/notion-integrations:test"]
 [tasks.startup]
-description = "Start background services (Docker, Langfuse, notion-gcal)"
+description = "Start background services (Docker, Langfuse, notion-integrations)"
```

**File**: `tools/herdr-plugins/mise.toml`

```toml
[tasks.notion]
description = "Start notion-integrations server detached (port 3100, Langfuse uses 3000)"
dir = "{{ config_root }}/../pipedream/notion-integrations"
run = """
if lsof -ti tcp:3100 -sTCP:LISTEN >/dev/null 2>&1; then
  echo 'notion already running'
  exit 0
fi
mise run install
PORT=3100 nohup perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' mise x -- node server.js >> "${TMPDIR:-/tmp}/notion-integrations.log" 2>&1 < /dev/null &
echo "notion started, log: ${TMPDIR:-/tmp}/notion-integrations.log"
"""

[tasks."notion:stop"]
description = "Stop notion-integrations server (SIGTERM, force kill after 15 s)"
run = """
pids=$(lsof -ti tcp:3100 -sTCP:LISTEN || true)
if [ -z "$pids" ]; then echo 'notion not running'; exit 0; fi
kill -TERM $pids
for _ in $(seq 1 15); do
  lsof -ti tcp:3100 -sTCP:LISTEN >/dev/null 2>&1 || { echo 'notion stopped'; exit 0; }
  sleep 1
done
kill -KILL $pids 2>/dev/null || true
echo 'notion force-killed'
"""

[tasks."notion:restart"]
description = "Restart notion-integrations server"
run = ["mise run notion:stop", "mise run notion"]

[tasks.startup]
description = "Start all background services"
depends = ["langfuse", "notion"]
run = "echo 'Background services started'"
```

`-sTCP:LISTEN` avoids killing browser connections to port 3100.

- Root `AGENTS.md`, `README.md`: path `tools/pipedream/notion-integrations/`, description "Notion integrations: Google Calendar sync, Odyssey fleeting-notes sync", commands `mise //notion:dev` / `mise //notion:test`.
- Tool `AGENTS.md`: new layout table (`shared/`, `modules/<name>/`, `data/`, `integrations.config.json`), module contract, invariants unchanged; add "state in `data/<module>.db`".
- Tool `README.md`: title "Notion integrations"; config section rewritten for `integrations.config.json` shape (gcal keys now under `modules.notion-to-gcal`); routes table prefixed `/api/gcal/*`; state path `data/notion-to-gcal.db`.
- `.env.example`: unchanged except comment `# Main config lives in integrations.config.json.`

### Success Criteria:

#### Automated Verification:
- [x] Tests pass: `mise //notion:test`
- [x] No stale references: `rg -n "notion-to-google-calendar|notion-gcal|sync\.config\.json|sync-state\.db" --glob '!openspec/changes/notion-gcal-two-way-sync/**' --glob '!**/node_modules/**' --glob '!openspec/changes/create-opencode-summary-plugin/**' --glob '!openspec/changes/notion-integrations/**'` returns nothing
- [x] Mise sees tasks: `mise tasks --all | grep -E '//notion:(dev|test)'` and `(cd tools/herdr-plugins && mise tasks | grep -E '^notion(:stop|:restart)?\b')`
- [x] Server starts and keeps state: `(cd tools/herdr-plugins && mise run notion) && sleep 3 && curl -s localhost:3100/api/gcal/sync-status | jq '.syncedCount > 0'`
- [ ] Manual sync works: `curl -s -X POST localhost:3100/api/gcal/sync | jq '.success, .created, .errors'` → `true`, `0`, `[]`
- [x] Stop/restart: `(cd tools/herdr-plugins && mise run notion:restart) && sleep 3 && curl -sf localhost:3100/api/modules`

#### Manual Verification:
- [ ] UI at http://localhost:3100 shows the calendar panel with status, Sync Now works
- [ ] "Notion Tasks" calendar has no duplicate events after the run
- [ ] Log `$TMPDIR/notion-integrations.log` shows `[notion-to-gcal] [startup] created=0 ...`

**Implementation Note**: After completing this phase and all automated verification passes, pause here for manual confirmation from the human that the manual testing was successful before proceeding to the next phase.

---

## Phase 2: Fleeting notes — read, pair, adopt, dry run

### Overview
Register `notion-to-fleeting-notes`. Each run reads the Notion DB, scans the vault folder, pairs by `source_url`, and records baselines for newly adopted pairs. No Notion or vault writes yet (later action types are planned but not applied). Proves Pipedream access to the DB and vault parsing.

### Changes Required:

- [x] 2.1 Dependency

`npm install yaml@^2` (in `<tool>/`).

- [x] 2.2 Module config

**File**: `modules/notion-to-fleeting-notes/config.js`

```js
import { z } from 'zod';

export const defaults = {
  enabled: true,
  pollIntervalMinutes: 360,
  runOnStart: true,
  maxCreatesPerRun: 25,
  databaseId: '',
  notion: { titleProperty: 'Name', statusProperty: 'Status', statusPropertyType: 'status', tagsProperty: 'Tags', defaultStatus: 'Not started' },
  vault: {
    path: '~/Obsidian/Odyssey',
    folder: 'Fleeting Notes/Notes',
    matchTag: 'fleeting-note',
    fixedTags: ['fleeting-note', 'task'],
    tagScanExclude: ['.obsidian', '.git', '.trash', '--Attachments--'],
    tasknotesData: '.obsidian/plugins/tasknotes/data.json',
  },
  newNote: { author: '', isDraft: true },
  statusMap: {
    toObsidian: { 'Not started': '0-open/backlog', 'In progress': '2-inProgress/in-progress', 'On-hold': '1-onHold/on-hold',
      Done: '3-completed/done', 'Archived/Dropped': '3-completed/done' },
    toNotion: { '0-open': 'Not started', '1-onHold': 'On-hold', '2-inProgress': 'In progress', '3-completed': 'Done' },
  },
  tagAliases: {},
};

const name = z.string().min(1);
export const schema = z.object({
  enabled: z.boolean(),
  pollIntervalMinutes: z.number().refine((n) => n === 0 || n >= 1, 'must be 0 (off) or at least 1'),
  runOnStart: z.boolean(),
  maxCreatesPerRun: z.number().int().min(0),
  databaseId: z.string(),
  notion: z.object({ titleProperty: name, statusProperty: name, statusPropertyType: z.enum(['status', 'select']), tagsProperty: name, defaultStatus: name }).strict(),
  vault: z.object({ path: name, folder: name, matchTag: name, fixedTags: z.array(name), tagScanExclude: z.array(name), tasknotesData: name }).strict(),
  newNote: z.object({ author: z.string(), isDraft: z.boolean() }).strict(),
  statusMap: z.object({ toObsidian: z.record(name, name), toNotion: z.record(name, name) }).strict(),
  tagAliases: z.record(name, name),
}).strict();
```

`toNotion` keys are matched against the full TaskNotes value first, then its prefix before `/`.

Root `config.js`: `if (env.ODYSSEY_VAULT_PATH) cfg.modules['notion-to-fleeting-notes'].vault.path = env.ODYSSEY_VAULT_PATH;`. `.env.example`: `# ODYSSEY_VAULT_PATH=~/Obsidian/Odyssey`.

`integrations.config.json`:

```json
"notion-to-fleeting-notes": {
  "databaseId": "2ad50704f72a8016a2a4e8992409a6ee",
  "newNote": { "author": "Luis Capuyon", "isDraft": true },
  "tagAliases": { "Software Engineer": "software-engineering" }
}
```

`modules/index.js`: `export const MODULES = [gcal, fleeting];`.

- [x] 2.3 Notion row model

**File**: `modules/notion-to-fleeting-notes/notes.js`

```js
import { pageId } from '../../shared/notion.js';

export function toRow(page, cfg) {
  const p = page.properties ?? {};
  const n = cfg.notion;
  return {
    pageId: pageId(page.id),
    url: page.url,
    createdTime: page.created_time,
    title: (p[n.titleProperty]?.title ?? []).map((t) => t.plain_text).join('').normalize('NFC'),
    status: p[n.statusProperty]?.[n.statusPropertyType]?.name ?? null,
    tags: (p[n.tagsProperty]?.multi_select ?? []).map((t) => t.name),
  };
}

export function toProperties({ title, status, tags }, cfg) {
  const n = cfg.notion;
  return {
    ...(title !== undefined && { [n.titleProperty]: { title: [{ text: { content: title } }] } }),
    ...(status !== undefined && { [n.statusProperty]: { [n.statusPropertyType]: status ? { name: status } : null } }),
    ...(tags !== undefined && { [n.tagsProperty]: { multi_select: tags.map((name) => ({ name })) } }),
  };
}

export const optionsOf = (db, cfg) => ({
  statuses: new Set((db.properties?.[cfg.notion.statusProperty]?.[cfg.notion.statusPropertyType]?.options ?? []).map((o) => o.name)),
  tags: (db.properties?.[cfg.notion.tagsProperty]?.multi_select?.options ?? []).map((o) => o.name),
});
```

- [x] 2.4 Vault reader + frontmatter codec

**File**: `modules/notion-to-fleeting-notes/frontmatter.js`

```js
import { parseDocument } from 'yaml';

const FM = /^---\r?\n([\s\S]*?)\r?\n?---(\r?\n|$)/;

export function split(text) {
  const m = FM.exec(text);
  if (!m) return { yaml: '', body: text, has: false };
  return { yaml: m[1], body: text.slice(m[0].length), has: true };
}

export function read(text) {
  const { yaml } = split(text);
  const doc = parseDocument(yaml);
  const tags = doc.get('tags');
  return {
    tags: tags?.items ? tags.items.map((i) => String(i.value ?? i)) : [],
    status: doc.get('status') ?? null,
    sourceUrl: doc.get('source_url') ?? null,
    source: doc.get('Source') ?? null,
  };
}

export function update(text, { set = {}, tagsAdd = [], tagsRemove = [] }) {
  const { yaml, body, has } = split(text);
  const doc = parseDocument(yaml);
  for (const [k, v] of Object.entries(set)) doc.set(k, v);
  if (tagsAdd.length || tagsRemove.length) {
    let seq = doc.get('tags', true);
    if (!seq?.items) { doc.set('tags', doc.createNode([])); seq = doc.get('tags', true); }
    const drop = new Set(tagsRemove);
    seq.items = seq.items.filter((i) => !drop.has(String(i.value ?? i)));
    const have = new Set(seq.items.map((i) => String(i.value ?? i)));
    for (const t of tagsAdd) if (!have.has(t)) seq.items.push(doc.createNode(t));
  }
  return `---\n${doc.toString({ lineWidth: 0 })}---\n${has ? body : text}`;
}

export function build(fields, body = '') {
  const doc = parseDocument('');
  doc.contents = doc.createNode(fields);
  return `---\n${doc.toString({ lineWidth: 0 })}---\n${body}`;
}
```

**File**: `modules/notion-to-fleeting-notes/vault.js`

```js
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pageId } from '../../shared/notion.js';
import * as fm from './frontmatter.js';

export const expandHome = (p) => (p.startsWith('~') ? path.join(os.homedir(), p.slice(1)) : p);

export function createVault(cfg) {
  const root = expandHome(cfg.vault.path);
  const dir = path.join(root, cfg.vault.folder);
  const abs = (rel) => path.join(dir, rel);

  return {
    root,
    scan() {
      return fs.readdirSync(dir).filter((f) => f.endsWith('.md')).flatMap((f) => {
        const meta = fm.read(fs.readFileSync(abs(f), 'utf8'));
        if (!meta.tags.includes(cfg.vault.matchTag)) return [];
        const linked = meta.source === 'Notion' && meta.sourceUrl;
        return [{ relPath: f, title: f.slice(0, -3).normalize('NFC'), status: meta.status, tags: meta.tags,
          linkId: linked ? pageId(String(meta.sourceUrl)) : null }];
      });
    },
    tagIndex() { /* walk root, skip tagScanExclude dirs, read frontmatter tags of every .md, return Set */ },
    customStatuses() {
      const data = JSON.parse(fs.readFileSync(path.join(root, cfg.vault.tasknotesData), 'utf8'));
      return (data.customStatuses ?? []).map((s) => s.value);
    },
    exists: (rel) => fs.existsSync(abs(rel)),
    read: (rel) => fs.readFileSync(abs(rel), 'utf8'),
    write(rel, text) {
      const tmp = path.join(dir, `.${rel}.tmp`);
      fs.writeFileSync(tmp, text);
      fs.renameSync(tmp, abs(rel));
    },
    create(rel, text) {
      if (fs.existsSync(abs(rel))) throw new Error(`${rel} already exists`);
      this.write(rel, text);
    },
    rename(from, to) {
      const sameIgnoringCase = from.toLowerCase() === to.toLowerCase();
      if (!sameIgnoringCase && fs.existsSync(abs(to))) throw new Error(`${to} already exists`);
      fs.renameSync(abs(from), abs(to));
    },
  };
}
```

Temp files start with `.` and end in `.tmp`, so Obsidian ignores them.

- [x] 2.5 State

**File**: `modules/notion-to-fleeting-notes/state.js`

```js
import { openDb } from '../../shared/sqlite.js';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE IF NOT EXISTS pairs (page_id TEXT PRIMARY KEY, rel_path TEXT NOT NULL, baseline_notion TEXT NOT NULL, baseline_obsidian TEXT NOT NULL);
`;
export const emptyState = () => ({ lastRunStartedAt: null, lastRunFinishedAt: null, pairs: {} });

export function createStore(file) {
  const db = openDb(file, SCHEMA);
  // prepared statements + db.transaction(...).immediate, same shape as notion-to-gcal/state.js
  return { load, save, close: () => db.close() };
}
```

`pairs[pageId] = { relPath, baseline: { notion: { title, status, tags }, obsidian: { title, status, tags } } }`.

- [x] 2.6 Planner (pairing + adopt only in this phase)

**File**: `modules/notion-to-fleeting-notes/reconcile.js`

```js
export const snapshot = (x) => ({ title: x.title, status: x.status ?? null, tags: [...x.tags].sort() });

export function planActions({ rows, files, state }) {
  const actions = [];
  const rowById = new Map(rows.map((r) => [r.pageId, r]));
  const fileByLink = new Map(files.filter((f) => f.linkId).map((f) => [f.linkId, f]));
  const fileByPath = new Map(files.map((f) => [f.relPath, f]));
  const paired = new Set();

  for (const [pageId, pair] of Object.entries(state.pairs)) {
    const row = rowById.get(pageId);
    const file = fileByLink.get(pageId) ?? fileByPath.get(pair.relPath);
    if (!row || !file) { actions.push({ type: 'forget', pageId }); continue; }
    paired.add(pageId);
    actions.push({ type: 'sync', pageId, row, file, pair });     // diffed in Phase 3
  }
  for (const row of rows) {
    if (paired.has(row.pageId)) continue;
    const file = fileByLink.get(row.pageId);
    if (file) { actions.push({ type: 'adopt', row, file }); paired.add(row.pageId); continue; }
    actions.push({ type: 'createFile', row });                     // applied in Phase 4
  }
  for (const file of files) {
    if (!file.linkId) actions.push({ type: 'createRow', file });   // applied in Phase 4
    else if (!rowById.has(file.linkId)) actions.push({ type: 'orphan', file });
  }
  return actions;
}
```

- [x] 2.7 Sync executor + module index

**File**: `modules/notion-to-fleeting-notes/sync.js`

```js
import { planActions, snapshot } from './reconcile.js';
import { toRow } from './notes.js';

export const emptySummary = () => ({ adopted: 0, pulled: 0, pushed: 0, renamed: 0, createdFiles: 0, createdRows: 0, conflicts: 0, orphans: 0, forgotten: 0, skipped: 0, errors: [] });
export const formatSummary = (s) => Object.entries(s).map(([k, v]) => `${k}=${Array.isArray(v) ? v.length : v}`).join(' ');

export function createSync({ cfg, notion, vault, state, save, log = console }) {
  return async function sync({ guard, dryRun }) {
    if (!cfg.databaseId) throw new Error('databaseId is not set');
    const rows = (await notion.queryDatabase(cfg.databaseId)).filter((p) => !p.archived && !p.in_trash).map((p) => toRow(p, cfg));
    const files = vault.scan();
    const actions = planActions({ rows, files, state });
    if (dryRun) return { dryRun: true, actions: actions.map(describe), text: `${actions.length} actions` };

    const summary = emptySummary();
    for (const a of actions) {
      guard();
      try {
        if (a.type === 'adopt') {
          state.pairs[a.row.pageId] = { relPath: a.file.relPath, baseline: { notion: snapshot(a.row), obsidian: snapshot(a.file) } };
          summary.adopted++;
        } else if (a.type === 'forget') { delete state.pairs[a.pageId]; summary.forgotten++; }
        else if (a.type === 'orphan') summary.orphans++;
        else summary.skipped++;                       // sync/createFile/createRow: Phases 3–4
        save(state);
      } catch (err) {
        summary.errors.push({ action: a.type, pageId: a.row?.pageId ?? a.pageId, file: a.file?.relPath, error: err.message });
      }
    }
    return { ...summary, text: formatSummary(summary) };
  };
}

const describe = (a) => ({ type: a.type, pageId: a.row?.pageId ?? a.pageId, title: a.row?.title ?? a.file?.title, file: a.file?.relPath, ...(a.changes && { changes: a.changes }) });
```

**File**: `modules/notion-to-fleeting-notes/index.js` — contract like gcal: `name: 'notion-to-fleeting-notes'`, `route: 'fleeting-notes'`, `ready: Boolean(cfg.databaseId)`, `status()` → `{ lastRunStartedAt, lastRunFinishedAt, pairedCount, databaseId, vault: vault.root + folder, pollIntervalMinutes }`, `routes(router)` adds `GET /schema` returning `getDatabase(databaseId)` property names/types/options (used to verify mapping).

- [x] 2.8 UI panel

`public/index.html`: "Fleeting notes" card — status line (last run, paired count, interval, running badge), buttons **Sync now** (`POST /api/fleeting-notes/sync`), **Dry run** (`POST /api/fleeting-notes/sync?dryRun=1`, render actions grouped by type as `<details>` lists), **Schema** (`GET /api/fleeting-notes/schema`, `<pre>`). Same `.card`, `button.primary`, badge classes.

- [x] 2.9 Tests

- `modules/notion-to-fleeting-notes/test/frontmatter.test.js`: `read` on vault-shaped fixtures (trailing-space `tags: `, `related::` key, no final newline, `?` in values); `update` with only `set.status` changes only that line (string compare); tag add/remove keeps other items and 2-space block indentation; body bytes preserved; `dateCreated: 2026-02-22T23:08:46` unchanged after update.
- `.../test/vault.test.js`: temp dir vault (`fs.mkdtempSync`) with linked/unlinked/non-fleeting files; `scan` filters by `matchTag`, normalizes both link forms; `create` refuses existing; `rename` allows case-only rename; `write` leaves no `.tmp`.
- `.../test/reconcile.test.js`: builders `row()`, `file()`, `state()`; adopt when `linkId` matches; `forget` when row or file missing; renamed file still paired via `linkId`; unlinked file → `createRow`; unmatched row → `createFile`; linked file with no row → `orphan`; never matches by title.
- `.../test/notes.test.js`: `toRow` from a Notion page fixture; `toProperties` shapes; dashed id normalized.

### Success Criteria:

#### Automated Verification:
- [x] Tests pass: `mise //notion:test`
- [x] Config validates with new module: `cd tools/pipedream/notion-integrations && node -e "import('./config.js').then(m => console.log(Object.keys(m.loadConfig().modules)))"`
- [ ] Notion DB reachable through Pipedream: `curl -s localhost:3100/api/fleeting-notes/schema | jq 'keys'` lists `Name`, `Status`, `Tags`
- [ ] Dry run counts: `curl -s -X POST 'localhost:3100/api/fleeting-notes/sync?dryRun=1' | jq '[.actions[].type] | group_by(.) | map({(.[0]): length}) | add'` → `adopt: 56`, `createRow: 9`, `createFile` = Notion rows not in vault
- [x] Vault untouched: `git -C ~/Obsidian/Odyssey status --porcelain "Fleeting Notes/"` empty after a real run

#### Manual Verification:
- [ ] Before the first real run, share the Fleeting Notes database with the Pipedream Notion connection if `/schema` returns 404
- [ ] Review the dry-run list in the UI; confirm the `createFile` titles are real Notion rows missing from the vault
- [ ] `Status` property type in `/schema` is `status` (else set `notion.statusPropertyType: "select"`)

**Implementation Note**: After completing this phase and all automated verification passes, pause here for manual confirmation from the human that the manual testing was successful before proceeding to the next phase.

---

## Phase 3: Two-way property sync on paired notes

### Overview
Diff each pair against its per-side baselines and apply title/status/tag changes in both directions, with Obsidian winning conflicts. Includes status and tag mapping and file renames.

### Changes Required:

- [x] 3.1 Mapping

**File**: `modules/notion-to-fleeting-notes/mapping.js`

```js
export const kebab = (s) => s.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');
export const leaf = (t) => t.split('/').at(-1);

export function createMapping(cfg, { customStatuses, vaultTags, notionOptions }) {
  const aliasTo = new Map(Object.entries(cfg.tagAliases));
  const aliasFrom = new Map([...aliasTo].map(([n, o]) => [o.toLowerCase(), n]));
  const vaultByKey = new Map();
  for (const t of [...vaultTags].sort((a, b) => a.split('/').length - b.split('/').length)) {
    for (const k of [kebab(t), kebab(leaf(t))]) if (!vaultByKey.has(k)) vaultByKey.set(k, t);
  }
  const optionByKey = new Map(notionOptions.tags.map((o) => [kebab(o), o]));
  const fixed = new Set(cfg.vault.fixedTags);

  return {
    statusToObsidian(name) {
      const v = cfg.statusMap.toObsidian[name];
      return v && customStatuses.includes(v) ? v : undefined;
    },
    statusToNotion(value) {
      const n = cfg.statusMap.toNotion[value] ?? cfg.statusMap.toNotion[value.split('/')[0]];
      return n && notionOptions.statuses.has(n) ? n : undefined;
    },
    tagToObsidian(name) {
      return aliasTo.get(name) ?? vaultByKey.get(kebab(name)) ?? `notion/${kebab(name)}`;
    },
    tagToNotion(tag) {
      if (fixed.has(tag)) return null;
      const alias = aliasFrom.get(tag.toLowerCase());
      if (alias) return alias;
      const bare = tag.replace(/^notion\//, '');
      return optionByKey.get(kebab(bare)) ?? optionByKey.get(kebab(leaf(bare))) ?? optionByKey.get(kebab(bare.split('/')[0])) ?? bare.replace(/,/g, ' ');
    },
  };
}

export function fileName(title) {
  const clean = title.normalize('NFC').replace(/[\/:\x00-\x1f]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 200);
  return `${clean || 'Untitled'}.md`;
}
```

`undefined` = unmappable → property skipped, error logged in summary.

- [x] 3.2 Planner diff for `sync` actions

**File**: `modules/notion-to-fleeting-notes/reconcile.js` — add `diffPair(row, file, pair, map)`; `planActions` takes `map` and emits `sync` only when changes exist.

```js
const setDiff = (now, base) => ({ added: now.filter((t) => !base.includes(t)), removed: base.filter((t) => !now.includes(t)) });

export function diffPair(row, file, pair, map) {
  const bn = pair.baseline.notion, bo = pair.baseline.obsidian;
  const toNotion = {}, toObsidian = {}, conflicts = [];

  const nTitle = row.title !== bn.title, oTitle = file.title !== bo.title;
  if (oTitle) { toNotion.title = file.title; if (nTitle) conflicts.push('title'); }
  else if (nTitle) toObsidian.relPath = fileName(row.title);

  const nStatus = row.status !== bn.status, oStatus = (file.status ?? null) !== bo.status;
  if (oStatus && file.status) {
    const s = map.statusToNotion(file.status);
    if (s !== undefined) toNotion.status = s;
    if (nStatus) conflicts.push('status');
  } else if (nStatus && row.status) {
    const s = map.statusToObsidian(row.status);
    if (s !== undefined) toObsidian.status = s;
  }

  const od = setDiff(file.tags, bo.tags), nd = setDiff(row.tags, bn.tags);
  const oTouched = new Set([...od.added, ...od.removed].map(map.tagToNotion).filter(Boolean));
  toNotion.tagsAdd = od.added.map(map.tagToNotion).filter(Boolean);
  toNotion.tagsRemove = od.removed.map(map.tagToNotion).filter(Boolean);
  const nAdd = nd.added.filter((t) => !oTouched.has(t)), nRem = nd.removed.filter((t) => !oTouched.has(t));
  if (nAdd.length + nRem.length < nd.added.length + nd.removed.length) conflicts.push('tags');
  toObsidian.tagsAdd = nAdd.map(map.tagToObsidian);
  toObsidian.tagsRemove = nRem.map(map.tagToObsidian).filter((t) => file.tags.includes(t));

  return { toNotion, toObsidian, conflicts };
}
```

Rules encoded: Obsidian side wins per property; missing vault `status` never pushed; Archived/Dropped in Notion stays (vault `3-completed/done` unchanged vs baseline → no push); tag deltas only, vault-only tags (`fixedTags`) never pushed.

- [x] 3.3 Executor for `sync`

**File**: `modules/notion-to-fleeting-notes/sync.js`

```js
case 'sync': {
  const { toNotion, toObsidian, conflicts } = a.changes;
  let row = a.row, rel = a.file.relPath;
  if (toNotion.title !== undefined || toNotion.status !== undefined || toNotion.tagsAdd.length || toNotion.tagsRemove.length) {
    const tags = [...new Set([...row.tags.filter((t) => !toNotion.tagsRemove.includes(t)), ...toNotion.tagsAdd])];
    const page = await notion.updatePage(a.pageId, toProperties({ title: toNotion.title, status: toNotion.status, tags }, cfg));
    row = toRow(page, cfg);
    summary.pushed++;
  }
  if (toObsidian.relPath && toObsidian.relPath !== rel) {
    vault.rename(rel, toObsidian.relPath); rel = toObsidian.relPath; summary.renamed++;
  }
  if (toObsidian.status !== undefined || toObsidian.tagsAdd.length || toObsidian.tagsRemove.length) {
    vault.write(rel, fm.update(vault.read(rel), { set: toObsidian.status !== undefined ? { status: toObsidian.status } : {}, tagsAdd: toObsidian.tagsAdd, tagsRemove: toObsidian.tagsRemove }));
    summary.pulled++;
  }
  for (const p of conflicts) log.warn(`[conflict] ${a.pageId} ${p}: both sides changed, Obsidian wins`);
  summary.conflicts += conflicts.length;
  const fresh = vault.scanOne(rel);
  state.pairs[a.pageId] = { relPath: rel, baseline: { notion: snapshot(row), obsidian: snapshot(fresh) } };
  break;
}
```

`vault.scanOne(rel)` re-reads one file (add to `vault.js`). Baselines are set from post-write values on both sides, so the next run sees no change (no echo). Before planning, `sync` builds `map = createMapping(cfg, { customStatuses: vault.customStatuses(), vaultTags: vault.tagIndex(), notionOptions: optionsOf(await notion.getDatabase(cfg.databaseId), cfg) })`. Dry run includes `changes` per `sync` action.

- [x] 3.4 Tests

- `test/mapping.test.js`: status both ways incl. `0-open/pending` → Not started, `1-onHold/blocked` → On-hold, unknown → `undefined`, value missing from `customStatuses` → `undefined`; tags: `Psychology` → `psychology`, `Self-help` → `self-help`, `Religion` with vault `notion/religion` → `notion/religion`, `Software Engineer` alias → `software-engineering`, unknown → `notion/<kebab>`; reverse: `fleeting-note` → `null`, `notion/general` → `General` option, `philosophy/ethics` → `Philosophy` (root-segment fallback), `foo/bar` with no matching option → pass-through `foo/bar`, comma stripped; `fileName` keeps `?` and `’`, replaces `/` and `:`.
- `test/reconcile.test.js` additions: no change → no `sync` action; Notion status change → vault status; vault status change → Notion; both → Obsidian wins + `conflicts: ['status']`; Archived/Dropped with unchanged vault `3-completed/done` → no push; vault with missing status never pushes; tag add in vault → `tagsAdd` Notion; tag removed in Notion → removed in vault; same tag touched both sides → vault wins; title change in Notion → `relPath`; file rename → Notion title.
- `test/sync.test.js` (new): fake `notion` (records `updatePage` calls, returns updated page), real temp-dir vault, in-memory state; run twice → second run produces zero writes (echo check).

### Success Criteria:

#### Automated Verification:
- [x] Tests pass: `mise //notion:test`
- [ ] Second consecutive real run is a no-op: `curl -s -X POST localhost:3100/api/fleeting-notes/sync >/dev/null; curl -s -X POST localhost:3100/api/fleeting-notes/sync | jq '.pushed + .pulled + .renamed'` → `0`

#### Manual Verification:
- [ ] Change a linked note's `status` in Obsidian (TaskNotes) → Sync now → Notion row status updated
- [ ] Add a tag to a Notion row → Sync now → vault note gets the mapped tag, body unchanged (`git -C ~/Obsidian/Odyssey diff` shows only frontmatter lines)
- [ ] Rename a Notion row → vault file renamed
- [ ] Edit the same note's status on both sides → vault value wins, `[conflict]` in `$TMPDIR/notion-integrations.log`

**Implementation Note**: After completing this phase and all automated verification passes, pause here for manual confirmation from the human that the manual testing was successful before proceeding to the next phase.

---

## Phase 4: Creates in both directions

### Overview
Apply `createFile` (Notion → vault, body copied once) and `createRow` (vault → Notion, link written back), capped by `maxCreatesPerRun`.

### Changes Required:

- [x] 4.1 Verify markdown endpoint through the proxy

**File**: `scripts/proxy-spike.js` — when `argv[2]` given, also `GET ${BASE}/pages/${id}/markdown?markdown_version=v2` and print `markdown.length`, `truncated`. If it fails through Pipedream, switch `getMarkdown` to `notion-to-md` with `{ blocks: { children: { list: ({ block_id, start_cursor }) => proxy.request('notion', ...) } } }` (design question "Body copy on create").

- [x] 4.2 Executor for creates

**File**: `modules/notion-to-fleeting-notes/sync.js`

```js
case 'createFile': {
  if (creates >= cfg.maxCreatesPerRun) { summary.skipped++; break; }
  const rel = fileName(a.row.title);
  if (vault.exists(rel)) throw new Error(`${rel} exists but is not linked to ${a.row.pageId}`);
  let body = '';
  try { body = (await notion.getMarkdown(a.row.pageId)).trim(); }
  catch (err) { log.warn(`[body] ${a.row.pageId}: ${err.message}`); }
  const status = a.row.status ? map.statusToObsidian(a.row.status) : undefined;
  vault.create(rel, fm.build({
    tags: [...cfg.vault.fixedTags, ...a.row.tags.map(map.tagToObsidian)],
    dateCreated: wallInZone(Date.parse(a.row.createdTime), cfg.timeZone),
    author: cfg.newNote.author,
    isDraft: cfg.newNote.isDraft,
    ...(status && { status }),
    source_url: a.row.url,
    Source: 'Notion',
  }, body ? `\n${body}\n` : ''));
  state.pairs[a.row.pageId] = { relPath: rel, baseline: { notion: snapshot(a.row), obsidian: snapshot(vault.scanOne(rel)) } };
  creates++; summary.createdFiles++;
  break;
}
case 'createRow': {
  if (creates >= cfg.maxCreatesPerRun) { summary.skipped++; break; }
  const tags = [...new Set(a.file.tags.map(map.tagToNotion).filter(Boolean))];
  const status = (a.file.status && map.statusToNotion(a.file.status)) || cfg.notion.defaultStatus;
  const page = await notion.createPage(cfg.databaseId, toProperties({ title: a.file.title, status, tags }, cfg));
  const row = toRow(page, cfg);
  vault.write(a.file.relPath, fm.update(vault.read(a.file.relPath), { set: { source_url: page.url, Source: 'Notion' } }));
  state.pairs[row.pageId] = { relPath: a.file.relPath, baseline: { notion: snapshot(row), obsidian: snapshot(vault.scanOne(a.file.relPath)) } };
  log.warn(`[created-time] ${a.file.relPath}: Notion "Created time" is now, not dateCreated`);
  creates++; summary.createdRows++;
  break;
}
```

Order inside a run: all `sync`/`adopt`/`forget` first, then creates (planner already emits in that order). `createPage` is a non-idempotent POST (proxy retries on 429 only), and the link write-back happens immediately after, so a crash between them is the only duplicate risk — logged by `createRow` failing to write back.

- [x] 4.3 Tests

- `test/sync.test.js`: `createFile` writes frontmatter in vault key order (`tags, dateCreated, author, isDraft, status, source_url, Source`), `dateCreated` local offset-free (`2026-11-18T22:33:59` from `2026-11-18T14:33:59.000Z` in `Asia/Manila`), body only when markdown non-blank, markdown error → empty body + no failure; existing unlinked file with same name → error, no overwrite; `createRow` sends mapped tags without `fleeting-note`/`task`, default status when vault status unmapped/missing, writes `source_url` + `Source: Notion` back, body untouched; cap: 30 candidates with `maxCreatesPerRun: 25` → 25 created, 5 skipped; after creates, a second run is a no-op.

### Success Criteria:

#### Automated Verification:
- [x] Tests pass: `mise //notion:test`
- [ ] Spike: `cd tools/pipedream/notion-integrations && node scripts/proxy-spike.js <throwawayFleetingPageId>` prints markdown length
- [ ] After first real run: `cd ~/Obsidian/Odyssey/"Fleeting Notes/Notes" && grep -L '^source_url:' *.md | wc -l` → `0`
- [ ] Second run no-op: `curl -s -X POST localhost:3100/api/fleeting-notes/sync | jq '.createdFiles + .createdRows + .pushed + .pulled'` → `0`

#### Manual Verification:
- [ ] The 9 previously unlinked notes exist in Notion with sensible tags/status; no duplicate rows
- [ ] Create a Notion row with body text → Sync now → new vault note with body and correct frontmatter, shows in TaskNotes views
- [ ] Create a vault note via QuickAdd "Fleeting Note" → Sync now → Notion row appears, note gains `source_url` / `Source: Notion`

**Implementation Note**: After completing this phase and all automated verification passes, pause here for manual confirmation from the human that the manual testing was successful before proceeding to the next phase.

---

## Phase 5: Docs and skill reference

### Overview
Document the fleeting-notes module and point the `notion` skill at the tool.

### Changes Required:

- [x] 5.1 Tool docs

- `README.md`: add "Fleeting notes" section — what syncs (title/status/tags both ways, bodies once on create), link signal, status/tag mapping tables, conflict rule, deletes, schedule (6 h, `runOnStart`), `maxCreatesPerRun`, dry run, config keys table for `modules.notion-to-fleeting-notes`, routes (`/api/fleeting-notes/sync[?dryRun=1]`, `/sync-status`, `/schema`), state `data/notion-to-fleeting-notes.db` + reset (delete db; pairs re-adopted silently). Add Herdr section: `mise run notion | notion:stop | notion:restart` from `tools/herdr-plugins`, log path.
- `AGENTS.md` (tool): invariants — vault bodies never rewritten after create; frontmatter edits via `yaml` Document only; Obsidian wins conflicts; never match by title; atomic writes.

- [x] 5.2 Skill reference

**File**: `src/.agents/skills/notion/references/fleeting-notes-sync.md` — replace "Core workflow", "Confirmation checkpoint", "Pull", "Push" with:

````md
## Core workflow

The `notion-integrations` tool syncs automatically (startup + every 6 h). For an on-demand sync:

1. Check the server: `curl -sf localhost:3100/api/fleeting-notes/sync-status` (start with `cd tools/herdr-plugins && mise run notion` if down).
2. Dry run: `curl -s -X POST 'localhost:3100/api/fleeting-notes/sync?dryRun=1'`. Show the user the grouped actions (createFile, createRow, sync changes, orphans).
3. On confirmation: `curl -s -X POST localhost:3100/api/fleeting-notes/sync` and report the summary.

Mapping rules below are the spec the tool implements (`tools/pipedream/notion-integrations/modules/notion-to-fleeting-notes/`).
````

Keep "What this syncs", "Notion schema", "Obsidian side", "Tag mapping", "Status mapping" (update to the full 7-status table and prefix rule).

**File**: `src/.agents/skills/notion/SKILL.md` — Fleeting Notes Sync row: "When to Use" → "sync/reconcile fleeting notes — drive the notion-integrations tool's API (dry run → confirm → sync); reference doc has the mapping spec."

### Success Criteria:

#### Automated Verification:
- [x] `rg -n "notion-create-pages|grep -L '\^source_url" src/.agents/skills/notion/references/fleeting-notes-sync.md` returns nothing
- [x] `python tools/linkSkillsInternal/sync.py` runs clean (no skill rename, sanity only)

#### Manual Verification:
- [ ] Ask an agent "sync fleeting notes" → it uses the dry-run endpoint and asks before the real sync

---
