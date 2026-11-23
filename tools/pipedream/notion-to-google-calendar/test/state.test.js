import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createStore, emptyState } from '../state.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'state-'));

test('missing file -> empty state; save then load round-trips', () => {
  const file = path.join(tmp(), 'sync-state.db');
  const store = createStore(file);
  assert.deepEqual(store.load(), emptyState());
  const s = { ...emptyState(), calendarId: 'c', syncToken: 't', pages: { p: { eventId: 'e', baseline: { title: 'A', isDatetime: false } } } };
  store.save(s);
  store.close();
  const again = createStore(file);
  assert.deepEqual(again.load(), s);
  again.close();
});

test('page removed from state is deleted; null meta cleared', () => {
  const file = path.join(tmp(), 'sync-state.db');
  const store = createStore(file);
  const s = { ...emptyState(), syncToken: 't', pages: { a: { eventId: '1', baseline: {} }, b: { eventId: '2', baseline: {} } } };
  store.save(s);
  delete s.pages.a;
  s.syncToken = null;
  store.save(s);
  assert.deepEqual(store.load(), s);
  store.close();
});

test('corrupt database throws a clear error', () => {
  const file = path.join(tmp(), 'sync-state.db');
  fs.writeFileSync(file, 'this is definitely not a sqlite database file, just text padding '.repeat(20));
  assert.throws(() => createStore(file), /not a valid SQLite database/);
});

test('legacy sync-state.json is imported once and renamed', () => {
  const dir = tmp();
  const file = path.join(dir, 'sync-state.db');
  const legacy = path.join(dir, 'sync-state.json');
  const s = { ...emptyState(), calendarId: 'c', syncToken: 't', pages: { p: { eventId: 'e', baseline: { title: 'A' } } } };
  fs.writeFileSync(legacy, JSON.stringify(s));
  const store = createStore(file);
  assert.deepEqual(store.load(), s);
  assert.equal(fs.existsSync(legacy), false);
  assert.equal(fs.existsSync(`${legacy}.migrated`), true);
  store.close();
});
