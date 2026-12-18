import { pageId } from '../../../shared/notion.js';

const STATUSES = ['Not started', 'In progress', 'On-hold', 'Archived/Dropped', 'Done'];

export function fakeNotion({ tags = ['Philosophy', 'Psychology', 'General', 'Software Engineer', 'Self-help'], markdown = {} } = {}) {
  const pages = new Map();
  const calls = { update: [], create: [], markdown: [] };
  let seq = 0;
  const toPage = (id, { title, status, tags: t = [], created = '2026-11-18T14:33:59.000Z' }) => ({
    id,
    url: `https://app.notion.com/p/${pageId(id)}`,
    created_time: created,
    archived: false,
    properties: {
      Name: { title: [{ plain_text: title }] },
      Status: { status: status ? { name: status } : null },
      Tags: { multi_select: t.map((name) => ({ name })) },
    },
  });
  const apply = (page, props) => {
    if (props.Name) page.properties.Name = { title: [{ plain_text: props.Name.title[0].text.content }] };
    if (props.Status) page.properties.Status = { status: props.Status.status };
    if (props.Tags) page.properties.Tags = { multi_select: props.Tags.multi_select.map(({ name }) => ({ name })) };
    return page;
  };
  return {
    calls,
    pages,
    add(id, fields) { pages.set(id, toPage(id, fields)); },
    async getDatabase() {
      return { properties: { Name: { type: 'title' }, Status: { type: 'status', status: { options: STATUSES.map((name) => ({ name })) } }, Tags: { type: 'multi_select', multi_select: { options: tags.map((name) => ({ name })) } } } };
    },
    async queryDatabase() { return [...pages.values()].map((p) => structuredClone(p)); },
    async updatePage(id, props) {
      calls.update.push({ id, props });
      return structuredClone(apply(pages.get(id), props));
    },
    async createPage(databaseId, props) {
      const id = (++seq).toString(16).padStart(32, 'f');
      calls.create.push({ databaseId, props });
      pages.set(id, apply(toPage(id, { title: '', status: null, created: new Date().toISOString() }), props));
      return structuredClone(pages.get(id));
    },
    async getMarkdown(id) {
      calls.markdown.push(id);
      if (markdown[id] instanceof Error) throw markdown[id];
      return markdown[id] ?? '';
    },
  };
}
