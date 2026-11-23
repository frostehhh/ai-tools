import test from 'node:test';
import assert from 'node:assert/strict';
import { createProxy } from '../proxy.js';

const http = { timeoutSeconds: 1, maxRetries: 3 };
const opts = { sleep: async () => {} };
const fail = (s) => new Error(`HTTP error! status: ${s}, body: x`);
const fakePd = (responses) => ({
  calls: 0,
  getAccounts: async () => ({ data: [{ id: 'a1', app: { name_slug: 'google_calendar' } }] }),
  async makeProxyRequest() {
    this.calls++;
    const r = responses.shift();
    if (r instanceof Error) throw r;
    return r;
  },
});

test('GET retried on 503', async () => {
  const pd = fakePd([fail(503), { ok: 1 }]);
  assert.deepEqual(await createProxy(pd, 'u', http, opts).request('google_calendar', 'x'), { ok: 1 });
  assert.equal(pd.calls, 2);
});
test('create POST not retried on 503', async () => {
  const pd = fakePd([fail(503), { ok: 1 }]);
  await assert.rejects(createProxy(pd, 'u', http, opts).request('google_calendar', 'x', { method: 'POST' }), (e) => e.status === 503);
  assert.equal(pd.calls, 1);
});
test('POST retried on 429', async () => {
  const pd = fakePd([fail(429), { ok: 1 }]);
  await createProxy(pd, 'u', http, opts).request('google_calendar', 'x', { method: 'POST' });
  assert.equal(pd.calls, 2);
});
test('404 not retried and exposes status', async () => {
  const pd = fakePd([fail(404)]);
  await assert.rejects(createProxy(pd, 'u', http, opts).request('google_calendar', 'x'), (e) => e.status === 404);
});
test('gives up after maxRetries', async () => {
  const pd = fakePd([fail(500), fail(500), fail(500), fail(500)]);
  await assert.rejects(createProxy(pd, 'u', http, opts).request('google_calendar', 'x'));
  assert.equal(pd.calls, 4);
});
test('timeout retried for GET', async () => {
  const pd = fakePd([new Promise(() => {}), { ok: 1 }]);
  const r = await createProxy(pd, 'u', { timeoutSeconds: 0.01, maxRetries: 1 }, opts).request('google_calendar', 'x');
  assert.deepEqual(r, { ok: 1 });
});
