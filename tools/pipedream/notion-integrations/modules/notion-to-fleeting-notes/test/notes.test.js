import test from 'node:test';
import assert from 'node:assert/strict';
import { optionsOf, toProperties, toRow } from '../notes.js';
import { baseCfg } from './helpers.js';

const cfg = baseCfg();

test('toRow reads title, status, tags and normalizes id', () => {
  const r = toRow({
    id: '2ae50704-f72a-80d0-a2fd-e885400a0ae4',
    url: 'https://app.notion.com/p/2ae50704f72a80d0a2fde885400a0ae4',
    created_time: '2026-11-18T14:33:00.000Z',
    properties: {
      Name: { title: [{ plain_text: 'Why ' }, { plain_text: 'me?' }] },
      Status: { status: { name: 'In progress' } },
      Tags: { multi_select: [{ name: 'Psychology' }] },
    },
  }, cfg);
  assert.deepEqual(r, {
    pageId: '2ae50704f72a80d0a2fde885400a0ae4',
    url: 'https://app.notion.com/p/2ae50704f72a80d0a2fde885400a0ae4',
    createdTime: '2026-11-18T14:33:00.000Z',
    archived: false,
    title: 'Why me?',
    status: 'In progress',
    tags: ['Psychology'],
  });
});

test('toProperties only includes given fields', () => {
  assert.deepEqual(toProperties({ status: 'Done' }, cfg), { Status: { status: { name: 'Done' } } });
  assert.deepEqual(toProperties({ title: 'T', tags: ['A'] }, cfg), {
    Name: { title: [{ text: { content: 'T' } }] },
    Tags: { multi_select: [{ name: 'A' }] },
  });
});

test('optionsOf reads status and tag options', () => {
  const o = optionsOf({ properties: { Status: { status: { options: [{ name: 'Done' }] } }, Tags: { multi_select: { options: [{ name: 'General' }] } } } }, cfg);
  assert.ok(o.statuses.has('Done'));
  assert.deepEqual(o.tags, ['General']);
});
