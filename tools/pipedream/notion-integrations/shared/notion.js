export const BASE = 'https://api.notion.com/v1';
export const pageId = (s) => s?.replace(/-/g, '').match(/[0-9a-f]{32,}/gi)?.at(-1)?.slice(-32).toLowerCase() ?? null;

export function createNotion(proxy) {
  const call = (url, opts) => proxy.request('notion', url, opts);
  return {
    async queryDatabase(databaseId, body = {}) {
      const out = [];
      let cursor;
      do {
        const r = await call(`${BASE}/databases/${databaseId}/query`, {
          method: 'POST',
          idempotent: true,
          body: { page_size: 100, ...body, ...(cursor && { start_cursor: cursor }) },
        });
        out.push(...(r.results ?? []));
        cursor = r.has_more ? r.next_cursor : undefined;
      } while (cursor);
      return out;
    },
    getDatabase: (id) => call(`${BASE}/databases/${id}`),
    getPage: (id) => call(`${BASE}/pages/${id}`),
    updatePage: (id, properties) => call(`${BASE}/pages/${id}`, { method: 'PATCH', body: { properties } }),
    createPage: (databaseId, properties) =>
      call(`${BASE}/pages`, { method: 'POST', body: { parent: { database_id: databaseId }, properties } }),
    async getMarkdown(id) {
      const r = await call(`${BASE}/pages/${id}/markdown?markdown_version=v2`);
      return r?.markdown ?? '';
    },
  };
}
