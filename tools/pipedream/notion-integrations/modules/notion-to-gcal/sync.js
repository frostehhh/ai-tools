import { todayInZone } from '../../shared/dates.js';
import { eventFields, pullToNotion, taskFields } from './mapping.js';
import { planActions } from './reconcile.js';
import { resolveReminders } from './reminders.js';

export const emptySummary = () => ({ created: 0, updated: 0, deleted: 0, pulled: 0, conflicts: 0, errors: [] });
export const kindOf = (fields) => (fields.isDatetime ? 'timed' : 'allDay');
export const formatSummary = (s) =>
  `created=${s.created} updated=${s.updated} deleted=${s.deleted} pulled=${s.pulled} conflicts=${s.conflicts} errors=${s.errors.length}`;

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
