import 'dotenv/config';
import express from 'express';
import { createBackendClient } from '@pipedream/sdk';
import { loadConfig } from './config.js';
import { createProxy } from './proxy.js';
import { createLock } from './lock.js';
import { createStore } from './state.js';
import { createNotion } from './notion.js';
import { createCalendar } from './calendar.js';
import { createSync, formatSummary } from './sync.js';
import { resolveReminders } from './reminders.js';
import { findLegacy } from './legacy.js';

const config = loadConfig();
const app = express();
app.use(express.json());
app.use(express.static('public'));

const pd = createBackendClient({
  credentials: {
    clientId: process.env.PIPEDREAM_CLIENT_ID,
    clientSecret: process.env.PIPEDREAM_CLIENT_SECRET,
  },
  projectId: process.env.PIPEDREAM_PROJECT_ID,
  environment: process.env.PIPEDREAM_ENVIRONMENT || 'development',
});

const USER_ID = config.pipedream.userId;
const NOTION_DB_ID = config.notion.databaseId;
const proxy = createProxy(pd, USER_ID, config.http);
const lock = createLock({ staleMs: config.staleLockMinutes * 60_000 });
const store = createStore();
const state = store.load();
const notion = createNotion(proxy, config);
const calendar = createCalendar(proxy);
const syncTasks = createSync({ cfg: config, notion, calendar, state, save: store.save });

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
  state.lastRunStartedAt = new Date(started).toISOString();
  proxy.reset();
  current = (async () => {
    try {
      const summary = await syncTasks({ guard });
      console.log(`[${trigger}] ${formatSummary(summary)} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
      return summary;
    } finally {
      if (lock.holds(runId)) {
        state.lastRunFinishedAt = new Date().toISOString();
        store.save(state);
      }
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

// --- Routes ---

app.get('/api/token', async (req, res) => {
  try {
    const appSlug = req.query.app;
    const { token, expires_at, connect_link_url } = await pd.createConnectToken({
      external_user_id: USER_ID,
    });
    const connectUrl = `${connect_link_url}&app=${appSlug}`;
    res.json({ token, expires_at, connectUrl });
  } catch (err) {
    console.error('Token creation failed:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/accounts', async (req, res) => {
  try {
    const accounts = await pd.getAccounts({ external_user_id: USER_ID });
    res.json(accounts);
  } catch (err) {
    console.error('Account listing failed:', err);
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/sync', async (req, res) => {
  try {
    const result = await runSync('manual');
    res.json({ success: true, ...result });
  } catch (err) {
    if (err.code === 'BUSY') return res.status(409).json({ error: err.message });
    if (err.code === 'ABORTED') return res.status(503).json({ error: err.message });
    console.error('Sync failed:', err);
    res.status(500).json({ error: err.message });
  }
});

app.get('/api/sync-status', (req, res) => {
  res.json({
    lastRunStartedAt: state.lastRunStartedAt,
    lastRunFinishedAt: state.lastRunFinishedAt,
    syncedCount: Object.keys(state.pages).length,
    databaseId: NOTION_DB_ID || null,
    calendarId: state.calendarId,
    pollIntervalMinutes: config.pollIntervalMinutes,
    running: Boolean(lock.current()),
  });
});

app.post('/api/notion-to-google-calendar', async (req, res) => {
  try {
    const { title, date } = req.body;
    if (!title || !date) {
      return res.status(400).json({ error: 'Missing title or date in request body' });
    }
    const calendarId = state.calendarId ?? (await calendar.ensureCalendar(config.calendar.name, config.timeZone));
    const event = await calendar.createManualEvent(calendarId, { title, date, timeZone: config.timeZone });
    res.json({ success: true, event });
  } catch (err) {
    console.error('Manual event creation failed:', err);
    res.status(500).json({ error: err.message });
  }
});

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

let timer;
if (NOTION_DB_ID && config.pollIntervalMinutes > 0) {
  timer = setInterval(() => tick('auto-poll'), config.pollIntervalMinutes * 60_000);
  if (config.runOnStart) tick('startup');
  console.log(`Auto-polling every ${config.pollIntervalMinutes} min`);
}

const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, () => {
  console.log(`Notion ↔ Google Calendar sync running at http://localhost:${PORT}`);
});

async function shutdown(signal) {
  console.log(`[shutdown] ${signal}: stopping`);
  stopping = true;
  clearInterval(timer);
  await Promise.race([current.catch(() => {}), sleep(10_000)]);
  server.close(() => {
    store.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 2_000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
