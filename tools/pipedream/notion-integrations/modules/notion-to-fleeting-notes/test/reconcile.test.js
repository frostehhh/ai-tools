import test from 'node:test';
import assert from 'node:assert/strict';
import { planActions, snapshot } from '../reconcile.js';

const row = (pageId, o = {}) => ({ pageId, url: `https://app.notion.com/p/${pageId}`, title: `T ${pageId}`, status: 'Not started', tags: [], createdTime: '2026-01-01T00:00:00.000Z', ...o });
const file = (relPath, linkId = null, o = {}) => ({ relPath, title: relPath.slice(0, -3), status: null, tags: ['fleeting-note'], linkId, ...o });
const types = (actions) => actions.map((a) => a.type);

test('adopts when link matches; never by title', () => {
  const a = planActions({ rows: [row('a'), row('b', { title: 'Same' })], files: [file('x.md', 'a'), file('Same.md')], state: { pairs: {} } });
  assert.deepEqual(types(a), ['adopt', 'createFile', 'createRow']);
  assert.equal(a[0].row.pageId, 'a');
});

test('creates come after pairing actions', () => {
  const a = planActions({ rows: [row('new'), row('a')], files: [file('u.md'), file('x.md', 'a')], state: { pairs: {} } });
  assert.deepEqual(types(a), ['adopt', 'createFile', 'createRow']);
});

test('forget when row or file missing', () => {
  const pair = (relPath) => ({ relPath, baseline: { notion: snapshot(row('a')), obsidian: snapshot(file(relPath, 'a')) } });
  assert.deepEqual(types(planActions({ rows: [], files: [file('x.md', 'a')], state: { pairs: { a: pair('x.md') } } })), ['forget', 'orphan']);
  assert.deepEqual(types(planActions({ rows: [row('a')], files: [], state: { pairs: { a: pair('x.md') } } })), ['forget', 'createFile']);
});

test('renamed file stays paired via link; no diff -> no action', () => {
  const pairs = { a: { relPath: 'old.md', baseline: { notion: snapshot(row('a')), obsidian: snapshot(file('old.md', 'a')) } } };
  assert.deepEqual(planActions({ rows: [row('a')], files: [file('new.md', 'a')], state: { pairs } }), []);
});

test('diff hook produces sync action only when changes exist', () => {
  const pairs = { a: { relPath: 'x.md', baseline: { notion: snapshot(row('a')), obsidian: snapshot(file('x.md', 'a')) } } };
  const args = { rows: [row('a')], files: [file('x.md', 'a')], state: { pairs } };
  assert.deepEqual(planActions({ ...args, diff: () => ({ toNotion: { tagsAdd: [] }, toObsidian: {} }) }), []);
  assert.deepEqual(types(planActions({ ...args, diff: () => ({ toNotion: { status: 'Done' }, toObsidian: {} }) })), ['sync']);
});

test('linked file with no row is orphan; second file with same link is duplicate', () => {
  assert.deepEqual(types(planActions({ rows: [], files: [file('x.md', 'gone')], state: { pairs: {} } })), ['orphan']);
  assert.deepEqual(types(planActions({ rows: [row('a')], files: [file('x.md', 'a'), file('y.md', 'a')], state: { pairs: {} } })), ['adopt', 'duplicateLink']);
});
