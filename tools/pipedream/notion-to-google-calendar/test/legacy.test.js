import test from 'node:test';
import assert from 'node:assert/strict';
import { isLegacy } from '../legacy.js';

test('matches only old, live, untracked entries', () => {
  assert.ok(isLegacy({ description: 'Synced from Notion task: A' }));
  assert.ok(!isLegacy({ description: 'Synced from Notion: https://notion.so/x' }));
  assert.ok(!isLegacy({ description: 'Synced from Notion task: A', extendedProperties: { private: { notionPageId: 'p' } } }));
  assert.ok(!isLegacy({ description: 'Synced from Notion task: A', status: 'cancelled' }));
});
