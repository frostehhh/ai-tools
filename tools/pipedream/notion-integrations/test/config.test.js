import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { loadConfig, moduleConfig } from '../config.js';

const none = new URL('./does-not-exist.json', import.meta.url);
const withFile = (json) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-')), 'integrations.config.json');
  fs.writeFileSync(file, JSON.stringify(json));
  return file;
};
const load = (env = {}) => loadConfig({ env, file: none });
const gcal = (c) => c.modules['notion-to-gcal'];

test('defaults', () => {
  const c = load();
  assert.equal(gcal(c).pollIntervalMinutes, 30);
  assert.equal(c.staleLockMinutes, 15);
  assert.deepEqual(gcal(c).notion.statuses, ['Pending', 'In progress', 'On-hold']);
});
test('env overrides', () => {
  const c = load({ POLL_INTERVAL_MINUTES: '5', NOTION_DATABASE_ID: 'abc', PIPEDREAM_USER_ID: 'me' });
  assert.deepEqual([gcal(c).pollIntervalMinutes, gcal(c).notion.databaseId, c.pipedream.userId], [5, 'abc', 'me']);
});
test('rejects bad interval and time zone with paths', () => {
  assert.throws(() => load({ POLL_INTERVAL_MINUTES: '0.2' }), /modules\.notion-to-gcal\.pollIntervalMinutes/);
  assert.throws(() => load({ SYNC_TIME_ZONE: 'Nope/Zone' }), /timeZone/);
});
test('rejects unknown keys, unknown modules and unknown presets', () => {
  assert.throws(() => loadConfig({ env: {}, file: withFile({ pollIntervalMinutes: 5 }) }), /nrecognized/);
  assert.throws(() => loadConfig({ env: {}, file: withFile({ modules: { nope: {} } }) }), /nrecognized/);
  assert.throws(
    () => loadConfig({ env: {}, file: withFile({ modules: { 'notion-to-gcal': { reminders: { default: { allDay: 'nope' } } } } }) }),
    /unknown preset "nope"/
  );
});
test('file values are merged over defaults', () => {
  const c = loadConfig({ env: {}, file: withFile({ modules: { 'notion-to-gcal': { notion: { databaseId: 'db' } } } }) });
  assert.deepEqual([gcal(c).notion.databaseId, gcal(c).notion.titleProperty], ['db', 'Name']);
});
test('moduleConfig exposes shared keys with module keys', () => {
  const m = moduleConfig(load(), 'notion-to-gcal');
  assert.equal(m.timeZone, 'Asia/Manila');
  assert.equal(m.calendar.name, 'Notion Tasks');
  assert.equal(m.http.maxRetries, 3);
});
