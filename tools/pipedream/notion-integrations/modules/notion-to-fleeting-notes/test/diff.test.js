import test from 'node:test';
import assert from 'node:assert/strict';
import { diffPair, snapshot } from '../reconcile.js';
import { createMapping, fileName } from '../mapping.js';
import { baseCfg } from './helpers.js';

const map = createMapping(baseCfg(), {
  customStatuses: ['0-open/backlog', '1-onHold/on-hold', '2-inProgress/in-progress', '3-completed/done'],
  vaultTags: new Set(['fleeting-note', 'task', 'psychology', 'philosophy']),
  notionOptions: { statuses: new Set(['Not started', 'In progress', 'On-hold', 'Archived/Dropped', 'Done']), tags: ['Psychology', 'Philosophy'] },
});

const row = (o = {}) => ({ pageId: 'a', title: 'Q', status: 'Not started', tags: ['Psychology'], ...o });
const file = (o = {}) => ({ relPath: 'Q.md', title: 'Q', status: '0-open/backlog', tags: ['fleeting-note', 'psychology', 'task'], linkId: 'a', ...o });
const pair = (r = row(), f = file()) => ({ relPath: f.relPath, baseline: { notion: snapshot(r), obsidian: snapshot(f) } });
const d = (r, f, p = pair()) => diffPair({ ...row(), ...r }, { ...file(), ...f }, p, map, fileName);
const empty = { toNotion: { tagsAdd: [], tagsRemove: [] }, toObsidian: { tagsAdd: [], tagsRemove: [] }, conflicts: [], unmapped: [] };

test('no change -> empty diff', () => {
  assert.deepEqual(d({}, {}), empty);
});

test('Notion status change -> vault status', () => {
  assert.equal(d({ status: 'Done' }, {}).toObsidian.status, '3-completed/done');
});

test('vault status change -> Notion status', () => {
  assert.equal(d({}, { status: '2-inProgress/in-progress' }).toNotion.status, 'In progress');
});

test('both changed -> Obsidian wins with conflict', () => {
  const x = d({ status: 'Done' }, { status: '1-onHold/on-hold' });
  assert.equal(x.toNotion.status, 'On-hold');
  assert.equal(x.toObsidian.status, undefined);
  assert.deepEqual(x.conflicts, ['status']);
});

test('Archived/Dropped stays when vault done is unchanged', () => {
  const r = row({ status: 'Archived/Dropped' });
  const f = file({ status: '3-completed/done' });
  assert.deepEqual(diffPair(r, f, pair(r, f), map, fileName), empty);
});

test('missing vault status is never pushed', () => {
  const f0 = file({ status: '0-open/backlog' });
  const x = diffPair(row(), file({ status: null }), pair(row(), f0), map, fileName);
  assert.equal(x.toNotion.status, undefined);
});

test('tag added in vault -> added in Notion, fixed tags never pushed', () => {
  const x = d({}, { tags: ['fleeting-note', 'psychology', 'task', 'philosophy'] });
  assert.deepEqual(x.toNotion.tagsAdd, ['Philosophy']);
});

test('tag removed in Notion -> removed in vault', () => {
  const x = d({ tags: [] }, {});
  assert.deepEqual(x.toObsidian.tagsRemove, ['psychology']);
});

test('tag added in Notion -> mapped tag added in vault', () => {
  assert.deepEqual(d({ tags: ['Psychology', 'Philosophy'] }, {}).toObsidian.tagsAdd, ['philosophy']);
  assert.deepEqual(d({ tags: ['Psychology', 'Brand New'] }, {}).toObsidian.tagsAdd, ['notion/brand-new']);
});

test('same tag touched on both sides -> vault wins', () => {
  const x = d({ tags: [] }, { tags: ['fleeting-note', 'task'] });
  assert.deepEqual(x.toObsidian.tagsRemove, []);
  assert.deepEqual(x.toNotion.tagsRemove, []);
  assert.deepEqual(x.conflicts, ['tags']);
});

test('Notion title change -> rename; vault rename -> Notion title', () => {
  assert.equal(d({ title: 'New: title?' }, {}).toObsidian.relPath, 'New- title?.md');
  assert.equal(d({}, { title: 'Renamed', relPath: 'Renamed.md' }).toNotion.title, 'Renamed');
});

test('unmappable status is reported, not pushed', () => {
  const x = d({}, { status: '9-x/y' });
  assert.equal(x.toNotion.status, undefined);
  assert.deepEqual(x.unmapped, ['status:9-x/y']);
});
