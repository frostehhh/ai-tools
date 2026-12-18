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
      status: () => ({
        lastRunStartedAt: state.lastRunStartedAt,
        lastRunFinishedAt: state.lastRunFinishedAt,
        syncedCount: Object.keys(state.pages).length,
        databaseId: cfg.notion.databaseId || null,
        calendarId: state.calendarId,
        pollIntervalMinutes: cfg.pollIntervalMinutes,
      }),
      routes(router) {
        router.post('/manual-event', async (req, res) => {
          try {
            const { title, date } = req.body ?? {};
            if (!title || !date) return res.status(400).json({ error: 'Missing title or date in request body' });
            const calendarId = state.calendarId ?? (await calendar.ensureCalendar(cfg.calendar.name, cfg.timeZone));
            const event = await calendar.createManualEvent(calendarId, { title, date, timeZone: cfg.timeZone });
            res.json({ success: true, event });
          } catch (err) {
            console.error('Manual event creation failed:', err);
            res.status(500).json({ error: err.message });
          }
        });

        router.post('/reapply-reminders', async (req, res) => {
          const result = { updated: 0, errors: [] };
          for (const [pageId, tracked] of Object.entries(state.pages)) {
            try {
              const t = await tasks.getTask(pageId);
              const kind = tracked.baseline.isDatetime ? 'timed' : 'allDay';
              await calendar.setReminders(state.calendarId, tracked.eventId, resolveReminders(t, cfg.reminders, kind));
              result.updated++;
            } catch (err) {
              result.errors.push({ pageId, error: err.message });
            }
          }
          res.json(result);
        });

        router.post('/cleanup-legacy', async (req, res) => {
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
      },
      close: () => store.close(),
    };
  },
};
