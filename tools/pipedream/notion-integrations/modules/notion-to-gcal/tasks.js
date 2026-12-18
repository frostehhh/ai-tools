import { addDays } from '../../shared/dates.js';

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

export function createTasks(notion, cfg) {
  const n = cfg.notion;
  return {
    async queryTasks(today) {
      const pages = await notion.queryDatabase(n.databaseId, { filter: buildFilter(cfg, today) });
      return pages.map((pg) => toTask(pg, cfg)).filter((t) => t.title && t.start);
    },
    async getTask(pageId) {
      return toTask(await notion.getPage(pageId), cfg);
    },
    updatePage(pageId, { title, date }) {
      return notion.updatePage(pageId, { [n.titleProperty]: { title: [{ text: { content: title } }] }, [n.dateProperty]: { date } });
    },
    markDropped(pageId) {
      return notion.updatePage(pageId, { [n.statusProperty]: { [n.statusPropertyType]: { name: n.droppedStatus } } });
    },
  };
}
