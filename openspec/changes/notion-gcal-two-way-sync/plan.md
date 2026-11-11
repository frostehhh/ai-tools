---
date: 2026-11-11T19:25:00+08:00
git_commit: 5ce89dd6af2cbf5b7ec6db08b7ea5430ddf873e7
branch: feature/notion-gcal-integration
repository: ai-tools
---

# Notion ↔ Google Calendar Two-Way Sync Implementation Plan

All paths are relative to `tools/pipedream/notion-to-google-calendar/` (called `<tool>/`).

## Overview

Replace the one-way, create-only sync with a config-driven two-way sync between the Notion "Todos" database and a dedicated all-day "Notion Tasks" Google Calendar. A pure `reconcile` function compares Notion, Calendar, and a stored baseline to decide every write, which prevents echo loops.

## Current State Analysis

- Single file `server.js` (267 lines). Create-only sync, unfiltered query of 100 pages, `primary` calendar, timed 09:00 UTC events (`server.js:53-171`).
- State is `{ lastSyncAt, syncedPageIds[] }` with no event IDs (`server.js:28-41`).
- Config is env-only; poll is `setInterval` at 60 s, only when `NOTION_DB_ID` is set (`server.js:247-262`).
- Proxy call shape is fixed: `makeProxyRequest({ searchParams }, { url, options })`. SDK types allow `PATCH` and `DELETE`, but they are untested (`node_modules/@pipedream/sdk/dist/server.d.ts:1517-1559`).
- Proxy response is parsed JSON only for `application/json`, else a string. The status code is not returned.
- No tests, no lint. `AGENTS.md` and `README.md` state a 60 s poll.
- This worktree has no `node_modules`. Run `npm install` in `<tool>/` before any command.

### Key Discoveries:
- Notion `Todos` has `Name`, `Due`, `Status`, `Tags`, `Duration Minutes` (research finding 8). The default `Due date` property does not exist.
- Google all-day events use `start.date` / `end.date` with an exclusive end.
- Reminder `minutes` for all-day events count back from 00:00 of the start date, so "day before 18:00" is 360 minutes. This must be confirmed in Phase 2 manual verification.
- Notion `status`-type properties filter with `{ status: { equals } }`; `select`-type with `{ select: { equals } }`. The schema output does not say which `Status` is, so the config carries `statusPropertyType`.

## Desired End State

Active tasks (Pending, In progress, On-hold) with `Due` today or later appear in "Notion Tasks" as all-day entries with reminders. Title/date edits sync both ways every 30 minutes, at startup, and on demand. Verify with `npm test` plus the manual checks in each phase.

## What We're NOT Doing

- Syncing status, tags, or reminders from Calendar to Notion; creating Notion pages from Calendar.
- Multiple databases, calendars, or users; production Pipedream environment; webhooks.
- Timed events (reminder presets for timed entries exist but are unused).
- Reading or committing `.env`.

## Implementation Approach

Pure logic (config, dates, reminders, reconcile) lives in small modules tested with `node:test`. Provider calls live in `proxy.js`, `notion.js`, `calendar.js`. `sync.js` orchestrates: load → fetch both sides → `planActions` → execute → save state. Phase 1 first proves that `PATCH`/`DELETE` work; if they do not, stop and revisit the design.

Assumed design answers (still open in `design.md`): Notion wins conflicts, list-all change detection, new `sync-state.json`, auto-create calendar, always all-day, keep past entries of still-active tasks, in-process lock, hand-written validation, `node:test`.

---

## Phase 1: Config file, scheduler, proxy spike

### Overview
Config file drives interval and database. Run at startup, never overlap. Prove `PATCH`/`DELETE` through the proxy.

### Changes Required:

- [ ] 1.1 Config loader and defaults

**File**: `<tool>/config.js` (new), `<tool>/sync.config.json` (new)
**Changes**: load JSON, env overrides, validate, freeze.

```js
import fs from 'fs';
import { validateReminders } from './reminders.js';

const FILE = new URL('./sync.config.json', import.meta.url);

export const DEFAULTS = {
  pollIntervalMinutes: 30,
  runOnStart: true,
  timeZone: 'Asia/Manila',
  notion: {
    databaseId: '',
    titleProperty: 'Name',
    dateProperty: 'Due',
    statusProperty: 'Status',
    statusPropertyType: 'status',
    tagsProperty: 'Tags',
    statuses: ['Pending', 'In progress', 'On-hold'],
    droppedStatus: 'Archived/Dropped',
  },
  calendar: { name: 'Notion Tasks' },
  reminders: { default: { allDay: 'standard', timed: 'standard' }, byTag: {}, presets: {} },
  twoWay: { enabled: true, onEventDeleted: 'markDropped' },
};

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
  if (env.NOTION_DATABASE_ID) cfg.notion.databaseId = env.NOTION_DATABASE_ID;
  if (env.NOTION_TITLE_PROPERTY) cfg.notion.titleProperty = env.NOTION_TITLE_PROPERTY;
  if (env.NOTION_DATE_PROPERTY) cfg.notion.dateProperty = env.NOTION_DATE_PROPERTY;
  if (env.SYNC_TIME_ZONE) cfg.timeZone = env.SYNC_TIME_ZONE;
  validate(cfg);
  return cfg;
}

export function validate(cfg) {
  const errs = [];
  const n = cfg.pollIntervalMinutes;
  if (!Number.isFinite(n) || n < 0 || (n > 0 && n < 1)) errs.push('pollIntervalMinutes must be 0 or >= 1');
  try { new Intl.DateTimeFormat('en-CA', { timeZone: cfg.timeZone }); } catch { errs.push(`invalid timeZone ${cfg.timeZone}`); }
  if (!['status', 'select'].includes(cfg.notion.statusPropertyType)) errs.push('notion.statusPropertyType must be status|select');
  if (!Array.isArray(cfg.notion.statuses) || !cfg.notion.statuses.length) errs.push('notion.statuses must be non-empty');
  if (!['markDropped', 'ignore'].includes(cfg.twoWay.onEventDeleted)) errs.push('twoWay.onEventDeleted must be markDropped|ignore');
  errs.push(...validateReminders(cfg.reminders));
  if (errs.length) throw new Error(`Invalid config:\n- ${errs.join('\n- ')}`);
}
```

`sync.config.json`:

```json
{
  "pollIntervalMinutes": 30,
  "runOnStart": true,
  "timeZone": "Asia/Manila",
  "notion": { "databaseId": "8b56a66a74b0470aa8bfaf8dabd78b87", "dateProperty": "Due" }
}
```

- [ ] 1.2 Scheduler and lock

**File**: `<tool>/server.js`
**Changes**: replace lines 20-24 and 247-262; keep existing `syncTasks` until Phase 2.

```diff
-const NOTION_DB_ID = process.env.NOTION_DATABASE_ID;
-const NOTION_TITLE_PROP = process.env.NOTION_TITLE_PROPERTY || 'Name';
-const NOTION_DATE_PROP = process.env.NOTION_DATE_PROPERTY || 'Due date';
+import { loadConfig } from './config.js';
+const config = loadConfig();
+const NOTION_DB_ID = config.notion.databaseId;
+const NOTION_TITLE_PROP = config.notion.titleProperty;
+const NOTION_DATE_PROP = config.notion.dateProperty;
+
+let running = false;
+async function runSync() {
+  if (running) { const e = new Error('Sync already running'); e.code = 'BUSY'; throw e; }
+  running = true;
+  try { return await syncTasks(); } finally { running = false; }
+}
```

```diff
-const POLL_INTERVAL_MS = 60_000;
-if (NOTION_DB_ID) {
-  setInterval(async () => { ... }, POLL_INTERVAL_MS);
-  console.log(`Auto-polling enabled every ${POLL_INTERVAL_MS / 1000}s`);
-}
+async function tick(trigger) {
+  try {
+    const r = await runSync();
+    if (r.synced > 0) console.log(`[${trigger}] synced ${r.synced}`);
+  } catch (err) {
+    if (err.code !== 'BUSY') console.error(`[${trigger}] sync error:`, err.message);
+  }
+}
+if (NOTION_DB_ID && config.pollIntervalMinutes > 0) {
+  setInterval(() => tick('auto-poll'), config.pollIntervalMinutes * 60_000);
+  if (config.runOnStart) tick('startup');
+  console.log(`Auto-polling every ${config.pollIntervalMinutes} min`);
+}
```

`POST /api/sync` calls `runSync()` and returns `409` when `err.code === 'BUSY'`. `/api/sync-status` adds `pollIntervalMinutes: config.pollIntervalMinutes` and `running`.

- [ ] 1.3 UI badge

**File**: `<tool>/public/index.html`
**Changes**: replace `'Active (60s)'` (~line 105) with `` `Active (${data.pollIntervalMinutes} min)` ``, or `Off` when 0.

- [ ] 1.4 Proxy spike

**File**: `<tool>/scripts/proxy-spike.js` (new)
**Changes**: standalone script run by the user with `node --env-file=.env scripts/proxy-spike.js <throwawayNotionPageId>`. It must not print secrets.

```js
import { createBackendClient } from '@pipedream/sdk';
const pd = createBackendClient({ credentials: { clientId: process.env.PIPEDREAM_CLIENT_ID, clientSecret: process.env.PIPEDREAM_CLIENT_SECRET }, projectId: process.env.PIPEDREAM_PROJECT_ID, environment: process.env.PIPEDREAM_ENVIRONMENT || 'development' });
const USER_ID = 'demo-user-1';
const acct = async (slug) => (await pd.getAccounts({ external_user_id: USER_ID })).data.find((a) => a.app?.name_slug === slug);
const call = async (slug, url, method, body) => {
  const a = await acct(slug);
  return pd.makeProxyRequest({ searchParams: { external_user_id: USER_ID, account_id: a.id } },
    { url, options: { method, headers: { 'Content-Type': 'application/json', 'Notion-Version': '2022-06-28' }, body: body && JSON.stringify(body) } });
};
const G = 'https://www.googleapis.com/calendar/v3/calendars/primary/events';
const ev = await call('google_calendar', G, 'POST', { summary: 'spike', start: { date: '2099-01-01' }, end: { date: '2099-01-02' } });
console.log('create', ev.id);
console.log('patch', (await call('google_calendar', `${G}/${ev.id}`, 'PATCH', { summary: 'spike2' })).summary);
console.log('delete', JSON.stringify(await call('google_calendar', `${G}/${ev.id}`, 'DELETE')));
const bad = await call('google_calendar', `${G}/does-not-exist`, 'GET').then((r) => r, (e) => `THROWN: ${e.message}`);
console.log('error shape', typeof bad === 'string' ? bad : JSON.stringify(bad).slice(0, 200));
const pageId = process.argv[2];
if (pageId) console.log('notion patch', (await call('notion', `https://api.notion.com/v1/pages/${pageId}`, 'PATCH', { properties: { Name: { title: [{ text: { content: 'spike' } }] } } })).id);
```

- [ ] 1.5 Tests and script

**File**: `<tool>/package.json`, `<tool>/test/config.test.js` (new)

```diff
   "scripts": {
-    "dev": "node server.js"
+    "dev": "node server.js",
+    "test": "node --test"
   },
```

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../config.js';

const none = new URL('./does-not-exist.json', import.meta.url);

test('defaults', () => {
  const c = loadConfig({ env: {}, file: none });
  assert.equal(c.pollIntervalMinutes, 30);
  assert.deepEqual(c.notion.statuses, ['Pending', 'In progress', 'On-hold']);
});
test('env overrides file', () => {
  const c = loadConfig({ env: { POLL_INTERVAL_MINUTES: '5', NOTION_DATABASE_ID: 'abc' }, file: none });
  assert.equal(c.pollIntervalMinutes, 5);
  assert.equal(c.notion.databaseId, 'abc');
});
test('rejects bad interval and time zone', () => {
  assert.throws(() => loadConfig({ env: { POLL_INTERVAL_MINUTES: '0.2' }, file: none }), /pollIntervalMinutes/);
  assert.throws(() => loadConfig({ env: { SYNC_TIME_ZONE: 'Nope/Zone' }, file: none }), /timeZone/);
});
```

Note: `reminders.js` (Phase 2) provides `validateReminders`. In Phase 1 create it with a stub returning `[]`, and replace it in Phase 2.

### Success Criteria:

#### Automated Verification:
- [ ] Tests pass: `cd tools/pipedream/notion-to-google-calendar && npm install && npm test`
- [ ] Bad config exits non-zero: `POLL_INTERVAL_MINUTES=0.2 node -e "import('./config.js').then(m=>m.loadConfig())"`

#### Manual Verification:
- [ ] `node --env-file=.env scripts/proxy-spike.js <pageId>` prints create, patch, delete, error shape, and notion patch without throwing. Record the error shape (throw vs object) in `research.md` open questions.
- [ ] `npm run dev` logs a startup run and `curl -s localhost:3000/api/sync-status` shows `pollIntervalMinutes: 30`

**Implementation Note**: Pause after this phase. If the spike fails for `PATCH` or `DELETE`, stop and revisit `design.md`.

---

## Phase 2: Notion → Calendar create (filtered, all-day, reminders, dedicated calendar)

### Overview
Filtered, paginated Notion query feeds all-day entries with reminders into an auto-created "Notion Tasks" calendar. State stores event IDs.

### Changes Required:

- [ ] 2.1 Proxy helper

**File**: `<tool>/proxy.js` (new)
**Changes**: one request function reused by all providers.

```js
export function createProxy(pd, userId) {
  const accounts = new Map();
  async function account(slug) {
    if (!accounts.has(slug)) {
      const resp = await pd.getAccounts({ external_user_id: userId });
      const a = (resp?.data || []).find((x) => x.app?.name_slug === slug);
      if (!a) throw new Error(`No ${slug} account connected.`);
      accounts.set(slug, a);
    }
    return accounts.get(slug);
  }
  return {
    reset: () => accounts.clear(),
    async request(slug, url, { method = 'GET', body } = {}) {
      const a = await account(slug);
      return pd.makeProxyRequest(
        { searchParams: { external_user_id: userId, account_id: a.id } },
        { url, options: { method, headers: { 'Content-Type': 'application/json', 'Notion-Version': '2022-06-28' }, body: body === undefined ? undefined : JSON.stringify(body) } }
      );
    },
  };
}
```

- [ ] 2.2 Dates

**File**: `<tool>/dates.js` (new)

```js
export function todayInZone(tz, now = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(now);
}
const addDays = (iso, n) => {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
export const dateOnly = (s) => (s ? s.slice(0, 10) : null);

export function toAllDay({ start, end }) {
  const s = dateOnly(start);
  const e = dateOnly(end) ?? s;
  return { start: { date: s }, end: { date: addDays(e, 1) } };
}
export function fromAllDay(event) {
  const start = event.start?.date ?? null;
  const last = event.end?.date ? addDays(event.end.date, -1) : start;
  return { start, end: last === start ? null : last };
}
```

- [ ] 2.3 Reminders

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
const MAX = 40320;

export function toMinutes(r) {
  if (r.minutesBefore !== undefined) return r.minutesBefore;
  const [h, m] = (r.at ?? '00:00').split(':').map(Number);
  return r.daysBefore * 1440 - (h * 60 + m);
}

function lookup(config, name, kind) {
  const custom = config.presets?.[name];
  if (custom) return Array.isArray(custom) ? custom : custom[kind];
  return PRESETS[name]?.[kind];
}

export function validateReminders(config) {
  const errs = [];
  const check = (list, label) => {
    if (!Array.isArray(list)) return errs.push(`${label}: unknown preset or invalid list`);
    if (list.length > 5) errs.push(`${label}: max 5 reminders`);
    for (const r of list) {
      if (!['popup', 'email'].includes(r.method)) errs.push(`${label}: bad method ${r.method}`);
      const m = toMinutes(r);
      if (!Number.isInteger(m) || m < 0 || m > MAX) errs.push(`${label}: minutes ${m} out of range 0-${MAX}`);
    }
  };
  for (const kind of ['allDay', 'timed']) {
    const v = config.default?.[kind];
    if (v) check(Array.isArray(v) ? v : lookup(config, v, kind), `default.${kind}`);
    for (const [tag, o] of Object.entries(config.byTag ?? {})) {
      if (o[kind]) check(Array.isArray(o[kind]) ? o[kind] : lookup(config, o[kind], kind), `byTag.${tag}.${kind}`);
    }
  }
  return errs;
}

export function resolveReminders(task, config, kind = 'allDay') {
  const tag = task.tags.find((t) => config.byTag?.[t]?.[kind]);
  const v = (tag && config.byTag[tag][kind]) ?? config.default[kind];
  const list = Array.isArray(v) ? v : lookup(config, v, kind);
  return { useDefault: false, overrides: list.map((r) => ({ method: r.method, minutes: toMinutes(r) })) };
}
```

A custom preset in `config.presets` is either an array (used for both kinds) or an object `{ allDay, timed }`.

- [ ] 2.4 Notion client

**File**: `<tool>/notion.js` (new)

```js
import { dateOnly } from './dates.js';

const BASE = 'https://api.notion.com/v1';

export function buildFilter(cfg, today) {
  const n = cfg.notion;
  const type = n.statusPropertyType;
  return {
    and: [
      { or: n.statuses.map((s) => ({ property: n.statusProperty, [type]: { equals: s } })) },
      { property: n.dateProperty, date: { on_or_after: today } },
    ],
  };
}

export function toTask(page, cfg) {
  const p = page.properties ?? {};
  const n = cfg.notion;
  const title = (p[n.titleProperty]?.title ?? []).map((t) => t.plain_text).join('');
  const d = p[n.dateProperty]?.date;
  const st = p[n.statusProperty];
  return {
    pageId: page.id,
    url: page.url,
    title,
    start: dateOnly(d?.start),
    end: dateOnly(d?.end),
    status: st?.[n.statusPropertyType]?.name ?? null,
    tags: (p[n.tagsProperty]?.multi_select ?? []).map((t) => t.name),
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
        const r = await call(`${BASE}/databases/${cfg.notion.databaseId}/query`, { method: 'POST', body });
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

- [ ] 2.5 Calendar client

**File**: `<tool>/calendar.js` (new)

```js
import { toAllDay } from './dates.js';

const BASE = 'https://www.googleapis.com/calendar/v3';

export function eventBody(task, reminders) {
  return {
    summary: task.title,
    description: `Synced from Notion: ${task.url ?? ''}`,
    ...toAllDay(task),
    reminders,
    extendedProperties: { private: { notionPageId: task.pageId } },
  };
}

export function createCalendar(proxy) {
  const call = (url, opts) => proxy.request('google_calendar', url, opts);
  return {
    async ensureCalendar(name, timeZone) {
      const list = await call(`${BASE}/users/me/calendarList?maxResults=250`);
      const found = (list.items ?? []).find((c) => c.summary === name);
      if (found) return found.id;
      const made = await call(`${BASE}/calendars`, { method: 'POST', body: { summary: name, timeZone } });
      return made.id;
    },
    async createEvent(calendarId, task, reminders) {
      return call(`${BASE}/calendars/${encodeURIComponent(calendarId)}/events`, { method: 'POST', body: eventBody(task, reminders) });
    },
  };
}
```

- [ ] 2.6 State

**File**: `<tool>/state.js` (new)

```js
import fs from 'fs';
import path from 'path';

const FILE = path.resolve('sync-state.json');
const empty = () => ({ lastSyncAt: null, calendarId: null, pages: {} });

export function loadState(file = FILE) {
  try { return { ...empty(), ...JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch { return empty(); }
}
export function saveState(state, file = FILE) {
  fs.writeFileSync(file, JSON.stringify(state, null, 2));
}
```

- [ ] 2.7 Orchestrator (create only for now)

**File**: `<tool>/sync.js` (new), `<tool>/server.js`
**Changes**: move `syncTasks` into `sync.js`; `server.js` imports `createSync`. Remove the old Notion/Calendar helpers and `synced-tasks.json` code from `server.js`; keep `/api/notion-to-google-calendar` working by pointing it at `calendar.createEvent` on the cached calendar ID.

```js
import { todayInZone } from './dates.js';
import { resolveReminders } from './reminders.js';

export function createSync({ cfg, notion, calendar, state, save }) {
  return async function syncTasks() {
    const summary = { created: 0, updated: 0, deleted: 0, pulled: 0, conflicts: 0, errors: [] };
    if (!cfg.notion.databaseId) throw new Error('notion.databaseId is not set');
    state.calendarId ??= await calendar.ensureCalendar(cfg.calendar.name, cfg.timeZone);
    const tasks = await notion.queryTasks(todayInZone(cfg.timeZone));
    for (const t of tasks) {
      if (state.pages[t.pageId]) continue;
      try {
        const ev = await calendar.createEvent(state.calendarId, t, resolveReminders(t, cfg.reminders));
        state.pages[t.pageId] = { eventId: ev.id, baseline: { title: t.title, start: t.start, end: t.end } };
        save(state);
        summary.created++;
      } catch (err) {
        summary.errors.push({ pageId: t.pageId, action: 'create', error: err.message });
      }
    }
    state.lastSyncAt = new Date().toISOString();
    save(state);
    return summary;
  };
}
```

`server.js` wiring: `const proxy = createProxy(pd, USER_ID); const sync = createSync({ cfg: config, notion: createNotion(proxy, config), calendar: createCalendar(proxy), state: loadState(), save: saveState });` and `runSync` calls `sync()`. `proxy.reset()` before each run. The tick log uses `r.created` instead of `r.synced`.

- [ ] 2.8 Config and ignore files

**File**: `<tool>/.gitignore`

```diff
 node_modules
 .env
+sync-state.json
+synced-tasks.json
```

- [ ] 2.9 Tests

**File**: `<tool>/test/dates.test.js`, `<tool>/test/reminders.test.js`, `<tool>/test/notion.test.js` (new)

```js
// dates.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { toAllDay, fromAllDay, todayInZone } from '../dates.js';

test('single date -> one-day all-day', () => {
  assert.deepEqual(toAllDay({ start: '2026-11-12', end: null }), { start: { date: '2026-11-12' }, end: { date: '2026-11-13' } });
});
test('range end is exclusive', () => {
  assert.deepEqual(toAllDay({ start: '2026-11-12', end: '2026-11-14' }).end, { date: '2026-11-15' });
});
test('datetime start drops the time', () => {
  assert.equal(toAllDay({ start: '2026-11-12T09:00:00+08:00', end: null }).start.date, '2026-11-12');
});
test('fromAllDay inverts toAllDay', () => {
  for (const x of [{ start: '2026-11-12', end: null }, { start: '2026-11-12', end: '2026-11-14' }]) {
    assert.deepEqual(fromAllDay(toAllDay(x)), x);
  }
});
test('today in Manila crosses UTC date', () => {
  assert.equal(todayInZone('Asia/Manila', new Date('2026-11-10T20:00:00Z')), '2026-11-11');
});
```

```js
// reminders.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveReminders, validateReminders } from '../reminders.js';

const cfg = { default: { allDay: 'standard', timed: 'standard' }, byTag: { 'Foundation Task': { allDay: 'heavy' } }, presets: {} };

test('standard all-day = 360 and 900 minutes', () => {
  const r = resolveReminders({ tags: [] }, cfg);
  assert.deepEqual(r.overrides.map((o) => o.minutes), [360, 900]);
  assert.equal(r.useDefault, false);
});
test('byTag override picks heavy', () => {
  const r = resolveReminders({ tags: ['Foundation Task'] }, cfg);
  assert.equal(r.overrides.length, 4);
  assert.ok(r.overrides.some((o) => o.method === 'email'));
});
test('custom preset overrides a built-in name', () => {
  const c = { ...cfg, presets: { standard: [{ method: 'popup', minutesBefore: 5 }] } };
  assert.deepEqual(resolveReminders({ tags: [] }, c).overrides, [{ method: 'popup', minutes: 5 }]);
});
test('rejects more than 5 and bad minutes', () => {
  const six = Array.from({ length: 6 }, () => ({ method: 'popup', minutesBefore: 10 }));
  assert.match(validateReminders({ default: { allDay: six }, byTag: {}, presets: {} })[0], /max 5/);
  assert.ok(validateReminders({ default: { allDay: [{ method: 'popup', daysBefore: 0, at: '09:00' }] }, byTag: {}, presets: {} }).length);
});
```

```js
// notion.test.js
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFilter, toTask } from '../notion.js';
import { DEFAULTS } from '../config.js';

const cfg = DEFAULTS;
test('filter has status OR and date >= today', () => {
  const f = buildFilter(cfg, '2026-11-10');
  assert.equal(f.and[0].or.length, 3);
  assert.deepEqual(f.and[1], { property: 'Due', date: { on_or_after: '2026-11-10' } });
});
test('toTask reads title, date range, status, tags', () => {
  const t = toTask({
    id: 'p1', url: 'u',
    properties: {
      Name: { title: [{ plain_text: 'A' }, { plain_text: 'B' }] },
      Due: { date: { start: '2026-11-12', end: '2026-11-13' } },
      Status: { status: { name: 'Pending' } },
      Tags: { multi_select: [{ name: 'Work' }] },
    },
  }, cfg);
  assert.deepEqual([t.title, t.start, t.end, t.status, t.tags], ['AB', '2026-11-12', '2026-11-13', 'Pending', ['Work']]);
});
```

### Success Criteria:

#### Automated Verification:
- [ ] Tests pass: `npm test`
- [ ] Server boots: `npm run dev` then `curl -s localhost:3000/api/sync-status`

#### Manual Verification:
- [ ] `curl -s -X POST localhost:3000/api/sync` creates the "Notion Tasks" calendar and one all-day entry per active task due today or later; `created` matches the Notion view
- [ ] If the query returns 400 on the status filter, set `notion.statusPropertyType` to `select` in `sync.config.json` and rerun
- [ ] An entry's notifications show the `standard` preset (day before 18:00 and 09:00). If Google shows a different time, adjust `toMinutes` and the `design.md` preset table
- [ ] A second sync and a server restart both report `created: 0`

**Implementation Note**: Pause for manual confirmation before Phase 3.

---

## Phase 3: Notion → Calendar update and delete

### Overview
Existing entries follow Notion. A pure `planActions` decides every write from Notion tasks, calendar events, and the baseline.

### Changes Required:

- [ ] 3.1 Reconcile (Notion-side actions)

**File**: `<tool>/reconcile.js` (new)

```js
const eq = (a, b) => a.title === b.title && a.start === b.start && (a.end ?? null) === (b.end ?? null);
export const taskFields = (t) => ({ title: t.title, start: t.start, end: t.end ?? null });

export function planActions({ tasks, removed, events, state }) {
  const actions = [];
  const byId = new Map(tasks.map((t) => [t.pageId, t]));
  const byPage = new Map();
  for (const ev of events) {
    const id = ev.extendedProperties?.private?.notionPageId;
    if (id && ev.status !== 'cancelled') byPage.set(id, ev);
  }
  for (const t of tasks) {
    const tracked = state.pages[t.pageId];
    if (!tracked) {
      const orphan = byPage.get(t.pageId);
      actions.push(orphan ? { type: 'adopt', task: t, event: orphan } : { type: 'create', task: t });
      continue;
    }
    const ev = events.find((e) => e.id === tracked.eventId);
    if (ev && ev.status !== 'cancelled' && !eq(taskFields(t), tracked.baseline)) {
      actions.push({ type: 'patchEvent', task: t, eventId: tracked.eventId });
    }
  }
  for (const [pageId, tracked] of Object.entries(state.pages)) {
    if (byId.has(pageId)) continue;
    if (removed.has(pageId)) actions.push({ type: 'deleteEvent', pageId, eventId: tracked.eventId });
  }
  return actions;
}
```

`removed` is the set of tracked page IDs that are no longer in the active set because their status left the list or the page is archived. `sync.js` builds it: for tracked pages absent from `tasks`, call `notion.getTask(pageId)`; if `archived` or `status` not in `cfg.notion.statuses`, add to `removed`. If still active with a past date, leave the entry (design: keep past entries).

- [ ] 3.2 Calendar read, patch, delete

**File**: `<tool>/calendar.js`

```js
async listEvents(calendarId) {
  const out = [];
  let token;
  do {
    const qs = new URLSearchParams({ showDeleted: 'true', maxResults: '2500', ...(token && { pageToken: token }) });
    const r = await call(`${BASE}/calendars/${encodeURIComponent(calendarId)}/events?${qs}`);
    out.push(...(r.items ?? []));
    token = r.nextPageToken;
  } while (token);
  return out;
},
async patchEvent(calendarId, eventId, task) {
  const { summary, start, end } = eventBody(task, undefined);
  return call(`${BASE}/calendars/${encodeURIComponent(calendarId)}/events/${eventId}`, { method: 'PATCH', body: { summary, start, end } });
},
async deleteEvent(calendarId, eventId) {
  return call(`${BASE}/calendars/${encodeURIComponent(calendarId)}/events/${eventId}`, { method: 'DELETE' });
},
```

`patchEvent` does not send `reminders`, so manual reminder edits survive.

- [ ] 3.3 Execute actions

**File**: `<tool>/sync.js`
**Changes**: replace the create-only loop with plan-and-execute. Save state after each successful action. Baseline after `patchEvent`/`create` is `taskFields(task)`. For `adopt`, set the baseline to the event's `eventFields`, so the next compare produces a `patchEvent` if they differ.

```js
for (const a of planActions({ tasks, removed, events, state })) {
  try {
    if (a.type === 'create') {
      const ev = await calendar.createEvent(state.calendarId, a.task, resolveReminders(a.task, cfg.reminders));
      state.pages[a.task.pageId] = { eventId: ev.id, baseline: taskFields(a.task) };
      summary.created++;
    } else if (a.type === 'patchEvent') {
      await calendar.patchEvent(state.calendarId, a.eventId, a.task);
      state.pages[a.task.pageId].baseline = taskFields(a.task);
      summary.updated++;
    } else if (a.type === 'deleteEvent') {
      await calendar.deleteEvent(state.calendarId, a.eventId);
      delete state.pages[a.pageId];
      summary.deleted++;
    } else if (a.type === 'adopt') {
      state.pages[a.task.pageId] = { eventId: a.event.id, baseline: eventFields(a.event) };
    }
    save(state);
  } catch (err) {
    summary.errors.push({ pageId: a.task?.pageId ?? a.pageId, action: a.type, error: err.message });
  }
}
```

`eventFields(ev) = { title: ev.summary, ...fromAllDay(ev) }`, exported from `reconcile.js` so both `sync.js` and the tests use it.

- [ ] 3.4 Tests

**File**: `<tool>/test/reconcile.test.js` (new)

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { planActions } from '../reconcile.js';

const task = (o = {}) => ({ pageId: 'p1', title: 'A', start: '2026-11-12', end: null, tags: [], ...o });
const state = (b) => ({ pages: { p1: { eventId: 'e1', baseline: b ?? { title: 'A', start: '2026-11-12', end: null } } } });
const ev = (o = {}) => ({ id: 'e1', summary: 'A', start: { date: '2026-11-12' }, end: { date: '2026-11-13' }, ...o });

test('new task -> create', () => {
  assert.equal(planActions({ tasks: [task()], removed: new Set(), events: [], state: { pages: {} } })[0].type, 'create');
});
test('no change -> no actions', () => {
  assert.deepEqual(planActions({ tasks: [task()], removed: new Set(), events: [ev()], state: state() }), []);
});
test('title changed -> patchEvent', () => {
  const [a] = planActions({ tasks: [task({ title: 'B' })], removed: new Set(), events: [ev()], state: state() });
  assert.equal(a.type, 'patchEvent');
});
test('date changed -> patchEvent', () => {
  const [a] = planActions({ tasks: [task({ start: '2026-11-15' })], removed: new Set(), events: [ev()], state: state() });
  assert.equal(a.type, 'patchEvent');
});
test('status left list -> deleteEvent', () => {
  const [a] = planActions({ tasks: [], removed: new Set(['p1']), events: [ev()], state: state() });
  assert.deepEqual([a.type, a.eventId], ['deleteEvent', 'e1']);
});
test('active task with past date keeps its entry', () => {
  assert.deepEqual(planActions({ tasks: [], removed: new Set(), events: [ev()], state: state() }), []);
});
test('untracked event for known page is adopted, not duplicated', () => {
  const e = ev({ extendedProperties: { private: { notionPageId: 'p1' } } });
  assert.equal(planActions({ tasks: [task()], removed: new Set(), events: [e], state: { pages: {} } })[0].type, 'adopt');
});
```

### Success Criteria:

#### Automated Verification:
- [ ] Tests pass: `npm test`

#### Manual Verification:
- [ ] Rename a task and change its `Due` in Notion, then `POST /api/sync`: the entry matches, `updated: 1`
- [ ] Set a task to Completed, then sync: the entry is gone, `deleted: 1`
- [ ] Delete `sync-state.json`, sync: no duplicate entries (adoption works)

**Implementation Note**: Pause for manual confirmation before Phase 4.

---

## Phase 4: Calendar → Notion pull, conflicts, delete handling

### Overview
Calendar edits update Notion. Conflicts resolve to Notion. A deleted entry marks the task dropped. No echo loops.

### Changes Required:

- [ ] 4.1 Reconcile (calendar-side actions)

**File**: `<tool>/reconcile.js`

```js
import { fromAllDay } from './dates.js';
export const eventFields = (e) => ({ title: e.summary, ...fromAllDay(e) });
```

Replace the tracked-task branch of `planActions`:

```js
const ev = events.find((e) => e.id === tracked.eventId);
if (!ev || ev.status === 'cancelled') {
  if (twoWay.enabled && twoWay.onEventDeleted === 'markDropped') {
    actions.push({ type: 'markDropped', pageId: t.pageId });
  } else {
    actions.push({ type: 'forget', pageId: t.pageId }, { type: 'create', task: t });
  }
  continue;
}
const nCh = !eq(taskFields(t), tracked.baseline);
const gCh = twoWay.enabled && !eq(eventFields(ev), tracked.baseline);
if (nCh && gCh) actions.push({ type: 'patchEvent', task: t, eventId: ev.id, conflict: true });
else if (nCh) actions.push({ type: 'patchEvent', task: t, eventId: ev.id });
else if (gCh) actions.push({ type: 'patchPage', pageId: t.pageId, fields: eventFields(ev) });
```

`planActions` takes `twoWay` as an added argument. `tasks` here must include tracked pages fetched individually, so a deleted event on a task that no longer matches the query is still handled: in `sync.js`, tracked pages absent from the query are fetched with `getTask`, and active ones with past dates are appended to `tasks` for reconcile only. Phase 3 tests that omit `twoWay` must be updated to pass `twoWay: { enabled: true, onEventDeleted: 'markDropped' }` (the `run` helper below does this).

- [ ] 4.2 Notion writes

**File**: `<tool>/notion.js`
**Changes**: both methods live inside `createNotion` and use its `cfg`.

```js
async updatePage(pageId, { title, start, end }) {
  const n = cfg.notion;
  return call(`${BASE}/pages/${pageId}`, {
    method: 'PATCH',
    body: { properties: {
      [n.titleProperty]: { title: [{ text: { content: title } }] },
      [n.dateProperty]: { date: { start, end } },
    } },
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

Note: `updatePage` writes date-only values. A task whose `Due` had a time loses the time only when the calendar date changed (the only case that triggers a pull).

- [ ] 4.3 Execute pull actions

**File**: `<tool>/sync.js`

```js
} else if (a.type === 'patchPage') {
  await notion.updatePage(a.pageId, a.fields);
  state.pages[a.pageId].baseline = a.fields;
  summary.pulled++;
} else if (a.type === 'markDropped') {
  await notion.markDropped(a.pageId);
  delete state.pages[a.pageId];
  summary.pulled++;
} else if (a.type === 'forget') {
  delete state.pages[a.pageId];
}
if (a.conflict) summary.conflicts++;
```

Log each conflict: `console.warn('[conflict] notion wins', a.task.pageId)`.

- [ ] 4.4 Tests

**File**: `<tool>/test/reconcile.test.js`

```js
const two = { enabled: true, onEventDeleted: 'markDropped' };
const run = (o) => planActions({ removed: new Set(), twoWay: two, ...o });

test('calendar-only edit -> patchPage', () => {
  const [a] = run({ tasks: [task()], events: [ev({ summary: 'C' })], state: state() });
  assert.deepEqual([a.type, a.fields.title], ['patchPage', 'C']);
});
test('both edited -> notion wins, flagged', () => {
  const [a] = run({ tasks: [task({ title: 'N' })], events: [ev({ summary: 'C' })], state: state() });
  assert.deepEqual([a.type, a.conflict], ['patchEvent', true]);
});
test('cancelled event -> markDropped', () => {
  assert.equal(run({ tasks: [task()], events: [ev({ status: 'cancelled' })], state: state() })[0].type, 'markDropped');
});
test('ignore mode -> forget then create', () => {
  const types = run({ twoWay: { ...two, onEventDeleted: 'ignore' }, tasks: [task()], events: [], state: state() }).map((a) => a.type);
  assert.deepEqual(types, ['forget', 'create']);
});
test('no echo: after a pull the next plan is empty', () => {
  const pulled = { title: 'C', start: '2026-11-12', end: null };
  assert.deepEqual(run({ tasks: [task({ title: 'C' })], events: [ev({ summary: 'C' })], state: state(pulled) }), []);
});
test('twoWay disabled ignores calendar edits', () => {
  assert.deepEqual(run({ twoWay: { ...two, enabled: false }, tasks: [task()], events: [ev({ summary: 'C' })], state: state() }), []);
});
```

### Success Criteria:

#### Automated Verification:
- [ ] Tests pass: `npm test`

#### Manual Verification:
- [ ] Rename and move an entry in Google Calendar, then `POST /api/sync`: Notion `Name` and `Due` match, `pulled: 1`
- [ ] Delete an entry: Notion `Status` becomes `Archived/Dropped`, and the next sync does not recreate it
- [ ] Run sync twice after any edit: the second run reports zero created, updated, deleted, and pulled

**Implementation Note**: Pause for manual confirmation before Phase 5.

---

## Phase 5: Reapply reminders, legacy cleanup, UI and docs

### Overview
Operational endpoints, run summary in the UI, and documentation.

### Changes Required:

- [ ] 5.1 Reapply reminders

**File**: `<tool>/server.js`, `<tool>/calendar.js`
**Changes**: `POST /api/reapply-reminders` loops tracked pages, fetches each task with `notion.getTask`, and `PATCH`es only `reminders`.

```js
async setReminders(calendarId, eventId, reminders) {
  return call(`${BASE}/calendars/${encodeURIComponent(calendarId)}/events/${eventId}`, { method: 'PATCH', body: { reminders } });
},
```

- [ ] 5.2 Legacy cleanup

**File**: `<tool>/legacy.js` (new), `<tool>/server.js`
**Changes**: list `primary` events with the legacy description; delete only on `confirm`.

```js
export const LEGACY_PREFIX = 'Synced from Notion task:';
export const isLegacy = (ev) => ev.status !== 'cancelled' && (ev.description ?? '').startsWith(LEGACY_PREFIX) && !ev.extendedProperties?.private?.notionPageId;

export async function findLegacy(proxy) {
  const out = [];
  let token;
  do {
    const qs = new URLSearchParams({ maxResults: '2500', q: LEGACY_PREFIX, ...(token && { pageToken: token }) });
    const r = await proxy.request('google_calendar', `https://www.googleapis.com/calendar/v3/calendars/primary/events?${qs}`);
    out.push(...(r.items ?? []).filter(isLegacy));
    token = r.nextPageToken;
  } while (token);
  return out.map((e) => ({ id: e.id, summary: e.summary, start: e.start }));
}
```

```js
app.post('/api/cleanup-legacy', async (req, res) => {
  const found = await findLegacy(proxy);
  if (req.body?.confirm !== true) return res.json({ dryRun: true, count: found.length, events: found });
  const ids = new Set(req.body.ids ?? found.map((e) => e.id));
  const targets = found.filter((e) => ids.has(e.id));
  for (const e of targets) await proxy.request('google_calendar', `https://www.googleapis.com/calendar/v3/calendars/primary/events/${e.id}`, { method: 'DELETE' });
  res.json({ dryRun: false, deleted: targets.length });
});
```

Wrap in the same try/catch as other routes. The `ids` list lets the user delete exactly what the dry run showed.

- [ ] 5.3 UI

**File**: `<tool>/public/index.html`
**Changes**: show the last run summary (`created`, `updated`, `deleted`, `pulled`, `conflicts`, errors) in `#sync-result`, plus a "Preview legacy cleanup" button that calls the dry run and a "Delete these" button that sends `confirm: true` with the previewed IDs.

- [ ] 5.4 Docs

**File**: `<tool>/.env.example`, `<tool>/README.md`, `<tool>/AGENTS.md`
**Changes**:
- `.env.example`: add optional `POLL_INTERVAL_MINUTES`, `SYNC_TIME_ZONE`; change the `NOTION_DATE_PROPERTY` example to `Due`; note that `sync.config.json` is the main config and env vars override it.
- `README.md`: replace "every 60 seconds", the 09:00 UTC / 1 h notes, and `synced-tasks.json` text; document `sync.config.json` keys, reminder presets and `byTag`, two-way rules (Notion wins conflicts, `markDropped`), the new routes, and the cleanup flow.
- `AGENTS.md`: update layout (new modules, `sync.config.json`, `sync-state.json`, `test/`), the Environment section, "Behavior to preserve" (interval from config, state in `sync-state.json`, all-day events), Testing (`npm test` plus the curl checks).

- [ ] 5.5 Tests

**File**: `<tool>/test/legacy.test.js` (new)

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { isLegacy } from '../legacy.js';

test('matches only old description', () => {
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
- [ ] Dry run lists exactly the old entries; confirmed delete removes only those
- [ ] Change the `standard` preset, `POST /api/reapply-reminders`, and see the new notifications on an existing entry
- [ ] README and AGENTS no longer mention 60 s, 09:00 UTC, or `synced-tasks.json` as current behavior

---
