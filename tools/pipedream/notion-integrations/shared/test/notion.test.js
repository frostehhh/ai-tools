import test from 'node:test';
import assert from 'node:assert/strict';
import { BASE, createNotion, pageId } from '../notion.js';

test('pageId normalizes url and dashed forms', () => {
  assert.equal(pageId('https://app.notion.com/2ae50704f72a80d0a2fde885400a0ae4'), '2ae50704f72a80d0a2fde885400a0ae4');
  assert.equal(pageId('https://app.notion.com/p/3de50704f72a81a7ab7ec001781080da'), '3de50704f72a81a7ab7ec001781080da');
  assert.equal(pageId('2AE50704-F72A-80D0-A2FD-E885400A0AE4'), '2ae50704f72a80d0a2fde885400a0ae4');
  assert.equal(pageId('https://app.notion.com/p/Fleeting-Notes-2b650704f72a80ee9273c857fe94af2f'), '2b650704f72a80ee9273c857fe94af2f');
  assert.equal(pageId('https://app.notion.com/p/How-can-people-meaningfully-transition-towards-change-3e850704f72a8028b33cfd679694f801'), '3e850704f72a8028b33cfd679694f801');
  assert.equal(pageId('https://app.notion.com/p/knowledge-43b50704f72a8181899bfd99d26175c0?pvs=4'), '43b50704f72a8181899bfd99d26175c0');
  assert.equal(pageId('nope'), null);
  assert.equal(pageId(null), null);
});

test('queryDatabase paginates and passes body', async () => {
  const calls = [];
  const pages = [{ results: [{ id: 'a' }], has_more: true, next_cursor: 'c1' }, { results: [{ id: 'b' }], has_more: false }];
  const proxy = { request: async (slug, url, opts) => { calls.push({ slug, url, opts }); return pages.shift(); } };
  const out = await createNotion(proxy).queryDatabase('db', { filter: { x: 1 } });
  assert.deepEqual(out.map((p) => p.id), ['a', 'b']);
  assert.equal(calls[0].url, `${BASE}/databases/db/query`);
  assert.deepEqual(calls[0].opts.body, { page_size: 100, filter: { x: 1 } });
  assert.equal(calls[1].opts.body.start_cursor, 'c1');
  assert.equal(calls[0].opts.idempotent, true);
});

test('createPage and updatePage shapes', async () => {
  const calls = [];
  const proxy = { request: async (slug, url, opts) => { calls.push({ url, opts }); return {}; } };
  const n = createNotion(proxy);
  await n.createPage('db', { Name: {} });
  await n.updatePage('p', { Name: {} });
  assert.deepEqual(calls[0], { url: `${BASE}/pages`, opts: { method: 'POST', body: { parent: { database_id: 'db' }, properties: { Name: {} } } } });
  assert.deepEqual(calls[1], { url: `${BASE}/pages/p`, opts: { method: 'PATCH', body: { properties: { Name: {} } } } });
});
