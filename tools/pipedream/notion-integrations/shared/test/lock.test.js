import test from 'node:test';
import assert from 'node:assert/strict';
import { createLock } from '../lock.js';

const setup = () => {
  let t = 0;
  return { lock: createLock({ staleMs: 1000, now: () => t, log: { warn() {} } }), advance: (ms) => (t += ms) };
};

test('second acquire fails while fresh', () => {
  const { lock } = setup();
  assert.ok(lock.acquire());
  assert.equal(lock.acquire(), null);
});
test('release frees the lock', () => {
  const { lock } = setup();
  lock.release(lock.acquire());
  assert.ok(lock.acquire());
});
test('stale lock is superseded and old run loses it', () => {
  const { lock, advance } = setup();
  const old = lock.acquire();
  advance(1001);
  const next = lock.acquire();
  assert.ok(next && next !== old);
  assert.equal(lock.holds(old), false);
  lock.release(old);
  assert.equal(lock.holds(next), true);
});
