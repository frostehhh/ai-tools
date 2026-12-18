import test from 'node:test';
import assert from 'node:assert/strict';
import { todayInZone, zonedWallToInstant, wallInZone, toInstant } from '../dates.js';

test('today in Manila crosses the UTC date', () => {
  assert.equal(todayInZone('Asia/Manila', new Date('2026-11-10T20:00:00Z')), '2026-11-11');
});
test('Manila wall time to instant', () => {
  assert.equal(new Date(zonedWallToInstant('2026-11-12T09:00:00', 'Asia/Manila')).toISOString(), '2026-11-12T01:00:00.000Z');
});
test('DST zone round-trips in summer and winter', () => {
  for (const wall of ['2026-07-01T09:00:00', '2026-01-15T09:00:00']) {
    assert.equal(wallInZone(zonedWallToInstant(wall, 'America/New_York'), 'America/New_York'), wall);
  }
});
test('offset value ignores the zone', () => {
  assert.equal(toInstant('2026-11-12T09:00:00.000+08:00', 'America/New_York'), Date.parse('2026-11-12T01:00:00Z'));
});
