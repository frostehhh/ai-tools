import test from 'node:test';
import assert from 'node:assert/strict';
import * as fm from '../frontmatter.js';

const NOTE = `---
tags:
  - fleeting-note
  - philosophy
  - task
dateCreated: 2026-02-22T23:08:46
author: Jane Doe
isDraft: true
status: 0-open/backlog
source_url: https://app.notion.com/30f50704f72a8035898df047c7147d36
Source: Notion
---

Body line with --- dashes
- list item`;

test('read returns tags, status and link fields', () => {
  assert.deepEqual(fm.read(NOTE), {
    tags: ['fleeting-note', 'philosophy', 'task'],
    status: '0-open/backlog',
    sourceUrl: 'https://app.notion.com/30f50704f72a8035898df047c7147d36',
    source: 'Notion',
    author: 'Jane Doe',
  });
});

test('read handles trailing-space tags key, missing status and Dataview key', () => {
  const t = '---\ntags: \n  - fleeting-note\ndateCreated: 2026-11-18T23:53:00\nrelated:: \n  - "[[X]]"\n---\nbody';
  assert.deepEqual(fm.read(t), { tags: ['fleeting-note'], status: null, sourceUrl: null, source: null, author: null });
});

test('read on file without frontmatter', () => {
  assert.deepEqual(fm.read('just text'), { tags: [], status: null, sourceUrl: null, source: null, author: null });
});

test('update with no changes is byte-identical', () => {
  assert.equal(fm.update(NOTE, {}), NOTE);
});

test('update status changes only that line and keeps body and dateCreated', () => {
  const out = fm.update(NOTE, { set: { status: '3-completed/done' } });
  assert.equal(out, NOTE.replace('status: 0-open/backlog', 'status: 3-completed/done'));
});

test('tag add/remove keeps order and 2-space block style', () => {
  const out = fm.update(NOTE, { tagsAdd: ['psychology', 'task'], tagsRemove: ['philosophy'] });
  assert.match(out, /^---\ntags:\n {2}- fleeting-note\n {2}- task\n {2}- psychology\ndateCreated: 2026-02-22T23:08:46\n/);
  assert.ok(out.endsWith('Body line with --- dashes\n- list item'));
});

test('update adds missing keys at the end and creates tags list', () => {
  const t = '---\nauthor: A\n---\nbody';
  const out = fm.update(t, { set: { source_url: 'https://app.notion.com/p/x', Source: 'Notion' }, tagsAdd: ['a'] });
  assert.equal(out, '---\nauthor: A\nsource_url: https://app.notion.com/p/x\nSource: Notion\ntags:\n  - a\n---\nbody');
});

test('build writes fields in order with block lists', () => {
  const out = fm.build({ tags: ['fleeting-note', 'task'], dateCreated: '2026-11-18T22:33:59', isDraft: true }, '\nhello\n');
  assert.equal(out, '---\ntags:\n  - fleeting-note\n  - task\ndateCreated: 2026-11-18T22:33:59\nisDraft: true\n---\n\nhello\n');
});

test('empty frontmatter block is recognized', () => {
  assert.deepEqual(fm.split('---\n---\nbody'), { yaml: '', body: 'body', has: true });
});
