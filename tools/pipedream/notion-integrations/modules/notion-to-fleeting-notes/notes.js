import { pageId } from '../../shared/notion.js';

export function toRow(page, cfg) {
  const p = page.properties ?? {};
  const n = cfg.notion;
  return {
    pageId: pageId(page.id),
    url: page.url,
    createdTime: page.created_time,
    archived: Boolean(page.archived || page.in_trash),
    title: (p[n.titleProperty]?.title ?? []).map((t) => t.plain_text).join('').normalize('NFC'),
    status: p[n.statusProperty]?.[n.statusPropertyType]?.name ?? null,
    tags: (p[n.tagsProperty]?.multi_select ?? []).map((t) => t.name),
  };
}

export function toProperties({ title, status, tags }, cfg) {
  const n = cfg.notion;
  return {
    ...(title !== undefined && { [n.titleProperty]: { title: [{ text: { content: title } }] } }),
    ...(status !== undefined && { [n.statusProperty]: { [n.statusPropertyType]: status ? { name: status } : null } }),
    ...(tags !== undefined && { [n.tagsProperty]: { multi_select: tags.map((t) => ({ name: t })) } }),
  };
}

export function optionsOf(db, cfg) {
  const n = cfg.notion;
  const props = db?.properties ?? {};
  return {
    statuses: new Set((props[n.statusProperty]?.[n.statusPropertyType]?.options ?? []).map((o) => o.name)),
    tags: (props[n.tagsProperty]?.multi_select?.options ?? []).map((o) => o.name),
  };
}

export const describeSchema = (db) =>
  Object.fromEntries(
    Object.entries(db?.properties ?? {}).map(([k, v]) => [
      k,
      { type: v.type, ...(v[v.type]?.options && { options: v[v.type].options.map((o) => o.name) }) },
    ])
  );
