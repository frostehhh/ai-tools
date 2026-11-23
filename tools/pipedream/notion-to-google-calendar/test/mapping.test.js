import test from 'node:test';
import assert from 'node:assert/strict';
import { taskFields, toEventTimes } from '../mapping.js';
import { DEFAULTS as cfg } from '../config.js';

const t = (o) => ({ title: 'A', start: '2026-11-12', end: null, timeZone: null, durationMinutes: null, ...o });

test('date only -> one-day all-day', () => {
  assert.deepEqual(toEventTimes(taskFields(t({}), cfg)), { start: { date: '2026-11-12' }, end: { date: '2026-11-13' } });
});
test('date range -> exclusive end', () => {
  assert.deepEqual(toEventTimes(taskFields(t({ end: '2026-11-14' }), cfg)).end, { date: '2026-11-15' });
});
test('datetime without end uses Duration Minutes, else default', () => {
  const a = taskFields(t({ start: '2026-11-12T09:00:00.000+08:00' }), cfg);
  assert.deepEqual([a.start, a.end, a.derivedEnd, a.timeZone], ['2026-11-12T01:00:00.000Z', '2026-11-12T02:00:00.000Z', true, 'Asia/Manila']);
  assert.equal(taskFields(t({ start: '2026-11-12T09:00:00.000+08:00', durationMinutes: 30 }), cfg).end, '2026-11-12T01:30:00.000Z');
});
test('datetime range and Notion time_zone are respected', () => {
  const f = taskFields(t({ start: '2026-11-12T09:00:00.000', end: '2026-11-12T11:00:00.000', timeZone: 'America/New_York' }), cfg);
  assert.deepEqual(toEventTimes(f), {
    start: { dateTime: '2026-11-12T09:00:00', timeZone: 'America/New_York' },
    end: { dateTime: '2026-11-12T11:00:00', timeZone: 'America/New_York' },
  });
  assert.equal(f.derivedEnd, false);
});
