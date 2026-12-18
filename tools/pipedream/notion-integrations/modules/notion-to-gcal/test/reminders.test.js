import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveReminders, presetErrors } from '../reminders.js';

const cfg = { default: { allDay: 'standard', timed: 'standard' }, byTag: { 'Foundation Task': { allDay: 'heavy' } }, presets: {} };
const mins = (r) => r.overrides.map((o) => o.minutes);

test('standard all-day = 360 and 900', () => assert.deepEqual(mins(resolveReminders({ tags: [] }, cfg, 'allDay')), [360, 900]));
test('standard timed = 60 and 10', () => assert.deepEqual(mins(resolveReminders({ tags: [] }, cfg, 'timed')), [60, 10]));
test('byTag applies per kind', () => {
  assert.equal(resolveReminders({ tags: ['Foundation Task'] }, cfg, 'allDay').overrides.length, 4);
  assert.deepEqual(mins(resolveReminders({ tags: ['Foundation Task'] }, cfg, 'timed')), [60, 10]);
});
test('custom preset overrides a built-in name', () => {
  const c = { ...cfg, presets: { standard: [{ method: 'popup', minutesBefore: 5 }] } };
  assert.deepEqual(resolveReminders({ tags: [] }, c, 'timed').overrides, [{ method: 'popup', minutes: 5 }]);
});
test('timed preset must use minutesBefore', () => {
  const c = { ...cfg, presets: { x: [{ method: 'popup', daysBefore: 1, at: '09:00' }] }, default: { allDay: 'x', timed: 'x' } };
  assert.match(presetErrors(c).join(), /timed reminders need minutesBefore/);
});
