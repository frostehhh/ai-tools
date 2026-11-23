import { toEventTimes } from './mapping.js';

const BASE = 'https://www.googleapis.com/calendar/v3';
export const eventsUrl = (calendarId) => `${BASE}/calendars/${encodeURIComponent(calendarId)}/events`;

export function createCalendar(proxy) {
  const call = (url, opts) => proxy.request('google_calendar', url, opts);
  async function listChanges(calendarId, syncToken) {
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
  }
  return {
    listChanges,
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
    async setReminders(calendarId, eventId, reminders) {
      return call(`${eventsUrl(calendarId)}/${eventId}`, { method: 'PATCH', body: { reminders } });
    },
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
