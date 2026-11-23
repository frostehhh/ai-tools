import 'dotenv/config';
import { createBackendClient } from '@pipedream/sdk';
import { loadConfig } from '../config.js';
import { createProxy } from '../proxy.js';

const cfg = loadConfig();
const pd = createBackendClient({
  credentials: { clientId: process.env.PIPEDREAM_CLIENT_ID, clientSecret: process.env.PIPEDREAM_CLIENT_SECRET },
  projectId: process.env.PIPEDREAM_PROJECT_ID,
  environment: process.env.PIPEDREAM_ENVIRONMENT || 'development',
});
const proxy = createProxy(pd, cfg.pipedream.userId, { ...cfg.http, maxRetries: 0 });
const G = 'https://www.googleapis.com/calendar/v3';
const step = async (label, fn) => {
  try { console.log('ok  ', label, await fn()); } catch (err) { console.log('FAIL', label, err.status ?? '', err.message.slice(0, 200)); }
};

let cal, ev;
await step('create calendar', async () => (cal = await proxy.request('google_calendar', `${G}/calendars`, { method: 'POST', body: { summary: 'notion-sync-spike' } })).id);
const events = `${G}/calendars/${encodeURIComponent(cal?.id)}/events`;
await step('create event', async () => (ev = await proxy.request('google_calendar', events, { method: 'POST', body: { summary: 'spike', start: { date: '2099-01-01' }, end: { date: '2099-01-02' } } })).id);
await step('patch event', async () => (await proxy.request('google_calendar', `${events}/${ev?.id}`, { method: 'PATCH', body: { summary: 'spike2' } })).summary);
await step('syncToken delta', async () => {
  const full = await proxy.request('google_calendar', `${events}?maxResults=50`);
  const delta = await proxy.request('google_calendar', `${events}?syncToken=${encodeURIComponent(full.nextSyncToken)}`);
  return `token ok, ${delta.items?.length ?? 0} changed`;
});
await step('delete event', async () => JSON.stringify(await proxy.request('google_calendar', `${events}/${ev?.id}`, { method: 'DELETE' })));
await step('expect FAIL 404', async () => proxy.request('google_calendar', `${events}/does-not-exist`));
await step('delete calendar', async () => JSON.stringify(await proxy.request('google_calendar', `${G}/calendars/${encodeURIComponent(cal?.id)}`, { method: 'DELETE' })));

const pageId = process.argv[2];
if (pageId) {
  const N = `https://api.notion.com/v1/pages/${pageId}`;
  const prop = cfg.notion.titleProperty;
  const title = (text) => ({ properties: { [prop]: { title: [{ text: { content: text } }] } } });
  let original = '';
  await step('notion get', async () => (original = (await proxy.request('notion', N)).properties[prop].title.map((t) => t.plain_text).join('')));
  await step('notion patch', async () => (await proxy.request('notion', N, { method: 'PATCH', body: title('spike') })).id);
  await step('notion restore', async () => (await proxy.request('notion', N, { method: 'PATCH', body: title(original) })).id);
}
