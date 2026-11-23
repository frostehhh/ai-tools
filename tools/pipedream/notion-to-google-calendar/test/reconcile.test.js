import test from 'node:test';
import assert from 'node:assert/strict';
import { planActions } from '../reconcile.js';

const fields = (o = {}) => ({ title: 'A', isDatetime: false, start: '2026-11-12', end: null, ...o });
const task = (o = {}) => ({ pageId: 'p1', tags: [], fields: fields(o) });
const state = (b) => ({ pages: { p1: { eventId: 'e1', baseline: b ?? fields() } } });
const ev = (o = {}) => ({ id: 'e1', summary: 'A', start: { date: '2026-11-12' }, end: { date: '2026-11-13' }, ...o });
const two = { enabled: true, onEventDeleted: 'markDropped' };
const plan = (o) => planActions({ removed: new Set(), changes: [], full: false, twoWay: two, ...o });
const types = (as) => as.map((a) => a.type);

test('new task -> create', () => assert.deepEqual(types(plan({ tasks: [task()], state: { pages: {} } })), ['create']));
test('unchanged and absent from delta -> nothing', () => assert.deepEqual(plan({ tasks: [task()], state: state() }), []));
test('title, date, and time changes -> patchEvent', () => {
  for (const o of [{ title: 'B' }, { start: '2026-11-15' }, { isDatetime: true, start: '2026-11-12T01:00:00.000Z', end: '2026-11-12T02:00:00.000Z' }]) {
    assert.deepEqual(types(plan({ tasks: [task(o)], state: state() })), ['patchEvent']);
  }
});
test('status left list -> deleteEvent', () => {
  const [a] = plan({ tasks: [], removed: new Set(['p1']), state: state() });
  assert.deepEqual([a.type, a.eventId], ['deleteEvent', 'e1']);
});
test('removed task whose event is already cancelled -> forget', () => {
  assert.deepEqual(types(plan({ tasks: [], removed: new Set(['p1']), changes: [ev({ status: 'cancelled' })], state: state() })), ['forget']);
});
test('active past-dated task keeps its entry', () => assert.deepEqual(plan({ tasks: [], state: state() }), []));
test('full list adopts an untracked event for a known page', () => {
  const e = ev({ extendedProperties: { private: { notionPageId: 'p1' } } });
  assert.deepEqual(types(plan({ tasks: [task()], changes: [e], full: true, state: { pages: {} } })), ['adopt']);
  assert.deepEqual(types(plan({ tasks: [task({ title: 'B' })], changes: [e], full: true, state: { pages: {} } })), ['adopt', 'patchEvent']);
});
test('delta never adopts', () => {
  const e = ev({ extendedProperties: { private: { notionPageId: 'p1' } } });
  assert.deepEqual(types(plan({ tasks: [task()], changes: [e], state: { pages: {} } })), ['create']);
});

test('calendar-only edit -> patchPage', () => {
  const [a] = plan({ tasks: [task()], changes: [ev({ summary: 'C' })], state: state() });
  assert.deepEqual([a.type, a.fields.title], ['patchPage', 'C']);
});
test('both edited -> Notion wins, flagged', () => {
  const [a] = plan({ tasks: [task({ title: 'N' })], changes: [ev({ summary: 'C' })], state: state() });
  assert.deepEqual([a.type, a.conflict], ['patchEvent', true]);
});
test('cancelled event -> markDropped', () => {
  assert.deepEqual(types(plan({ tasks: [task()], changes: [ev({ status: 'cancelled' })], state: state() })), ['markDropped']);
});
test('full list without the event -> markDropped', () => {
  assert.deepEqual(types(plan({ tasks: [task()], full: true, state: state() })), ['markDropped']);
});
test('ignore mode -> forget then create', () => {
  const as = plan({ twoWay: { ...two, onEventDeleted: 'ignore' }, tasks: [task()], changes: [ev({ status: 'cancelled' })], state: state() });
  assert.deepEqual(types(as), ['forget', 'create']);
});
test('own write echoed in delta -> nothing', () => {
  assert.deepEqual(plan({ tasks: [task()], changes: [ev()], state: state() }), []);
});
test('twoWay disabled ignores calendar edits', () => {
  assert.deepEqual(plan({ twoWay: { ...two, enabled: false }, tasks: [task()], changes: [ev({ summary: 'C' })], state: state() }), []);
});
