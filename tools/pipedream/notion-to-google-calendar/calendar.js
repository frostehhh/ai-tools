import { toEventTimes } from './mapping.js';

const BASE = 'https://www.googleapis.com/calendar/v3';
export const eventsUrl = (calendarId) => `${BASE}/calendars/${encodeURIComponent(calendarId)}/events`;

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
