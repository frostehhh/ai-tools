import 'dotenv/config';
import express from 'express';
import { createBackendClient } from '@pipedream/sdk';
import fs from 'fs';
import path from 'path';
import { loadConfig } from './config.js';
import { createProxy } from './proxy.js';
import { createLock } from './lock.js';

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
const proxy = createProxy(pd, USER_ID, config.http);
const lock = createLock({ staleMs: config.staleLockMinutes * 60_000 });
const SYNC_STATE_FILE = path.resolve('synced-tasks.json');
const NOTION_DB_ID = config.notion.databaseId;
const NOTION_TITLE_PROP = config.notion.titleProperty;
const NOTION_DATE_PROP = config.notion.dateProperty;

// --- Sync state persistence ---

function loadSyncedTasks() {
  try {
    const raw = fs.readFileSync(SYNC_STATE_FILE, 'utf8');
    return JSON.parse(raw);
  } catch {
    return { lastSyncAt: null, syncedPageIds: [] };
  }
}

function saveSyncedTasks(state) {
  fs.writeFileSync(SYNC_STATE_FILE, JSON.stringify(state, null, 2));
}

let syncState = loadSyncedTasks();

// --- Notion helpers ---

function queryNotionDatabase() {
  return proxy.request('notion', `https://api.notion.com/v1/databases/${NOTION_DB_ID}/query`, {
    method: 'POST',
    body: { page_size: 100 },
    idempotent: true,
  });
}

function extractTaskFromPage(page) {
  const props = page.properties || {};

  // Extract title
  const titleProp = props[NOTION_TITLE_PROP];
  let title = '';
  if (titleProp?.title) {
    title = titleProp.title.map((t) => t.plain_text).join('');
  }

  // Extract date
  const dateProp = props[NOTION_DATE_PROP];
  let date = null;
  if (dateProp?.date?.start) {
    date = dateProp.date.start;
  }

  return { pageId: page.id, title, date };
}

// --- Google Calendar helpers ---

async function createCalendarEvent(title, dateStr) {
  const startTime = new Date(dateStr);
  // If the date string has no time component, default to 09:00 UTC
  if (dateStr.length <= 10) {
    startTime.setUTCHours(9, 0, 0, 0);
  }
  const endTime = new Date(startTime.getTime() + 60 * 60 * 1000);

  const eventBody = {
    summary: title,
    start: { dateTime: startTime.toISOString(), timeZone: 'UTC' },
    end: { dateTime: endTime.toISOString(), timeZone: 'UTC' },
    description: `Synced from Notion task: ${title}`,
  };

  return proxy.request('google_calendar', 'https://www.googleapis.com/calendar/v3/calendars/primary/events', {
    method: 'POST',
    body: eventBody,
  });
}

// --- Core sync logic ---

async function syncTasks({ guard } = {}) {
  if (!NOTION_DB_ID) {
    throw new Error('NOTION_DATABASE_ID is not set in .env');
  }

  const notionResp = await queryNotionDatabase();
  const pages = notionResp?.results || [];
  const newTasks = [];
  const errors = [];

  for (const page of pages) {
    const { pageId, title, date } = extractTaskFromPage(page);

    if (!title || !date) continue;
    if (syncState.syncedPageIds.includes(pageId)) continue;

    guard?.();
    try {
      const event = await createCalendarEvent(title, date);
      syncState.syncedPageIds.push(pageId);
      newTasks.push({ pageId, title, date, eventId: event?.id });
    } catch (err) {
      errors.push({ pageId, title, error: err.message });
    }
  }

  syncState.lastSyncAt = new Date().toISOString();
  saveSyncedTasks(syncState);

  return { synced: newTasks.length, tasks: newTasks, errors };
}

// --- Routes ---

/**
 * Generate a short-lived Connect token and a Connect Link URL for a given app.
 */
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

/**
 * List connected accounts for the demo user.
 */
app.get('/api/accounts', async (req, res) => {
  try {
    const accounts = await pd.getAccounts({ external_user_id: USER_ID });
    res.json(accounts);
  } catch (err) {
    console.error('Account listing failed:', err);
    res.status(500).json({ error: err.message });
  }
});

/**
 * Manual sync trigger: query Notion and create Calendar events for new tasks.
 */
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

/**
 * Get current sync status.
 */
app.get('/api/sync-status', async (req, res) => {
  res.json({
    lastSyncAt: syncState.lastSyncAt,
    syncedCount: syncState.syncedPageIds.length,
    databaseId: NOTION_DB_ID || null,
    pollIntervalMinutes: config.pollIntervalMinutes,
    running: Boolean(lock.current()),
    lastRunStartedAt: runInfo.lastRunStartedAt,
    lastRunFinishedAt: runInfo.lastRunFinishedAt,
  });
});

/**
 * One-off tool: create a Google Calendar event manually.
 */
app.post('/api/notion-to-google-calendar', async (req, res) => {
  try {
    const { title, date } = req.body;
    if (!title || !date) {
      return res.status(400).json({ error: 'Missing title or date in request body' });
    }

    const event = await createCalendarEvent(title, date);
    res.json({ success: true, event });
  } catch (err) {
    console.error('Manual event creation failed:', err);
    res.status(500).json({ error: err.message });
  }
});

// --- Auto-poll (optional) ---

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

const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, () => {
  console.log(`Notion ↔ Google Calendar sync running at http://localhost:${PORT}`);
});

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
