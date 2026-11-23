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
