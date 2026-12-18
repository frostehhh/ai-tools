import test from 'node:test';
import assert from 'node:assert/strict';
import { eventFields, pullToNotion, sameFields, taskFields, toEventTimes } from '../mapping.js';
import { defaults } from '../config.js';

const cfg = { timeZone: 'Asia/Manila', ...defaults };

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

test('timed round trip: task -> event -> fields is unchanged', () => {
  const f = taskFields(t({ start: '2026-11-12T09:00:00.000+08:00' }), cfg);
  const times = toEventTimes(f);
  const echo = { summary: 'A', start: { dateTime: `${times.start.dateTime}+08:00`, timeZone: 'Asia/Manila' }, end: { dateTime: `${times.end.dateTime}+08:00`, timeZone: 'Asia/Manila' } };
  assert.ok(sameFields(eventFields(echo), f));
});
test('all-day round trip with range', () => {
  const f = taskFields(t({ end: '2026-11-14' }), cfg);
  assert.ok(sameFields(eventFields({ summary: 'A', ...toEventTimes(f) }), f));
});
test('pull keeps a derived end as no end', () => {
  const base = taskFields(t({ start: '2026-11-12T09:00:00.000+08:00' }), cfg);
  const moved = { ...base, start: '2026-11-12T03:00:00.000Z', end: '2026-11-12T04:00:00.000Z' };
  const { date, baseline } = pullToNotion(moved, base, cfg);
  assert.deepEqual(date, { start: '2026-11-12T11:00:00', end: null, time_zone: 'Asia/Manila' });
  assert.ok(sameFields(taskFields(t({ start: date.start, timeZone: date.time_zone }), cfg), baseline));
});
test('pull writes an explicit end when the length changed', () => {
  const base = taskFields(t({ start: '2026-11-12T09:00:00.000+08:00' }), cfg);
  const longer = { ...base, end: '2026-11-12T03:00:00.000Z' };
  assert.equal(pullToNotion(longer, base, cfg).date.end, '2026-11-12T11:00:00');
});
test('timed event changed to all-day pulls date values', () => {
  const base = taskFields(t({ start: '2026-11-12T09:00:00.000+08:00' }), cfg);
  const { date } = pullToNotion(eventFields({ summary: 'A', start: { date: '2026-11-13' }, end: { date: '2026-11-14' } }), base, cfg);
  assert.deepEqual(date, { start: '2026-11-13', end: null, time_zone: null });
});
