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
