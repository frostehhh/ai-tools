import { addDays } from './dates.js';

const BASE = 'https://api.notion.com/v1';

export function buildFilter(cfg, today) {
  const n = cfg.notion;
  return {
    and: [
      { or: n.statuses.map((s) => ({ property: n.statusProperty, [n.statusPropertyType]: { equals: s } })) },
      { property: n.dateProperty, date: { on_or_after: addDays(today, -n.lookbackDays) } },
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
  };
}
