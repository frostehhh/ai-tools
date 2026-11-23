---
date: 2026-11-24T12:30:00+08:00
git_commit: dd937e9d251a0f8428c9f7f47e4b585d4d417d55
branch: feature/notion-gcal-integration
repository: ai-tools
---

# Notion ↔ Google Calendar Two-Way Sync Implementation Plan

All paths are relative to `tools/pipedream/notion-to-google-calendar/` (called `<tool>/`).

## Overview

Replace the one-way, create-only demo sync with a config-driven two-way sync for daily use, between the Notion "Todos" database and a dedicated "Notion Tasks" Google Calendar. Date-only tasks become all-day entries and tasks with a time become timed entries. Calendar changes are read incrementally with `syncToken`. A pure `planActions` compares Notion, the calendar delta, and a stored baseline to decide every write, which prevents echo loops.

## Current State Analysis

- Single file `server.js` (267 lines): create-only sync, unfiltered query of 100 pages, `primary` calendar, timed 09:00 UTC events (`server.js:53-171`).
- State is `{ lastSyncAt, syncedPageIds[] }` with no event IDs (`server.js:28-41`).
- Config is env-only; poll is `setInterval` at 60 s, only when `NOTION_DB_ID` is set (`server.js:247-262`).
- No tests, no lint. `AGENTS.md` and `README.md` describe a 60 s demo.
- This worktree has no `node_modules`. Run `npm install` in `<tool>/` first.

### Key Discoveries:
- SDK 1.8.0 throws `Error("HTTP error! status: <code>, body: <text>")` on any non-2xx response; the status is only in the message. `fetch` gets no timeout or abort signal, and `makeProxyRequest` forwards no extra options (research finding 4). Timeouts must be a `Promise.race`, and a timed-out request may still finish in the background.
- A `DELETE` body is dropped and a `204` reply is an empty string.
- Notion `Todos` has `Name`, `Due`, `Status`, `Tags`, `Duration Minutes` (research finding 8). The old default `Due date` does not exist.
- Notion `status` and `select` properties filter with different keys; `notion.statusPropertyType` covers both.
- Google all-day `end.date` is exclusive. All-day reminder minutes count back from 00:00 of the start date ("day before 18:00" = 360). Confirm in Phase 2.
- Google `events.list` with `syncToken` returns only changes, always including cancelled events, and cannot be combined with `timeMin`, `q`, or `updatedMin`. An expired token returns HTTP 410. `nextSyncToken` is on the last page only.

## Desired End State

Active tasks (Pending, In progress, On-hold) with `Due` today or later appear in "Notion Tasks": all-day for date-only values, timed for values with a time, ranges respected, with reminders of the matching kind. Title, date, and time edits sync both ways at startup, every 30 minutes, and on demand. Runs never overlap and a stale run cannot block the next. Verify with `npm test` plus each phase's manual checks.

## What We're NOT Doing

- Syncing status, tags, or reminders from Calendar to Notion; creating Notion pages from Calendar.
- Multiple databases, calendars, or users; production Pipedream environment; webhooks.
- Process supervision (`launchd`/`pm2`) and a health route.
- Handling recurring events created in Calendar (they are left alone).
- Reading or committing `.env`.

## Implementation Approach

Pure logic lives in small modules tested with `node:test`; provider calls sit behind thin clients that tests can stub.

```text
<tool>/
├── server.js            # routes, scheduler, lock wiring, shutdown
├── config.js            # defaults, env overrides, zod schema
├── sync.config.json     # committed config (no secrets)
├── proxy.js             # Pipedream proxy client: accounts, timeout, retry
├── lock.js              # run lock with stale detection
├── reminders.js         # presets, minutes, per-tag resolution
├── dates.js             # zone-aware date/time helpers
├── mapping.js           # Notion <-> Calendar field mapping, comparison
├── notion.js            # query, get, update, markDropped
├── calendar.js          # ensure calendar, create/patch/delete, listChanges
├── reconcile.js         # pure planActions
├── state.js             # sync-state.json, atomic writes
├── sync.js              # one run: fetch, plan, execute, save
├── legacy.js            # old primary-calendar entries
├── scripts/proxy-spike.js
└── test/*.test.js
```

Phase 1 proves `PATCH`, `DELETE`, calendar create, and `syncToken` work through the proxy; if they do not, stop and revisit the design.

---

## Phase 1: Config, proxy client, run lock and scheduler, proxy spike

### Overview
`zod`-validated config drives the app. All provider calls use one proxy client with timeouts and retries. Runs start at boot, never overlap, and survive a hung run. Shutdown is graceful.

### Changes Required:

- [x] 1.1 Dependencies and scripts

**File**: `<tool>/package.json`

```diff
   "scripts": {
-    "dev": "node server.js"
+    "dev": "node server.js",
+    "test": "node --test"
   },
   "dependencies": {
     "@pipedream/sdk": "^1.4.0",
     "dotenv": "^16.4.0",
-    "express": "^4.21.0"
+    "express": "^4.21.0",
+    "zod": "^3.24.0"
   }
```

Install with `npm install zod@^3.24.0` so `package-lock.json` updates. The schema below uses only APIs shared by zod 3 and 4 (`safeParse`, `.strict()`, `z.record(key, value)`, `superRefine` with `code: 'custom'`).

- [x] 1.2 Reminders module

**File**: `<tool>/reminders.js` (new)

```js
export const PRESETS = {
  light: {
    allDay: [{ method: 'popup', daysBefore: 1, at: '18:00' }],
    timed: [{ method: 'popup', minutesBefore: 10 }],
  },
  standard: {
    allDay: [{ method: 'popup', daysBefore: 1, at: '18:00' }, { method: 'popup', daysBefore: 1, at: '09:00' }],
    timed: [{ method: 'popup', minutesBefore: 60 }, { method: 'popup', minutesBefore: 10 }],
  },
  heavy: {
    allDay: [
      { method: 'popup', daysBefore: 1, at: '18:00' },
      { method: 'popup', daysBefore: 1, at: '09:00' },
      { method: 'popup', daysBefore: 2, at: '09:00' },
      { method: 'email', daysBefore: 1, at: '09:00' },
    ],
    timed: [
      { method: 'popup', minutesBefore: 60 },
      { method: 'popup', minutesBefore: 10 },
      { method: 'popup', minutesBefore: 1440 },
      { method: 'email', minutesBefore: 1440 },
    ],
  },
};

export function toMinutes(r) {
  if (r.minutesBefore !== undefined) return r.minutesBefore;
  const [h, m] = r.at.split(':').map(Number);
  return r.daysBefore * 1440 - (h * 60 + m);
}

export function lookup(cfg, ref, kind) {
  if (Array.isArray(ref)) return ref;
  const custom = cfg.presets?.[ref];
  if (custom) return Array.isArray(custom) ? custom : custom[kind];
  return PRESETS[ref]?.[kind];
}

export function presetErrors(cfg) {
  const errs = [];
  const check = (ref, kind, label) => {
    if (ref === undefined) return;
    const list = lookup(cfg, ref, kind);
    if (!Array.isArray(list)) return errs.push(`${label}: unknown preset "${ref}" for ${kind}`);
    if (list.length > 5) errs.push(`${label}: max 5 reminders`);
    if (kind === 'timed' && list.some((r) => r.minutesBefore === undefined)) errs.push(`${label}: timed reminders need minutesBefore`);
  };
  for (const kind of ['allDay', 'timed']) {
    check(cfg.default?.[kind], kind, `default.${kind}`);
    for (const [tag, o] of Object.entries(cfg.byTag ?? {})) check(o[kind], kind, `byTag.${tag}.${kind}`);
  }
  return errs;
}

export function resolveReminders(task, cfg, kind) {
  const tag = task.tags.find((t) => cfg.byTag?.[t]?.[kind] !== undefined);
  const list = lookup(cfg, tag ? cfg.byTag[tag][kind] : cfg.default[kind], kind);
  return { useDefault: false, overrides: list.map((r) => ({ method: r.method, minutes: toMinutes(r) })) };
}
```

A custom preset is either one list (used for both kinds, so it must use `minutesBefore` if a timed entry can hit it) or `{ allDay, timed }`.

- [x] 1.3 Config loader

**File**: `<tool>/config.js` (new), `<tool>/sync.config.json` (new)

```js
import fs from 'fs';
import { z } from 'zod';
import { presetErrors } from './reminders.js';

const FILE = new URL('./sync.config.json', import.meta.url);

export const DEFAULTS = {
  pollIntervalMinutes: 30,
  runOnStart: true,
  staleLockMinutes: 15,
  timeZone: 'Asia/Manila',
  pipedream: { userId: 'demo-user-1' },
  http: { timeoutSeconds: 30, maxRetries: 3 },
  notion: {
    databaseId: '',
    titleProperty: 'Name',
    dateProperty: 'Due',
    statusProperty: 'Status',
    statusPropertyType: 'status',
    tagsProperty: 'Tags',
    durationProperty: 'Duration Minutes',
    statuses: ['Pending', 'In progress', 'On-hold'],
    droppedStatus: 'Archived/Dropped',
  },
  calendar: { name: 'Notion Tasks', defaultDurationMinutes: 60 },
  reminders: { default: { allDay: 'standard', timed: 'standard' }, byTag: {}, presets: {} },
  twoWay: { enabled: true, onEventDeleted: 'markDropped' },
};

const isZone = (tz) => {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
};
const method = z.enum(['popup', 'email']);
const relative = z.object({ method, minutesBefore: z.number().int().min(0).max(40320) }).strict();
const dayAt = z.object({ method, daysBefore: z.number().int().min(1).max(28), at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/) }).strict();
const allDayList = z.array(z.union([relative, dayAt])).max(5);
const timedList = z.array(relative).max(5);
const allDayRef = z.union([z.string().min(1), allDayList]);
const timedRef = z.union([z.string().min(1), timedList]);
const name = z.string().min(1);

export const Schema = z.object({
  pollIntervalMinutes: z.number().refine((n) => n === 0 || n >= 1, 'must be 0 (off) or at least 1'),
  runOnStart: z.boolean(),
  staleLockMinutes: z.number().min(1),
  timeZone: z.string().refine(isZone, 'not a valid IANA time zone'),
  pipedream: z.object({ userId: name }).strict(),
  http: z.object({ timeoutSeconds: z.number().min(1), maxRetries: z.number().int().min(0).max(5) }).strict(),
  notion: z.object({
    databaseId: z.string(),
    titleProperty: name,
    dateProperty: name,
    statusProperty: name,
    statusPropertyType: z.enum(['status', 'select']),
    tagsProperty: name,
    durationProperty: name,
    statuses: z.array(name).min(1),
    droppedStatus: name,
  }).strict(),
  calendar: z.object({ name, defaultDurationMinutes: z.number().int().min(1) }).strict(),
  reminders: z.object({
    default: z.object({ allDay: allDayRef, timed: timedRef }).strict(),
    byTag: z.record(z.string(), z.object({ allDay: allDayRef.optional(), timed: timedRef.optional() }).strict()),
    presets: z.record(z.string(), z.union([allDayList, z.object({ allDay: allDayList.optional(), timed: timedList.optional() }).strict()])),
  }).strict(),
  twoWay: z.object({ enabled: z.boolean(), onEventDeleted: z.enum(['markDropped', 'ignore']) }).strict(),
}).strict().superRefine((cfg, ctx) => {
  for (const message of presetErrors(cfg.reminders)) ctx.addIssue({ code: 'custom', path: ['reminders'], message });
});

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const merge = (a, b) =>
  Object.fromEntries(
    [...new Set([...Object.keys(a), ...Object.keys(b)])].map((k) => [
      k,
      isObj(a[k]) && isObj(b[k]) ? merge(a[k], b[k]) : (b[k] ?? a[k]),
    ])
  );

export function loadConfig({ env = process.env, file = FILE } = {}) {
  const fromFile = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const cfg = merge(DEFAULTS, fromFile);
  if (env.POLL_INTERVAL_MINUTES) cfg.pollIntervalMinutes = Number(env.POLL_INTERVAL_MINUTES);
  if (env.SYNC_TIME_ZONE) cfg.timeZone = env.SYNC_TIME_ZONE;
  if (env.PIPEDREAM_USER_ID) cfg.pipedream.userId = env.PIPEDREAM_USER_ID;
  if (env.NOTION_DATABASE_ID) cfg.notion.databaseId = env.NOTION_DATABASE_ID;
  if (env.NOTION_TITLE_PROPERTY) cfg.notion.titleProperty = env.NOTION_TITLE_PROPERTY;
  if (env.NOTION_DATE_PROPERTY) cfg.notion.dateProperty = env.NOTION_DATE_PROPERTY;
  const r = Schema.safeParse(cfg);
  if (!r.success) {
    const lines = r.error.issues.map((i) => `- ${i.path.join('.') || '(root)'}: ${i.message}`);
    throw new Error(`Invalid config:\n${lines.join('\n')}`);
  }
  return r.data;
}
```

`sync.config.json`:

```json
{
  "pollIntervalMinutes": 30,
  "runOnStart": true,
  "timeZone": "Asia/Manila",
  "notion": { "databaseId": "8b56a66a74b0470aa8bfaf8dabd78b87", "dateProperty": "Due" },
  "reminders": { "byTag": { "Foundation Task": { "allDay": "heavy", "timed": "heavy" } } }
}
```

- [x] 1.4 Proxy client

**File**: `<tool>/proxy.js` (new)

```js
const RETRYABLE = new Set([429, 500, 502, 503, 504]);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
export const statusOf = (err) => Number(/status: (\d{3})/.exec(err?.message ?? '')?.[1]) || null;

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`Request timed out after ${ms} ms`), { code: 'TIMEOUT' })), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function createProxy(pd, userId, http, { sleep = wait } = {}) {
  const ms = http.timeoutSeconds * 1000;
  const accounts = new Map();

  async function account(slug) {
    if (!accounts.has(slug)) {
      const resp = await withTimeout(pd.getAccounts({ external_user_id: userId }), ms);
      const a = (resp?.data || []).find((x) => x.app?.name_slug === slug);
      if (!a) throw new Error(`No ${slug} account connected for user ${userId}.`);
      accounts.set(slug, a);
    }
    return accounts.get(slug);
  }

  return {
    reset: () => accounts.clear(),
    async request(slug, url, { method = 'GET', body, idempotent = method !== 'POST' } = {}) {
      const a = await account(slug);
      const headers = { 'Content-Type': 'application/json', ...(slug === 'notion' && { 'Notion-Version': '2022-06-28' }) };
      const options = { method, headers, ...(body !== undefined && { body: JSON.stringify(body) }) };
      for (let attempt = 0; ; attempt++) {
        try {
          return await withTimeout(
            pd.makeProxyRequest({ searchParams: { external_user_id: userId, account_id: a.id } }, { url, options }),
            ms
          );
        } catch (err) {
          err.status ??= statusOf(err);
          const retry = err.status === 429 || (idempotent && (err.code === 'TIMEOUT' || RETRYABLE.has(err.status)));
          if (!retry || attempt >= http.maxRetries) throw err;
          await sleep(Math.min(30_000, 500 * 2 ** attempt) + Math.floor(Math.random() * 250));
        }
      }
    },
  };
}
```

Retry policy (design): `GET`, `PATCH`, `DELETE`, and read-only `POST` (pass `idempotent: true`) retry on timeout, 429, and 5xx. Creating `POST`s retry on 429 only, so a create that already succeeded is not repeated.

- [x] 1.5 Run lock

**File**: `<tool>/lock.js` (new)

```js
import { randomUUID } from 'crypto';

export function createLock({ staleMs, now = Date.now, log = console }) {
  let held = null;
  return {
    acquire() {
      if (held && now() - held.startedAt < staleMs) return null;
      if (held) log.warn(`[lock] run ${held.runId} held the lock ${Math.round((now() - held.startedAt) / 60000)} min; superseding`);
      held = { runId: randomUUID(), startedAt: now() };
      return held.runId;
    },
    holds: (runId) => held?.runId === runId,
    release(runId) { if (held?.runId === runId) held = null; },
    current: () => (held ? { ...held } : null),
  };
}
```

- [x] 1.6 Server: config, proxy, scheduler, shutdown

**File**: `<tool>/server.js`
**Changes**: replace lines 11-24 and 247-267; route the old helpers through `proxy.request` (drop `getAccountBySlug`); keep the old `syncTasks` body until Phase 2.

```diff
-const pd = createBackendClient({ ... });
-const USER_ID = 'demo-user-1';
-const SYNC_STATE_FILE = path.resolve('synced-tasks.json');
-const NOTION_DB_ID = process.env.NOTION_DATABASE_ID;
-const NOTION_TITLE_PROP = process.env.NOTION_TITLE_PROPERTY || 'Name';
-const NOTION_DATE_PROP = process.env.NOTION_DATE_PROPERTY || 'Due date';
+import { loadConfig } from './config.js';
+import { createProxy } from './proxy.js';
+import { createLock } from './lock.js';
+
+const config = loadConfig();
+const pd = createBackendClient({ ... });
+const USER_ID = config.pipedream.userId;
+const proxy = createProxy(pd, USER_ID, config.http);
+const lock = createLock({ staleMs: config.staleLockMinutes * 60_000 });
+const SYNC_STATE_FILE = path.resolve('synced-tasks.json');
+const NOTION_DB_ID = config.notion.databaseId;
+const NOTION_TITLE_PROP = config.notion.titleProperty;
+const NOTION_DATE_PROP = config.notion.dateProperty;
```

`queryNotionDatabase` becomes `proxy.request('notion', url, { method: 'POST', body: { page_size: 100 }, idempotent: true })`; `createCalendarEvent` becomes `proxy.request('google_calendar', url, { method: 'POST', body: eventBody })`.

Run, schedule, shutdown:

```js
const runInfo = { lastRunStartedAt: null, lastRunFinishedAt: null };
let stopping = false;
let current = Promise.resolve();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function runSync(trigger) {
  const runId = lock.acquire();
  if (!runId) return Promise.reject(Object.assign(new Error('Sync already running'), { code: 'BUSY' }));
  const guard = () => {
    if (stopping || !lock.holds(runId)) throw Object.assign(new Error('Run stopped or superseded'), { code: 'ABORTED' });
  };
  const started = Date.now();
  runInfo.lastRunStartedAt = new Date(started).toISOString();
  proxy.reset();
  current = (async () => {
    try {
      const summary = await syncTasks({ guard });
      console.log(`[${trigger}] ${JSON.stringify(summary)} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
      return summary;
    } finally {
      if (lock.holds(runId)) runInfo.lastRunFinishedAt = new Date().toISOString();
      lock.release(runId);
    }
  })();
  return current;
}

function tick(trigger) {
  runSync(trigger).catch((err) => {
    if (err.code !== 'BUSY') console.error(`[${trigger}] sync error:`, err.message);
  });
}

let timer;
if (NOTION_DB_ID && config.pollIntervalMinutes > 0) {
  timer = setInterval(() => tick('auto-poll'), config.pollIntervalMinutes * 60_000);
  if (config.runOnStart) tick('startup');
  console.log(`Auto-polling every ${config.pollIntervalMinutes} min`);
}

const server = app.listen(PORT, () => console.log(`Notion ↔ Google Calendar sync running at http://localhost:${PORT}`));

async function shutdown(signal) {
  console.log(`[shutdown] ${signal}: stopping`);
  stopping = true;
  clearInterval(timer);
  await Promise.race([current.catch(() => {}), sleep(10_000)]);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2_000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
```

Routes: `POST /api/sync` awaits `runSync('manual')`, returns `409` for `BUSY` and `503` for `ABORTED`. `GET /api/sync-status` adds `pollIntervalMinutes`, `running: Boolean(lock.current())`, `lastRunStartedAt`, `lastRunFinishedAt`.

- [x] 1.7 UI badge

**File**: `<tool>/public/index.html`
**Changes**: in `loadSyncStatus` (~line 103):

```diff
-        if (data.databaseId) {
-          pollBadge.textContent = 'Active (60s)';
+        if (data.databaseId && data.pollIntervalMinutes > 0) {
+          pollBadge.textContent = `${data.running ? 'Running' : 'Active'} (every ${data.pollIntervalMinutes} min)`;
```

and set `#last-sync` from `data.lastRunFinishedAt`.

- [x] 1.8 Proxy spike

**File**: `<tool>/scripts/proxy-spike.js` (new). Run from `<tool>/` with `node scripts/proxy-spike.js [throwawayNotionPageId]`. It uses a temporary calendar, so `primary` is not touched, and prints no secrets.

```js
import 'dotenv/config';
import { createBackendClient } from '@pipedream/sdk';
import { loadConfig } from '../config.js';
import { createProxy } from '../proxy.js';

const cfg = loadConfig();
const pd = createBackendClient({
  credentials: { clientId: process.env.PIPEDREAM_CLIENT_ID, clientSecret: process.env.PIPEDREAM_CLIENT_SECRET },
  projectId: process.env.PIPEDREAM_PROJECT_ID,
  environment: process.env.PIPEDREAM_ENVIRONMENT || 'development',
});
const proxy = createProxy(pd, cfg.pipedream.userId, { ...cfg.http, maxRetries: 0 });
const G = 'https://www.googleapis.com/calendar/v3';
const step = async (label, fn) => {
  try { console.log('ok  ', label, await fn()); } catch (err) { console.log('FAIL', label, err.status ?? '', err.message.slice(0, 200)); }
};

let cal, ev;
await step('create calendar', async () => (cal = await proxy.request('google_calendar', `${G}/calendars`, { method: 'POST', body: { summary: 'notion-sync-spike' } })).id);
const events = `${G}/calendars/${encodeURIComponent(cal?.id)}/events`;
await step('create event', async () => (ev = await proxy.request('google_calendar', events, { method: 'POST', body: { summary: 'spike', start: { date: '2099-01-01' }, end: { date: '2099-01-02' } } })).id);
await step('patch event', async () => (await proxy.request('google_calendar', `${events}/${ev?.id}`, { method: 'PATCH', body: { summary: 'spike2' } })).summary);
await step('syncToken delta', async () => {
  const full = await proxy.request('google_calendar', `${events}?maxResults=50`);
  const delta = await proxy.request('google_calendar', `${events}?syncToken=${encodeURIComponent(full.nextSyncToken)}`);
  return `token ok, ${delta.items?.length ?? 0} changed`;
});
await step('delete event', async () => JSON.stringify(await proxy.request('google_calendar', `${events}/${ev?.id}`, { method: 'DELETE' })));
await step('expect FAIL 404', async () => proxy.request('google_calendar', `${events}/does-not-exist`));
await step('delete calendar', async () => JSON.stringify(await proxy.request('google_calendar', `${G}/calendars/${encodeURIComponent(cal?.id)}`, { method: 'DELETE' })));

const pageId = process.argv[2];
if (pageId) {
  const N = `https://api.notion.com/v1/pages/${pageId}`;
  const prop = cfg.notion.titleProperty;
  const title = (text) => ({ properties: { [prop]: { title: [{ text: { content: text } }] } } });
  let original = '';
  await step('notion get', async () => (original = (await proxy.request('notion', N)).properties[prop].title.map((t) => t.plain_text).join('')));
  await step('notion patch', async () => (await proxy.request('notion', N, { method: 'PATCH', body: title('spike') })).id);
  await step('notion restore', async () => (await proxy.request('notion', N, { method: 'PATCH', body: title(original) })).id);
}
```

- [x] 1.9 Tests

**File**: `<tool>/test/config.test.js`, `<tool>/test/reminders.test.js`, `<tool>/test/proxy.test.js`, `<tool>/test/lock.test.js` (new)

```js
// config.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { loadConfig } from '../config.js';

const none = new URL('./does-not-exist.json', import.meta.url);
const withFile = (json) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-')), 'sync.config.json');
  fs.writeFileSync(file, JSON.stringify(json));
  return file;
};
const load = (env = {}) => loadConfig({ env, file: none });

test('defaults', () => {
  const c = load();
  assert.equal(c.pollIntervalMinutes, 30);
  assert.equal(c.staleLockMinutes, 15);
  assert.deepEqual(c.notion.statuses, ['Pending', 'In progress', 'On-hold']);
});
test('env overrides', () => {
  const c = load({ POLL_INTERVAL_MINUTES: '5', NOTION_DATABASE_ID: 'abc', PIPEDREAM_USER_ID: 'me' });
  assert.deepEqual([c.pollIntervalMinutes, c.notion.databaseId, c.pipedream.userId], [5, 'abc', 'me']);
});
test('rejects bad interval and time zone with paths', () => {
  assert.throws(() => load({ POLL_INTERVAL_MINUTES: '0.2' }), /pollIntervalMinutes/);
  assert.throws(() => load({ SYNC_TIME_ZONE: 'Nope/Zone' }), /timeZone/);
});
test('rejects unknown keys and unknown presets', () => {
  assert.throws(() => loadConfig({ env: {}, file: withFile({ pollIntervalMinute: 5 }) }), /nrecognized/);
  assert.throws(() => loadConfig({ env: {}, file: withFile({ reminders: { default: { allDay: 'nope' } } }) }), /unknown preset "nope"/);
});
test('file values are merged over defaults', () => {
  const c = loadConfig({ env: {}, file: withFile({ notion: { databaseId: 'db' } }) });
  assert.deepEqual([c.notion.databaseId, c.notion.titleProperty], ['db', 'Name']);
});
```

```js
// reminders.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveReminders, presetErrors } from '../reminders.js';

const cfg = { default: { allDay: 'standard', timed: 'standard' }, byTag: { 'Foundation Task': { allDay: 'heavy' } }, presets: {} };
const mins = (r) => r.overrides.map((o) => o.minutes);

test('standard all-day = 360 and 900', () => assert.deepEqual(mins(resolveReminders({ tags: [] }, cfg, 'allDay')), [360, 900]));
test('standard timed = 60 and 10', () => assert.deepEqual(mins(resolveReminders({ tags: [] }, cfg, 'timed')), [60, 10]));
test('byTag applies per kind', () => {
  assert.equal(resolveReminders({ tags: ['Foundation Task'] }, cfg, 'allDay').overrides.length, 4);
  assert.deepEqual(mins(resolveReminders({ tags: ['Foundation Task'] }, cfg, 'timed')), [60, 10]);
});
test('custom preset overrides a built-in name', () => {
  const c = { ...cfg, presets: { standard: [{ method: 'popup', minutesBefore: 5 }] } };
  assert.deepEqual(resolveReminders({ tags: [] }, c, 'timed').overrides, [{ method: 'popup', minutes: 5 }]);
});
test('timed preset must use minutesBefore', () => {
  const c = { ...cfg, presets: { x: [{ method: 'popup', daysBefore: 1, at: '09:00' }] }, default: { allDay: 'x', timed: 'x' } };
  assert.match(presetErrors(c).join(), /timed reminders need minutesBefore/);
});
```

```js
// proxy.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { createProxy } from '../proxy.js';

const http = { timeoutSeconds: 1, maxRetries: 3 };
const opts = { sleep: async () => {} };
const fail = (s) => new Error(`HTTP error! status: ${s}, body: x`);
const fakePd = (responses) => ({
  calls: 0,
  getAccounts: async () => ({ data: [{ id: 'a1', app: { name_slug: 'google_calendar' } }] }),
  async makeProxyRequest() {
    this.calls++;
    const r = responses.shift();
    if (r instanceof Error) throw r;
    return r;
  },
});

test('GET retried on 503', async () => {
  const pd = fakePd([fail(503), { ok: 1 }]);
  assert.deepEqual(await createProxy(pd, 'u', http, opts).request('google_calendar', 'x'), { ok: 1 });
  assert.equal(pd.calls, 2);
});
test('create POST not retried on 503', async () => {
  const pd = fakePd([fail(503), { ok: 1 }]);
  await assert.rejects(createProxy(pd, 'u', http, opts).request('google_calendar', 'x', { method: 'POST' }), (e) => e.status === 503);
  assert.equal(pd.calls, 1);
});
test('POST retried on 429', async () => {
  const pd = fakePd([fail(429), { ok: 1 }]);
  await createProxy(pd, 'u', http, opts).request('google_calendar', 'x', { method: 'POST' });
  assert.equal(pd.calls, 2);
});
test('404 not retried and exposes status', async () => {
  const pd = fakePd([fail(404)]);
  await assert.rejects(createProxy(pd, 'u', http, opts).request('google_calendar', 'x'), (e) => e.status === 404);
});
test('gives up after maxRetries', async () => {
  const pd = fakePd([fail(500), fail(500), fail(500), fail(500)]);
  await assert.rejects(createProxy(pd, 'u', http, opts).request('google_calendar', 'x'));
  assert.equal(pd.calls, 4);
});
test('timeout retried for GET', async () => {
  const pd = fakePd([new Promise(() => {}), { ok: 1 }]);
  const r = await createProxy(pd, 'u', { timeoutSeconds: 0.01, maxRetries: 1 }, opts).request('google_calendar', 'x');
  assert.deepEqual(r, { ok: 1 });
});
```

```js
// lock.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { createLock } from '../lock.js';

const setup = () => {
  let t = 0;
  return { lock: createLock({ staleMs: 1000, now: () => t, log: { warn() {} } }), advance: (ms) => (t += ms) };
};

test('second acquire fails while fresh', () => {
  const { lock } = setup();
  assert.ok(lock.acquire());
  assert.equal(lock.acquire(), null);
});
test('release frees the lock', () => {
  const { lock } = setup();
  lock.release(lock.acquire());
  assert.ok(lock.acquire());
});
test('stale lock is superseded and old run loses it', () => {
  const { lock, advance } = setup();
  const old = lock.acquire();
  advance(1001);
  const next = lock.acquire();
  assert.ok(next && next !== old);
  assert.equal(lock.holds(old), false);
  lock.release(old);
  assert.equal(lock.holds(next), true);
});
```

### Success Criteria:

#### Automated Verification:
- [x] Tests pass: `cd tools/pipedream/notion-to-google-calendar && npm install && npm test`
- [x] Bad config exits non-zero with a readable message: `POLL_INTERVAL_MINUTES=0.2 node -e "import('./config.js').then(m=>m.loadConfig())"`

#### Manual Verification:
- [ ] `node scripts/proxy-spike.js <throwawayPageId>` prints `ok` for every step except `expect FAIL 404`, which shows status `404`. Record the results in `research.md` (open question on `PATCH`/`DELETE` and status pass-through).
- [ ] `npm run dev` logs a startup run; `curl -s localhost:3000/api/sync-status` shows `pollIntervalMinutes: 30` and last-run times; Ctrl-C logs `[shutdown] SIGINT` and exits

**Implementation Note**: Pause after this phase. If `PATCH`, `DELETE`, calendar create, or `syncToken` fail through the proxy, stop and revisit `design.md`.

---

## Phase 2: Notion → Calendar create (filtered query, all-day and timed mapping, reminders, dedicated calendar, atomic state)

### Overview
A filtered, paginated Notion query feeds entries into an auto-created "Notion Tasks" calendar. Date-only tasks become all-day, tasks with a time become timed, each with reminders of the matching kind. The new state file is written atomically.

### Changes Required:

- [x] 2.1 Date helpers

**File**: `<tool>/dates.js` (new)

```js
const OFFSET = /(Z|[+-]\d{2}:\d{2})$/;
export const iso = (ms) => new Date(ms).toISOString();
export const dateOnly = (s) => (s ? s.slice(0, 10) : null);

export function todayInZone(tz, now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(now);
}

export function addDays(date, n) {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export function wallInZone(ms, tz) {
  const f = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`;
}

const offsetMs = (ms, tz) => Date.parse(`${wallInZone(ms, tz)}Z`) - (ms - (((ms % 1000) + 1000) % 1000));

export function zonedWallToInstant(wall, tz) {
  const guess = Date.parse(`${wall.slice(0, 19)}Z`);
  const first = guess - offsetMs(guess, tz);
  return guess - offsetMs(first, tz);
}

export function toInstant(value, tz) {
  return OFFSET.test(value) ? Date.parse(value) : zonedWallToInstant(value, tz);
}
```

- [x] 2.2 Field mapping

**File**: `<tool>/mapping.js` (new)

```js
import { addDays, dateOnly, iso, toInstant, wallInZone } from './dates.js';

export function taskFields(t, cfg) {
  const isDatetime = t.start.includes('T');
  if (!isDatetime) {
    return { title: t.title, isDatetime, start: dateOnly(t.start), end: t.end ? dateOnly(t.end) : null, derivedEnd: false, timeZone: null };
  }
  const tz = t.timeZone ?? cfg.timeZone;
  const start = toInstant(t.start, tz);
  const minutes = t.durationMinutes ?? cfg.calendar.defaultDurationMinutes;
  const end = t.end ? toInstant(t.end, tz) : start + minutes * 60_000;
  return { title: t.title, isDatetime, start: iso(start), end: iso(end), derivedEnd: !t.end, timeZone: tz };
}

export function toEventTimes(f) {
  if (!f.isDatetime) return { start: { date: f.start }, end: { date: addDays(f.end ?? f.start, 1) } };
  return {
    start: { dateTime: wallInZone(Date.parse(f.start), f.timeZone), timeZone: f.timeZone },
    end: { dateTime: wallInZone(Date.parse(f.end), f.timeZone), timeZone: f.timeZone },
  };
}

export const sameFields = (a, b) =>
  a.title === b.title && a.isDatetime === b.isDatetime && a.start === b.start && (a.end ?? null) === (b.end ?? null);
```

Baselines store the normalized fields: dates as `YYYY-MM-DD`, datetimes as UTC ISO instants, so values written in any zone or offset compare exactly.

- [x] 2.3 Notion client

**File**: `<tool>/notion.js` (new)

```js
const BASE = 'https://api.notion.com/v1';

export function buildFilter(cfg, today) {
  const n = cfg.notion;
  return {
    and: [
      { or: n.statuses.map((s) => ({ property: n.statusProperty, [n.statusPropertyType]: { equals: s } })) },
      { property: n.dateProperty, date: { on_or_after: today } },
    ],
  };
}

export function toTask(page, cfg) {
  const p = page.properties ?? {};
  const n = cfg.notion;
  const d = p[n.dateProperty]?.date;
  return {
    pageId: page.id,
    url: page.url,
    title: (p[n.titleProperty]?.title ?? []).map((t) => t.plain_text).join(''),
    start: d?.start ?? null,
    end: d?.end ?? null,
    timeZone: d?.time_zone ?? null,
    status: p[n.statusProperty]?.[n.statusPropertyType]?.name ?? null,
    tags: (p[n.tagsProperty]?.multi_select ?? []).map((t) => t.name),
    durationMinutes: p[n.durationProperty]?.number ?? null,
    archived: Boolean(page.archived || page.in_trash),
  };
}

export function createNotion(proxy, cfg) {
  const call = (url, opts) => proxy.request('notion', url, opts);
  return {
    async queryTasks(today) {
      const out = [];
      let cursor;
      do {
        const body = { page_size: 100, filter: buildFilter(cfg, today), ...(cursor && { start_cursor: cursor }) };
        const r = await call(`${BASE}/databases/${cfg.notion.databaseId}/query`, { method: 'POST', body, idempotent: true });
        out.push(...(r.results ?? []).map((pg) => toTask(pg, cfg)));
        cursor = r.has_more ? r.next_cursor : undefined;
      } while (cursor);
      return out.filter((t) => t.title && t.start);
    },
    async getTask(pageId) {
      return toTask(await call(`${BASE}/pages/${pageId}`), cfg);
    },
  };
}
```

- [x] 2.4 Calendar client (create)

**File**: `<tool>/calendar.js` (new)

```js
import { toEventTimes } from './mapping.js';

const BASE = 'https://www.googleapis.com/calendar/v3';
const eventsUrl = (calendarId) => `${BASE}/calendars/${encodeURIComponent(calendarId)}/events`;

export function createCalendar(proxy) {
  const call = (url, opts) => proxy.request('google_calendar', url, opts);
  return {
    async ensureCalendar(name, timeZone) {
      const list = await call(`${BASE}/users/me/calendarList?maxResults=250`);
      const found = (list.items ?? []).find((c) => c.summary === name);
      if (found) return found.id;
      return (await call(`${BASE}/calendars`, { method: 'POST', body: { summary: name, timeZone } })).id;
    },
    async createEvent(calendarId, task, fields, reminders) {
      return call(eventsUrl(calendarId), {
        method: 'POST',
        body: {
          summary: fields.title,
          description: `Synced from Notion: ${task.url ?? ''}`,
          ...toEventTimes(fields),
          reminders,
          extendedProperties: { private: { notionPageId: task.pageId } },
        },
      });
    },
    async createManualEvent(calendarId, { title, date, timeZone }) {
      const start = Date.parse(date);
      const times = toEventTimes({ isDatetime: true, start: new Date(start).toISOString(), end: new Date(start + 3_600_000).toISOString(), timeZone });
      return call(eventsUrl(calendarId), { method: 'POST', body: { summary: title, description: 'Manual entry', ...times } });
    },
  };
}
```

Export `eventsUrl` for Phase 3.

- [x] 2.5 State

**File**: `<tool>/state.js` (new)

```js
import fs from 'fs';
import path from 'path';

const FILE = path.resolve('sync-state.json');
export const emptyState = () => ({ lastRunStartedAt: null, lastRunFinishedAt: null, calendarId: null, syncToken: null, pages: {} });

export function loadState(file = FILE) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (err) {
    if (err.code === 'ENOENT') return emptyState();
    throw err;
  }
  try { return { ...emptyState(), ...JSON.parse(raw) }; } catch {
    throw new Error(`${file} is not valid JSON. Fix or delete it (entries are re-adopted on the next run).`);
  }
}

export function saveState(state, file = FILE) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, file);
}
```

- [x] 2.6 Orchestrator (create only)

**File**: `<tool>/sync.js` (new)

```js
import { todayInZone } from './dates.js';
import { taskFields } from './mapping.js';
import { resolveReminders } from './reminders.js';

export const emptySummary = () => ({ created: 0, updated: 0, deleted: 0, pulled: 0, conflicts: 0, errors: [] });
export const kindOf = (fields) => (fields.isDatetime ? 'timed' : 'allDay');
export const formatSummary = (s) =>
  `created=${s.created} updated=${s.updated} deleted=${s.deleted} pulled=${s.pulled} conflicts=${s.conflicts} errors=${s.errors.length}`;

export function createSync({ cfg, notion, calendar, state, save }) {
  return async function sync({ guard }) {
    const summary = emptySummary();
    if (!cfg.notion.databaseId) throw new Error('notion.databaseId is not set');
    if (!state.calendarId) {
      guard();
      state.calendarId = await calendar.ensureCalendar(cfg.calendar.name, cfg.timeZone);
      save(state);
    }
    const tasks = await notion.queryTasks(todayInZone(cfg.timeZone));
    for (const t of tasks) {
      if (state.pages[t.pageId]) continue;
      const fields = taskFields(t, cfg);
      guard();
      try {
        const ev = await calendar.createEvent(state.calendarId, t, fields, resolveReminders(t, cfg.reminders, kindOf(fields)));
        state.pages[t.pageId] = { eventId: ev.id, baseline: fields };
        save(state);
        summary.created++;
      } catch (err) {
        summary.errors.push({ pageId: t.pageId, action: 'create', error: err.message });
      }
    }
    return summary;
  };
}
```

`guard()` sits outside the per-item `try`, so an aborted or superseded run stops instead of logging an item error.

- [x] 2.7 Server wiring

**File**: `<tool>/server.js`
**Changes**: delete `loadSyncedTasks`, `saveSyncedTasks`, `syncState`, `queryNotionDatabase`, `extractTaskFromPage`, `createCalendarEvent`, the old `syncTasks`, and the `SYNC_STATE_FILE`/`NOTION_*` constants. Wire the modules and move last-run times into state.

```js
import { loadState, saveState } from './state.js';
import { createNotion } from './notion.js';
import { createCalendar } from './calendar.js';
import { createSync, formatSummary } from './sync.js';

const state = loadState();
const notion = createNotion(proxy, config);
const calendar = createCalendar(proxy);
const syncTasks = createSync({ cfg: config, notion, calendar, state, save: saveState });
```

In `runSync`: set `state.lastRunStartedAt` / `state.lastRunFinishedAt` instead of `runInfo` and call `saveState(state)` in `finally`; log `formatSummary(summary)`. Gate the timer on `config.notion.databaseId`. `GET /api/sync-status` returns `{ lastRunStartedAt, lastRunFinishedAt, syncedCount: Object.keys(state.pages).length, databaseId, calendarId, pollIntervalMinutes, running }`. `POST /api/notion-to-google-calendar` calls `calendar.createManualEvent(state.calendarId ?? await calendar.ensureCalendar(...), { title, date, timeZone: config.timeZone })`.

- [x] 2.8 Ignore files

**File**: `<tool>/.gitignore`

```diff
 node_modules
 .env
+sync-state.json
+sync-state.json.tmp
+synced-tasks.json
```

- [x] 2.9 Tests

**File**: `<tool>/test/dates.test.js`, `<tool>/test/mapping.test.js`, `<tool>/test/notion.test.js`, `<tool>/test/state.test.js` (new)

```js
// dates.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { todayInZone, zonedWallToInstant, wallInZone, toInstant } from '../dates.js';

test('today in Manila crosses the UTC date', () => {
  assert.equal(todayInZone('Asia/Manila', new Date('2026-11-10T20:00:00Z')), '2026-11-11');
});
test('Manila wall time to instant', () => {
  assert.equal(new Date(zonedWallToInstant('2026-11-12T09:00:00', 'Asia/Manila')).toISOString(), '2026-11-12T01:00:00.000Z');
});
test('DST zone round-trips in summer and winter', () => {
  for (const wall of ['2026-07-01T09:00:00', '2026-01-15T09:00:00']) {
    assert.equal(wallInZone(zonedWallToInstant(wall, 'America/New_York'), 'America/New_York'), wall);
  }
});
test('offset value ignores the zone', () => {
  assert.equal(toInstant('2026-11-12T09:00:00.000+08:00', 'America/New_York'), Date.parse('2026-11-12T01:00:00Z'));
});
```

```js
// mapping.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { taskFields, toEventTimes } from '../mapping.js';
import { DEFAULTS as cfg } from '../config.js';

const t = (o) => ({ title: 'A', start: '2026-11-12', end: null, timeZone: null, durationMinutes: null, ...o });

test('date only -> one-day all-day', () => {
  assert.deepEqual(toEventTimes(taskFields(t({}), cfg)), { start: { date: '2026-11-12' }, end: { date: '2026-11-13' } });
});
test('date range -> exclusive end', () => {
  assert.deepEqual(toEventTimes(taskFields(t({ end: '2026-11-14' }), cfg)).end, { date: '2026-11-15' });
});
test('datetime without end uses Duration Minutes, else default', () => {
  const a = taskFields(t({ start: '2026-11-12T09:00:00.000+08:00' }), cfg);
  assert.deepEqual([a.start, a.end, a.derivedEnd, a.timeZone], ['2026-11-12T01:00:00.000Z', '2026-11-12T02:00:00.000Z', true, 'Asia/Manila']);
  assert.equal(taskFields(t({ start: '2026-11-12T09:00:00.000+08:00', durationMinutes: 30 }), cfg).end, '2026-11-12T01:30:00.000Z');
});
test('datetime range and Notion time_zone are respected', () => {
  const f = taskFields(t({ start: '2026-11-12T09:00:00.000', end: '2026-11-12T11:00:00.000', timeZone: 'America/New_York' }), cfg);
  assert.deepEqual(toEventTimes(f), {
    start: { dateTime: '2026-11-12T09:00:00', timeZone: 'America/New_York' },
    end: { dateTime: '2026-11-12T11:00:00', timeZone: 'America/New_York' },
  });
  assert.equal(f.derivedEnd, false);
});
```

```js
// notion.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFilter, toTask } from '../notion.js';
import { DEFAULTS as cfg } from '../config.js';

test('filter: status OR and date on or after today', () => {
  const f = buildFilter(cfg, '2026-11-10');
  assert.equal(f.and[0].or.length, 3);
  assert.deepEqual(f.and[0].or[0], { property: 'Status', status: { equals: 'Pending' } });
  assert.deepEqual(f.and[1], { property: 'Due', date: { on_or_after: '2026-11-10' } });
});
test('select-type status uses the select key', () => {
  const c = { ...cfg, notion: { ...cfg.notion, statusPropertyType: 'select' } };
  assert.ok('select' in buildFilter(c, '2026-11-10').and[0].or[0]);
});
test('toTask reads all used properties', () => {
  const t = toTask({
    id: 'p1', url: 'u',
    properties: {
      Name: { title: [{ plain_text: 'A' }, { plain_text: 'B' }] },
      Due: { date: { start: '2026-11-12T09:00:00.000+08:00', end: null, time_zone: null } },
      Status: { status: { name: 'Pending' } },
      Tags: { multi_select: [{ name: 'Work' }] },
      'Duration Minutes': { number: 45 },
    },
  }, cfg);
  assert.deepEqual([t.title, t.start, t.status, t.tags, t.durationMinutes], ['AB', '2026-11-12T09:00:00.000+08:00', 'Pending', ['Work'], 45]);
});
```

```js
// state.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { loadState, saveState, emptyState } from '../state.js';

test('missing file -> empty state; save then load round-trips; no tmp left', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'state-'));
  const file = path.join(dir, 'sync-state.json');
  assert.deepEqual(loadState(file), emptyState());
  const s = { ...emptyState(), calendarId: 'c', pages: { p: { eventId: 'e', baseline: {} } } };
  saveState(s, file);
  assert.deepEqual(loadState(file), s);
  assert.equal(fs.existsSync(`${file}.tmp`), false);
});
test('corrupt file throws a clear error', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'state-'));
  const file = path.join(dir, 'sync-state.json');
  fs.writeFileSync(file, '{');
  assert.throws(() => loadState(file), /not valid JSON/);
});
```

### Success Criteria:

#### Automated Verification:
- [x] Tests pass: `npm test`
- [x] Server boots: `npm run dev`, then `curl -s localhost:3000/api/sync-status`

#### Manual Verification:
- [ ] `curl -s -X POST localhost:3000/api/sync` creates "Notion Tasks" if missing, one all-day entry per date-only task and one timed entry (correct local time) per task with a time
- [ ] If the query returns 400 on the status filter, set `notion.statusPropertyType` to `select` in `sync.config.json` and rerun
- [ ] Notifications match `standard`: all-day day before 18:00 and 09:00; timed 60 and 10 min before. If Google shows different all-day times, adjust `toMinutes` and the `design.md` preset table
- [ ] A second sync and a restart both report `created=0`

**Implementation Note**: Pause for manual confirmation before Phase 3.

---

## Phase 3: Notion → Calendar update and delete, incremental calendar listing

### Overview
Existing entries follow Notion. Calendar events are listed with `syncToken`: everything on the first run or after HTTP 410, then only changes. A pure `planActions` decides every write. On a full list, untracked events carrying a known `notionPageId` are adopted, so a lost state file never duplicates entries.

### Changes Required:

- [x] 3.1 Calendar read, patch, delete

**File**: `<tool>/calendar.js`

```js
async listChanges(calendarId, syncToken) {
  const events = [];
  let pageToken;
  let nextSyncToken;
  try {
    do {
      const qs = new URLSearchParams({ maxResults: '250', showDeleted: 'true' });
      if (syncToken) qs.set('syncToken', syncToken);
      if (pageToken) qs.set('pageToken', pageToken);
      const r = await call(`${eventsUrl(calendarId)}?${qs}`);
      events.push(...(r.items ?? []));
      pageToken = r.nextPageToken;
      nextSyncToken = r.nextSyncToken ?? nextSyncToken;
    } while (pageToken);
  } catch (err) {
    if (syncToken && err.status === 410) return listChanges(calendarId, null);
    throw err;
  }
  return { events, nextSyncToken, full: !syncToken };
},
async patchEvent(calendarId, eventId, fields) {
  const t = toEventTimes(fields);
  const clear = (x) => ('date' in x ? { ...x, dateTime: null, timeZone: null } : { ...x, date: null });
  return call(`${eventsUrl(calendarId)}/${eventId}`, { method: 'PATCH', body: { summary: fields.title, start: clear(t.start), end: clear(t.end) } });
},
async deleteEvent(calendarId, eventId) {
  try { await call(`${eventsUrl(calendarId)}/${eventId}`, { method: 'DELETE' }); } catch (err) {
    if (err.status !== 404 && err.status !== 410) throw err;
  }
},
```

Define the client's methods as named inner functions so `listChanges` can call itself without `this`. `patchEvent` never sends `reminders`, so manual reminder edits survive. Clearing the unused `date` / `dateTime` lets an entry switch between all-day and timed.

- [x] 3.2 Event field mapping

**File**: `<tool>/mapping.js`

```js
export function eventFields(ev) {
  const title = ev.summary ?? '';
  if (ev.start?.date) {
    const last = addDays(ev.end.date, -1);
    return { title, isDatetime: false, start: ev.start.date, end: last === ev.start.date ? null : last, timeZone: null };
  }
  return { title, isDatetime: true, start: iso(Date.parse(ev.start.dateTime)), end: iso(Date.parse(ev.end.dateTime)), timeZone: ev.start.timeZone ?? null };
}
```

- [x] 3.3 Reconcile (Notion-side actions)

**File**: `<tool>/reconcile.js` (new)

```js
import { eventFields, sameFields } from './mapping.js';

const pageOf = (ev) => ev.extendedProperties?.private?.notionPageId;
const isGone = (ev, full) => ev?.status === 'cancelled' || (full && !ev);

export function planActions({ tasks, removed, changes, full, state, twoWay }) {
  const actions = [];
  const changed = new Map(changes.map((e) => [e.id, e]));
  const adoptable = new Map();
  if (full) for (const e of changes) if (pageOf(e) && e.status !== 'cancelled') adoptable.set(pageOf(e), e);
  const active = new Set(tasks.map((t) => t.pageId));

  for (const t of tasks) {
    const tracked = state.pages[t.pageId];
    if (!tracked) {
      const orphan = adoptable.get(t.pageId);
      if (!orphan) { actions.push({ type: 'create', task: t }); continue; }
      actions.push({ type: 'adopt', task: t, event: orphan });
      if (!sameFields(t.fields, eventFields(orphan))) actions.push({ type: 'patchEvent', task: t, eventId: orphan.id });
      continue;
    }
    const ev = changed.get(tracked.eventId);
    if (isGone(ev, full)) {
      actions.push({ type: 'forget', pageId: t.pageId }, { type: 'create', task: t });
      continue;
    }
    if (!sameFields(t.fields, tracked.baseline)) actions.push({ type: 'patchEvent', task: t, eventId: tracked.eventId });
  }

  for (const [pageId, tracked] of Object.entries(state.pages)) {
    if (active.has(pageId) || !removed.has(pageId)) continue;
    const ev = changed.get(tracked.eventId);
    actions.push(isGone(ev, full) ? { type: 'forget', pageId } : { type: 'deleteEvent', pageId, eventId: tracked.eventId });
  }
  return actions;
}
```

A tracked event missing from a delta means "unchanged". On a full list, missing means deleted. Until Phase 4, a deleted entry is recreated; Phase 4 replaces that with `markDropped`.

- [x] 3.4 Orchestrator: plan and execute

**File**: `<tool>/sync.js`
**Changes**: replace the create-only loop.

```js
import { planActions } from './reconcile.js';
import { eventFields, taskFields } from './mapping.js';

export function createSync({ cfg, notion, calendar, state, save, log = console }) {
  return async function sync({ guard }) {
    const summary = emptySummary();
    let pullFailed = false;

    async function apply(a) {
      switch (a.type) {
        case 'create': {
          const ev = await calendar.createEvent(state.calendarId, a.task, a.task.fields, resolveReminders(a.task, cfg.reminders, kindOf(a.task.fields)));
          state.pages[a.task.pageId] = { eventId: ev.id, baseline: a.task.fields };
          summary.created++;
          break;
        }
        case 'adopt':
          state.pages[a.task.pageId] = { eventId: a.event.id, baseline: { ...eventFields(a.event), derivedEnd: false } };
          break;
        case 'patchEvent':
          await calendar.patchEvent(state.calendarId, a.eventId, a.task.fields);
          state.pages[a.task.pageId].baseline = a.task.fields;
          summary.updated++;
          break;
        case 'deleteEvent':
          await calendar.deleteEvent(state.calendarId, a.eventId);
          delete state.pages[a.pageId];
          summary.deleted++;
          break;
        case 'forget':
          delete state.pages[a.pageId];
          break;
      }
    }

    if (!cfg.notion.databaseId) throw new Error('notion.databaseId is not set');
    if (!state.calendarId) {
      guard();
      state.calendarId = await calendar.ensureCalendar(cfg.calendar.name, cfg.timeZone);
      save(state);
    }

    const tasks = await notion.queryTasks(todayInZone(cfg.timeZone));
    const inWindow = new Set(tasks.map((t) => t.pageId));
    const removed = new Set();
    for (const pageId of Object.keys(state.pages)) {
      if (inWindow.has(pageId)) continue;
      let t = null;
      try { t = await notion.getTask(pageId); } catch (err) {
        if (err.status !== 404) { summary.errors.push({ pageId, action: 'fetch', error: err.message }); continue; }
      }
      if (!t || t.archived || !t.start || !cfg.notion.statuses.includes(t.status)) removed.add(pageId);
      else tasks.push(t);
    }
    for (const t of tasks) t.fields = taskFields(t, cfg);

    const { events, nextSyncToken, full } = await calendar.listChanges(state.calendarId, state.syncToken);
    for (const a of planActions({ tasks, removed, changes: events, full, state, twoWay: cfg.twoWay })) {
      guard();
      try {
        await apply(a);
        save(state);
      } catch (err) {
        if (a.type === 'patchPage' || a.type === 'markDropped') pullFailed = true;
        summary.errors.push({ pageId: a.task?.pageId ?? a.pageId, action: a.type, error: err.message });
      }
    }
    if (!pullFailed) state.syncToken = nextSyncToken;
    save(state);
    return summary;
  };
}
```

Pages that fail to fetch are left out of both `tasks` and `removed`, so this run does not touch them. Out-of-window pages that are still active are appended to `tasks`, so their entries are kept (design: keep past entries) and still reconciled. The token only advances when every pull applied, so a failed pull is seen again next run; baseline comparison makes the repeat harmless.

- [x] 3.5 Tests

**File**: `<tool>/test/reconcile.test.js` (new)

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { planActions } from '../reconcile.js';

const fields = (o = {}) => ({ title: 'A', isDatetime: false, start: '2026-11-12', end: null, ...o });
const task = (o = {}) => ({ pageId: 'p1', tags: [], fields: fields(o) });
const state = (b) => ({ pages: { p1: { eventId: 'e1', baseline: b ?? fields() } } });
const ev = (o = {}) => ({ id: 'e1', summary: 'A', start: { date: '2026-11-12' }, end: { date: '2026-11-13' }, ...o });
const two = { enabled: true, onEventDeleted: 'markDropped' };
const plan = (o) => planActions({ removed: new Set(), changes: [], full: false, twoWay: two, ...o });
const types = (as) => as.map((a) => a.type);

test('new task -> create', () => assert.deepEqual(types(plan({ tasks: [task()], state: { pages: {} } })), ['create']));
test('unchanged and absent from delta -> nothing', () => assert.deepEqual(plan({ tasks: [task()], state: state() }), []));
test('title, date, and time changes -> patchEvent', () => {
  for (const o of [{ title: 'B' }, { start: '2026-11-15' }, { isDatetime: true, start: '2026-11-12T01:00:00.000Z', end: '2026-11-12T02:00:00.000Z' }]) {
    assert.deepEqual(types(plan({ tasks: [task(o)], state: state() })), ['patchEvent']);
  }
});
test('status left list -> deleteEvent', () => {
  const [a] = plan({ tasks: [], removed: new Set(['p1']), state: state() });
  assert.deepEqual([a.type, a.eventId], ['deleteEvent', 'e1']);
});
test('removed task whose event is already cancelled -> forget', () => {
  assert.deepEqual(types(plan({ tasks: [], removed: new Set(['p1']), changes: [ev({ status: 'cancelled' })], state: state() })), ['forget']);
});
test('active past-dated task keeps its entry', () => assert.deepEqual(plan({ tasks: [], state: state() }), []));
test('full list adopts an untracked event for a known page', () => {
  const e = ev({ extendedProperties: { private: { notionPageId: 'p1' } } });
  assert.deepEqual(types(plan({ tasks: [task()], changes: [e], full: true, state: { pages: {} } })), ['adopt']);
  assert.deepEqual(types(plan({ tasks: [task({ title: 'B' })], changes: [e], full: true, state: { pages: {} } })), ['adopt', 'patchEvent']);
});
test('delta never adopts', () => {
  const e = ev({ extendedProperties: { private: { notionPageId: 'p1' } } });
  assert.deepEqual(types(plan({ tasks: [task()], changes: [e], state: { pages: {} } })), ['create']);
});
```

Phase 4 changes the "deleted" expectations; the tests above avoid deleted tracked events until then.

### Success Criteria:

#### Automated Verification:
- [x] Tests pass: `npm test`

#### Manual Verification:
- [ ] Rename a task and change its `Due` (a date, then a time) in Notion; after `POST /api/sync` the entry matches, `updated=1`
- [ ] Set a task to Completed; the entry is gone after sync, `deleted=1`
- [ ] Delete `sync-state.json` and sync: no duplicate entries (full list, adoption)

**Implementation Note**: Pause for manual confirmation before Phase 4.

---

## Phase 4: Calendar → Notion pull, conflicts, delete handling

### Overview
Calendar edits to title, date, and time update Notion. Conflicts resolve to Notion and are logged. A deleted entry marks the task dropped. There are no echo loops.

### Changes Required:

- [ ] 4.1 Pull mapping

**File**: `<tool>/mapping.js`

```js
export function pullToNotion(ev, base, cfg) {
  if (!ev.isDatetime) {
    return { date: { start: ev.start, end: ev.end, time_zone: null }, baseline: { ...ev, derivedEnd: false, timeZone: null } };
  }
  const tz = ev.timeZone ?? base.timeZone ?? cfg.timeZone;
  const len = (f) => Date.parse(f.end) - Date.parse(f.start);
  const keepDerived = base.isDatetime && base.derivedEnd && len(ev) === len(base);
  return {
    date: { start: wallInZone(Date.parse(ev.start), tz), end: keepDerived ? null : wallInZone(Date.parse(ev.end), tz), time_zone: tz },
    baseline: { ...ev, derivedEnd: keepDerived, timeZone: tz },
  };
}
```

When the event's length still equals the derived length, Notion keeps "no end", so the task's `Duration Minutes` stays the source of the length.

- [ ] 4.2 Reconcile (calendar-side actions)

**File**: `<tool>/reconcile.js`
**Changes**: replace the tracked-task branch after the `tracked` lookup.

```js
const ev = changed.get(tracked.eventId);
if (isGone(ev, full)) {
  if (twoWay.enabled && twoWay.onEventDeleted === 'markDropped') actions.push({ type: 'markDropped', pageId: t.pageId });
  else actions.push({ type: 'forget', pageId: t.pageId }, { type: 'create', task: t });
  continue;
}
const nCh = !sameFields(t.fields, tracked.baseline);
const evFields = ev ? eventFields(ev) : null;
const gCh = Boolean(twoWay.enabled && evFields && !sameFields(evFields, tracked.baseline));
if (nCh) actions.push({ type: 'patchEvent', task: t, eventId: tracked.eventId, conflict: gCh });
else if (gCh) actions.push({ type: 'patchPage', pageId: t.pageId, fields: evFields });
```

- [ ] 4.3 Notion writes

**File**: `<tool>/notion.js`
**Changes**: add inside `createNotion` (uses its `cfg`).

```js
async updatePage(pageId, { title, date }) {
  const n = cfg.notion;
  return call(`${BASE}/pages/${pageId}`, {
    method: 'PATCH',
    body: { properties: { [n.titleProperty]: { title: [{ text: { content: title } }] }, [n.dateProperty]: { date } } },
  });
},
async markDropped(pageId) {
  const n = cfg.notion;
  return call(`${BASE}/pages/${pageId}`, {
    method: 'PATCH',
    body: { properties: { [n.statusProperty]: { [n.statusPropertyType]: { name: n.droppedStatus } } } },
  });
},
```

- [ ] 4.4 Execute pull actions

**File**: `<tool>/sync.js`
**Changes**: import `pullToNotion` from `./mapping.js`; replace the `patchEvent` case and add the pull cases to `apply`.

```js
case 'patchEvent':
  await calendar.patchEvent(state.calendarId, a.eventId, a.task.fields);
  state.pages[a.task.pageId].baseline = a.task.fields;
  summary.updated++;
  if (a.conflict) {
    summary.conflicts++;
    log.warn(`[conflict] ${a.task.pageId}: both sides changed, Notion wins`);
  }
  break;
case 'patchPage': {
  const tracked = state.pages[a.pageId];
  const { date, baseline } = pullToNotion(a.fields, tracked.baseline, cfg);
  await notion.updatePage(a.pageId, { title: a.fields.title, date });
  tracked.baseline = baseline;
  summary.pulled++;
  break;
}
case 'markDropped':
  await notion.markDropped(a.pageId);
  delete state.pages[a.pageId];
  summary.pulled++;
  break;
```

- [ ] 4.5 Tests

**File**: `<tool>/test/reconcile.test.js`, `<tool>/test/mapping.test.js`

```js
// reconcile.test.js (additions)
test('calendar-only edit -> patchPage', () => {
  const [a] = plan({ tasks: [task()], changes: [ev({ summary: 'C' })], state: state() });
  assert.deepEqual([a.type, a.fields.title], ['patchPage', 'C']);
});
test('both edited -> Notion wins, flagged', () => {
  const [a] = plan({ tasks: [task({ title: 'N' })], changes: [ev({ summary: 'C' })], state: state() });
  assert.deepEqual([a.type, a.conflict], ['patchEvent', true]);
});
test('cancelled event -> markDropped', () => {
  assert.deepEqual(types(plan({ tasks: [task()], changes: [ev({ status: 'cancelled' })], state: state() })), ['markDropped']);
});
test('full list without the event -> markDropped', () => {
  assert.deepEqual(types(plan({ tasks: [task()], full: true, state: state() })), ['markDropped']);
});
test('ignore mode -> forget then create', () => {
  const as = plan({ twoWay: { ...two, onEventDeleted: 'ignore' }, tasks: [task()], changes: [ev({ status: 'cancelled' })], state: state() });
  assert.deepEqual(types(as), ['forget', 'create']);
});
test('own write echoed in delta -> nothing', () => {
  assert.deepEqual(plan({ tasks: [task()], changes: [ev()], state: state() }), []);
});
test('twoWay disabled ignores calendar edits', () => {
  assert.deepEqual(plan({ twoWay: { ...two, enabled: false }, tasks: [task()], changes: [ev({ summary: 'C' })], state: state() }), []);
});
```

```js
// mapping.test.js (additions)
import { eventFields, pullToNotion, sameFields } from '../mapping.js';

test('timed round trip: task -> event -> fields is unchanged', () => {
  const f = taskFields(t({ start: '2026-11-12T09:00:00.000+08:00' }), cfg);
  const times = toEventTimes(f);
  const echo = { summary: 'A', start: { dateTime: `${times.start.dateTime}+08:00`, timeZone: 'Asia/Manila' }, end: { dateTime: `${times.end.dateTime}+08:00`, timeZone: 'Asia/Manila' } };
  assert.ok(sameFields(eventFields(echo), f));
});
test('all-day round trip with range', () => {
  const f = taskFields(t({ end: '2026-11-14' }), cfg);
  assert.ok(sameFields(eventFields({ summary: 'A', ...toEventTimes(f) }), f));
});
test('pull keeps a derived end as no end', () => {
  const base = taskFields(t({ start: '2026-11-12T09:00:00.000+08:00' }), cfg);
  const moved = { ...base, start: '2026-11-12T03:00:00.000Z', end: '2026-11-12T04:00:00.000Z' };
  const { date, baseline } = pullToNotion(moved, base, cfg);
  assert.deepEqual(date, { start: '2026-11-12T11:00:00', end: null, time_zone: 'Asia/Manila' });
  assert.ok(sameFields(taskFields(t({ start: date.start, timeZone: date.time_zone }), cfg), baseline));
});
test('pull writes an explicit end when the length changed', () => {
  const base = taskFields(t({ start: '2026-11-12T09:00:00.000+08:00' }), cfg);
  const longer = { ...base, end: '2026-11-12T03:00:00.000Z' };
  assert.equal(pullToNotion(longer, base, cfg).date.end, '2026-11-12T11:00:00');
});
test('timed event changed to all-day pulls date values', () => {
  const base = taskFields(t({ start: '2026-11-12T09:00:00.000+08:00' }), cfg);
  const { date } = pullToNotion(eventFields({ summary: 'A', start: { date: '2026-11-13' }, end: { date: '2026-11-14' } }), base, cfg);
  assert.deepEqual(date, { start: '2026-11-13', end: null, time_zone: null });
});
```

### Success Criteria:

#### Automated Verification:
- [ ] Tests pass: `npm test`

#### Manual Verification:
- [ ] Rename an entry, move it, and change its time in Google Calendar; after `POST /api/sync` Notion `Name` and `Due` match, `pulled=1`
- [ ] Delete an entry: Notion `Status` becomes `Archived/Dropped`, and the next sync does not recreate it
- [ ] Two syncs in a row after any edit: the second reports `created=0 updated=0 deleted=0 pulled=0`

**Implementation Note**: Pause for manual confirmation before Phase 5.

---

## Phase 5: Reapply reminders, legacy cleanup, UI and docs

### Overview
Operational endpoints, the run summary in the UI, and documentation for daily use.

### Changes Required:

- [ ] 5.1 Reapply reminders

**File**: `<tool>/calendar.js`, `<tool>/server.js`

```js
async setReminders(calendarId, eventId, reminders) {
  return call(`${eventsUrl(calendarId)}/${eventId}`, { method: 'PATCH', body: { reminders } });
},
```

```js
app.post('/api/reapply-reminders', async (req, res) => {
  const result = { updated: 0, errors: [] };
  for (const [pageId, tracked] of Object.entries(state.pages)) {
    try {
      const t = await notion.getTask(pageId);
      const kind = tracked.baseline.isDatetime ? 'timed' : 'allDay';
      await calendar.setReminders(state.calendarId, tracked.eventId, resolveReminders(t, config.reminders, kind));
      result.updated++;
    } catch (err) {
      result.errors.push({ pageId, error: err.message });
    }
  }
  res.json(result);
});
```

The resulting calendar change shows up in the next delta with unchanged fields, so it causes no writes.

- [ ] 5.2 Legacy cleanup

**File**: `<tool>/legacy.js` (new), `<tool>/server.js`

```js
export const LEGACY_PREFIX = 'Synced from Notion task:';
export const isLegacy = (ev) =>
  ev.status !== 'cancelled' && (ev.description ?? '').startsWith(LEGACY_PREFIX) && !ev.extendedProperties?.private?.notionPageId;

export async function findLegacy(proxy) {
  const out = [];
  let pageToken;
  do {
    const qs = new URLSearchParams({ maxResults: '250', q: LEGACY_PREFIX, ...(pageToken && { pageToken }) });
    const r = await proxy.request('google_calendar', `https://www.googleapis.com/calendar/v3/calendars/primary/events?${qs}`);
    out.push(...(r.items ?? []).filter(isLegacy));
    pageToken = r.nextPageToken;
  } while (pageToken);
  return out.map((e) => ({ id: e.id, summary: e.summary, start: e.start }));
}
```

```js
app.post('/api/cleanup-legacy', async (req, res) => {
  try {
    const found = await findLegacy(proxy);
    if (req.body?.confirm !== true) return res.json({ dryRun: true, count: found.length, events: found });
    const ids = new Set(req.body.ids ?? []);
    const targets = found.filter((e) => ids.has(e.id));
    const errors = [];
    for (const e of targets) {
      try { await proxy.request('google_calendar', `https://www.googleapis.com/calendar/v3/calendars/primary/events/${e.id}`, { method: 'DELETE' }); }
      catch (err) { if (err.status !== 404 && err.status !== 410) errors.push({ id: e.id, error: err.message }); }
    }
    res.json({ dryRun: false, deleted: targets.length - errors.length, errors });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});
```

`confirm: true` requires the `ids` from the dry run; no IDs means nothing is deleted. This is the only code that touches `primary`.

- [ ] 5.3 UI

**File**: `<tool>/public/index.html`
**Changes**: page title and heading without "demo"; `#sync-result` shows `created`, `updated`, `deleted`, `pulled`, `conflicts`, and errors; badge shows running/active and the interval (Phase 1); a "Preview legacy cleanup" button calls the dry run and lists events; "Delete these" sends `{ confirm: true, ids }` with the previewed IDs; a "Reapply reminders" button.

- [ ] 5.4 Docs

**File**: `<tool>/.env.example`, `<tool>/README.md`, `<tool>/AGENTS.md`
**Changes**:
- `.env.example`: keep Pipedream secrets; mark `sync.config.json` as the main config; optional overrides `POLL_INTERVAL_MINUTES`, `SYNC_TIME_ZONE`, `PIPEDREAM_USER_ID`, `NOTION_DATABASE_ID`, `NOTION_TITLE_PROPERTY`, `NOTION_DATE_PROPERTY` (example `Due`).
- `README.md`: rewrite as a tool for daily use. Cover setup, every `sync.config.json` key, the date mapping table, reminder presets and `byTag`, two-way rules (Notion wins conflicts, `markDropped`, `syncToken`), run lock and stale timeout, retries and timeouts, graceful shutdown, state file and how to reset it (delete `sync-state.json`; entries are re-adopted; delete it too if the "Notion Tasks" calendar was deleted), routes (`/api/sync`, `/api/sync-status`, `/api/reapply-reminders`, `/api/cleanup-legacy`, `/api/notion-to-google-calendar`), the cleanup flow, and `npm test`. Drop the 60 s, 09:00 UTC, 1 h, and `synced-tasks.json` notes.
- `AGENTS.md`: drop "demo" framing; update the layout table to the module map above; Environment (config file first, env overrides, `zod`); replace "Behavior to preserve" with the new invariants (interval and lock from config, state in `sync-state.json` written atomically, baselines normalized, retries limited by method, only `cleanup-legacy` touches `primary`); Testing (`npm test`, the spike script, curl checks).

- [ ] 5.5 Tests

**File**: `<tool>/test/legacy.test.js` (new)

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { isLegacy } from '../legacy.js';

test('matches only old, live, untracked entries', () => {
  assert.ok(isLegacy({ description: 'Synced from Notion task: A' }));
  assert.ok(!isLegacy({ description: 'Synced from Notion: https://notion.so/x' }));
  assert.ok(!isLegacy({ description: 'Synced from Notion task: A', extendedProperties: { private: { notionPageId: 'p' } } }));
  assert.ok(!isLegacy({ description: 'Synced from Notion task: A', status: 'cancelled' }));
});
```

### Success Criteria:

#### Automated Verification:
- [ ] Tests pass: `npm test`
- [ ] Dry run deletes nothing: `curl -s -X POST localhost:3000/api/cleanup-legacy -H 'Content-Type: application/json' -d '{}'` returns `dryRun: true`

#### Manual Verification:
- [ ] Dry run lists exactly the old entries; `confirm` with those IDs removes only them
- [ ] Change the `standard` preset, `POST /api/reapply-reminders`, and see the new notifications on an existing entry; the next sync makes no writes
- [ ] README and `AGENTS.md` no longer describe the 60 s demo, 09:00 UTC, or `synced-tasks.json` as current behavior

---
