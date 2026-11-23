import fs from 'fs';
import { z } from 'zod';
import { presetErrors } from './reminders.js';

const FILE = new URL('./sync.config.json', import.meta.url);

export const DEFAULTS = {
  pollIntervalMinutes: 30,
  runOnStart: true,
  staleLockMinutes: 15,
  timeZone: 'Asia/Manila',
  pipedream: { userId: 'demo-user-1' },
  http: { timeoutSeconds: 30, maxRetries: 3 },
  notion: {
    databaseId: '',
    titleProperty: 'Name',
    dateProperty: 'Due',
    statusProperty: 'Status',
    statusPropertyType: 'status',
    tagsProperty: 'Tags',
    durationProperty: 'Duration Minutes',
    statuses: ['Pending', 'In progress', 'On-hold'],
    droppedStatus: 'Archived/Dropped',
    lookbackDays: 0,
  },
  calendar: { name: 'Notion Tasks', defaultDurationMinutes: 60 },
  reminders: { default: { allDay: 'standard', timed: 'standard' }, byTag: {}, presets: {} },
  twoWay: { enabled: true, onEventDeleted: 'markDropped' },
};

const isZone = (tz) => {
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch { return false; }
};
const method = z.enum(['popup', 'email']);
const relative = z.object({ method, minutesBefore: z.number().int().min(0).max(40320) }).strict();
const dayAt = z.object({ method, daysBefore: z.number().int().min(1).max(28), at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/) }).strict();
const allDayList = z.array(z.union([relative, dayAt])).max(5);
const timedList = z.array(relative).max(5);
const allDayRef = z.union([z.string().min(1), allDayList]);
const timedRef = z.union([z.string().min(1), timedList]);
const name = z.string().min(1);

export const Schema = z.object({
  pollIntervalMinutes: z.number().refine((n) => n === 0 || n >= 1, 'must be 0 (off) or at least 1'),
  runOnStart: z.boolean(),
  staleLockMinutes: z.number().min(1),
  timeZone: z.string().refine(isZone, 'not a valid IANA time zone'),
  pipedream: z.object({ userId: name }).strict(),
  http: z.object({ timeoutSeconds: z.number().min(1), maxRetries: z.number().int().min(0).max(5) }).strict(),
  notion: z.object({
    databaseId: z.string(),
    titleProperty: name,
    dateProperty: name,
    statusProperty: name,
    statusPropertyType: z.enum(['status', 'select']),
    tagsProperty: name,
    durationProperty: name,
    statuses: z.array(name).min(1),
    droppedStatus: name,
    lookbackDays: z.number().int().min(0).max(365),
  }).strict(),
  calendar: z.object({ name, defaultDurationMinutes: z.number().int().min(1) }).strict(),
  reminders: z.object({
    default: z.object({ allDay: allDayRef, timed: timedRef }).strict(),
    byTag: z.record(z.string(), z.object({ allDay: allDayRef.optional(), timed: timedRef.optional() }).strict()),
    presets: z.record(z.string(), z.union([allDayList, z.object({ allDay: allDayList.optional(), timed: timedList.optional() }).strict()])),
  }).strict(),
  twoWay: z.object({ enabled: z.boolean(), onEventDeleted: z.enum(['markDropped', 'ignore']) }).strict(),
}).strict().superRefine((cfg, ctx) => {
  for (const message of presetErrors(cfg.reminders)) ctx.addIssue({ code: 'custom', path: ['reminders'], message });
});

const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);
const merge = (a, b) =>
  Object.fromEntries(
    [...new Set([...Object.keys(a), ...Object.keys(b)])].map((k) => [
      k,
      isObj(a[k]) && isObj(b[k]) ? merge(a[k], b[k]) : (b[k] ?? a[k]),
    ])
  );

export function loadConfig({ env = process.env, file = FILE } = {}) {
  const fromFile = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const cfg = merge(DEFAULTS, fromFile);
  if (env.POLL_INTERVAL_MINUTES) cfg.pollIntervalMinutes = Number(env.POLL_INTERVAL_MINUTES);
  if (env.SYNC_TIME_ZONE) cfg.timeZone = env.SYNC_TIME_ZONE;
  if (env.PIPEDREAM_USER_ID) cfg.pipedream.userId = env.PIPEDREAM_USER_ID;
  if (env.NOTION_DATABASE_ID) cfg.notion.databaseId = env.NOTION_DATABASE_ID;
  if (env.NOTION_TITLE_PROPERTY) cfg.notion.titleProperty = env.NOTION_TITLE_PROPERTY;
  if (env.NOTION_DATE_PROPERTY) cfg.notion.dateProperty = env.NOTION_DATE_PROPERTY;
  const r = Schema.safeParse(cfg);
  if (!r.success) {
    const lines = r.error.issues.map((i) => `- ${i.path.join('.') || '(root)'}: ${i.message}`);
    throw new Error(`Invalid config:\n${lines.join('\n')}`);
  }
  return r.data;
}
