import fs from 'fs';
import { z } from 'zod';
import { isZone, name } from './shared/schema.js';
import { MODULES } from './modules/index.js';

const FILE = new URL('./integrations.config.json', import.meta.url);

export const DEFAULTS = {
  staleLockMinutes: 15,
  timeZone: 'Asia/Manila',
  pipedream: { userId: 'demo-user-1' },
  http: { timeoutSeconds: 30, maxRetries: 3 },
  modules: Object.fromEntries(MODULES.map((m) => [m.name, m.defaults])),
};

export const Schema = z.object({
  staleLockMinutes: z.number().min(1),
  timeZone: z.string().refine(isZone, 'not a valid IANA time zone'),
  pipedream: z.object({ userId: name }).strict(),
  http: z.object({ timeoutSeconds: z.number().min(1), maxRetries: z.number().int().min(0).max(5) }).strict(),
  modules: z.object(Object.fromEntries(MODULES.map((m) => [m.name, m.schema]))).strict(),
}).strict();

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const merge = (a, b) =>
  Object.fromEntries(
    [...new Set([...Object.keys(a), ...Object.keys(b)])].map((k) => [
      k,
      isObj(a[k]) && isObj(b[k]) ? merge(a[k], b[k]) : (b[k] ?? a[k]),
    ])
  );

const ENV = {
  'notion-to-gcal': {
    POLL_INTERVAL_MINUTES: (m, v) => { m.pollIntervalMinutes = Number(v); },
    NOTION_DATABASE_ID: (m, v) => { m.notion.databaseId = v; },
    NOTION_TITLE_PROPERTY: (m, v) => { m.notion.titleProperty = v; },
    NOTION_DATE_PROPERTY: (m, v) => { m.notion.dateProperty = v; },
  },
  'notion-to-fleeting-notes': {
    ODYSSEY_VAULT_PATH: (m, v) => { m.vault.path = v; },
  },
};

export function loadConfig({ env = process.env, file = FILE } = {}) {
  const fromFile = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const cfg = merge(structuredClone(DEFAULTS), fromFile);
  if (env.SYNC_TIME_ZONE) cfg.timeZone = env.SYNC_TIME_ZONE;
  if (env.PIPEDREAM_USER_ID) cfg.pipedream.userId = env.PIPEDREAM_USER_ID;
  for (const [mod, vars] of Object.entries(ENV)) {
    if (!isObj(cfg.modules?.[mod])) continue;
    for (const [key, apply] of Object.entries(vars)) if (env[key]) apply(cfg.modules[mod], env[key]);
  }
  const r = Schema.safeParse(cfg);
  if (!r.success) {
    const lines = r.error.issues.map((i) => `- ${i.path.join('.') || '(root)'}: ${i.message}`);
    throw new Error(`Invalid config:\n${lines.join('\n')}`);
  }
  return r.data;
}

export const moduleConfig = (cfg, mod) => ({ timeZone: cfg.timeZone, http: cfg.http, ...cfg.modules[mod] });
