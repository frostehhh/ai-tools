import test from 'node:test';
import assert from 'node:assert/strict';
import { createRunner } from '../runner.js';
import { createLock } from '../lock.js';

const quiet = { log() {}, error() {}, warn() {} };
const mk = (sync, extra = {}) =>
  createRunner({ name: 't', lock: createLock({ staleMs: 60_000, log: quiet }), proxy: { reset() {} }, sync, log: quiet, ...extra });

test('rejects overlapping runs with BUSY', async () => {
  let release;
  const r = mk(() => new Promise((res) => { release = () => res({}); }));
  const first = r.run('a');
  await assert.rejects(r.run('b'), { code: 'BUSY' });
  assert.equal(r.running(), true);
  release();
  await first;
  assert.equal(r.running(), false);
});

test('dryRun is passed through and skips onStart/onFinish', async () => {
  let seen;
  const calls = [];
  const r = mk(async (o) => { seen = o.dryRun; return {}; }, { onStart: () => calls.push('start'), onFinish: () => calls.push('finish') });
  await r.run('m', { dryRun: true });
  assert.equal(seen, true);
  assert.deepEqual(calls, []);
  await r.run('m');
  assert.deepEqual(calls, ['start', 'finish']);
});

test('guard aborts after stop', async () => {
  let guard;
  let release;
  const r = mk((o) => { guard = o.guard; return new Promise((res) => { release = res; }); });
  const p = r.run('a');
  const stopped = r.stop(50);
  assert.throws(() => guard(), { code: 'ABORTED' });
  release({});
  await p;
  await stopped;
});
