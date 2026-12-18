import test from 'node:test';
import assert from 'node:assert/strict';
import { buildFilter, toTask } from '../tasks.js';
import { defaults } from '../config.js';

const cfg = { timeZone: 'Asia/Manila', ...defaults };

test('filter: status OR and date on or after today', () => {
  const f = buildFilter(cfg, '2026-11-10');
  assert.equal(f.and[0].or.length, 3);
  assert.deepEqual(f.and[0].or[0], { property: 'Status', status: { equals: 'Pending' } });
  assert.deepEqual(f.and[1], { property: 'Due', date: { on_or_after: '2026-11-10' } });
});
test('select-type status uses the select key', () => {
  const c = { ...cfg, notion: { ...cfg.notion, statusPropertyType: 'select' } };
  assert.ok('select' in buildFilter(c, '2026-11-10').and[0].or[0]);
});
test('toTask reads all used properties', () => {
  const t = toTask({
    id: 'p1', url: 'u',
    properties: {
      Name: { title: [{ plain_text: 'A' }, { plain_text: 'B' }] },
      Due: { date: { start: '2026-11-12T09:00:00.000+08:00', end: null, time_zone: null } },
      Status: { status: { name: 'Pending' } },
      Tags: { multi_select: [{ name: 'Work' }] },
      'Duration Minutes': { number: 45 },
    },
  }, cfg);
  assert.deepEqual([t.title, t.start, t.status, t.tags, t.durationMinutes], ['AB', '2026-11-12T09:00:00.000+08:00', 'Pending', ['Work'], 45]);
});

test('lookbackDays moves the window start back', () => {
  const c = { ...cfg, notion: { ...cfg.notion, lookbackDays: 7 } };
  assert.deepEqual(buildFilter(c, '2026-11-10').and[1], { property: 'Due', date: { on_or_after: '2026-11-03' } });
});
