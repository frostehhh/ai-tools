import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { loadState, saveState, emptyState } from '../state.js';

test('missing file -> empty state; save then load round-trips; no tmp left', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'state-'));
  const file = path.join(dir, 'sync-state.json');
  assert.deepEqual(loadState(file), emptyState());
  const s = { ...emptyState(), calendarId: 'c', pages: { p: { eventId: 'e', baseline: {} } } };
  saveState(s, file);
  assert.deepEqual(loadState(file), s);
  assert.equal(fs.existsSync(`${file}.tmp`), false);
});
test('corrupt file throws a clear error', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'state-'));
  const file = path.join(dir, 'sync-state.json');
  fs.writeFileSync(file, '{');
  assert.throws(() => loadState(file), /not valid JSON/);
});
