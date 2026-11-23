import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { loadConfig } from '../config.js';

const none = new URL('./does-not-exist.json', import.meta.url);
const withFile = (json) => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-')), 'sync.config.json');
  fs.writeFileSync(file, JSON.stringify(json));
  return file;
};
const load = (env = {}) => loadConfig({ env, file: none });

test('defaults', () => {
  const c = load();
  assert.equal(c.pollIntervalMinutes, 30);
  assert.equal(c.staleLockMinutes, 15);
  assert.deepEqual(c.notion.statuses, ['Pending', 'In progress', 'On-hold']);
});
test('env overrides', () => {
  const c = load({ POLL_INTERVAL_MINUTES: '5', NOTION_DATABASE_ID: 'abc', PIPEDREAM_USER_ID: 'me' });
  assert.deepEqual([c.pollIntervalMinutes, c.notion.databaseId, c.pipedream.userId], [5, 'abc', 'me']);
});
test('rejects bad interval and time zone with paths', () => {
  assert.throws(() => load({ POLL_INTERVAL_MINUTES: '0.2' }), /pollIntervalMinutes/);
  assert.throws(() => load({ SYNC_TIME_ZONE: 'Nope/Zone' }), /timeZone/);
});
test('rejects unknown keys and unknown presets', () => {
  assert.throws(() => loadConfig({ env: {}, file: withFile({ pollIntervalMinute: 5 }) }), /nrecognized/);
  assert.throws(() => loadConfig({ env: {}, file: withFile({ reminders: { default: { allDay: 'nope' } } }) }), /unknown preset "nope"/);
});
test('file values are merged over defaults', () => {
  const c = loadConfig({ env: {}, file: withFile({ notion: { databaseId: 'db' } }) });
  assert.deepEqual([c.notion.databaseId, c.notion.titleProperty], ['db', 'Name']);
});
