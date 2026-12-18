import { z } from 'zod';
import { interval, name } from '../../shared/schema.js';
import { presetErrors } from './reminders.js';

export const defaults = {
  enabled: true,
  pollIntervalMinutes: 30,
  runOnStart: true,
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

const method = z.enum(['popup', 'email']);
const relative = z.object({ method, minutesBefore: z.number().int().min(0).max(40320) }).strict();
const dayAt = z.object({ method, daysBefore: z.number().int().min(1).max(28), at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/) }).strict();
const allDayList = z.array(z.union([relative, dayAt])).max(5);
const timedList = z.array(relative).max(5);
const allDayRef = z.union([z.string().min(1), allDayList]);
const timedRef = z.union([z.string().min(1), timedList]);

export const schema = z.object({
  enabled: z.boolean(),
  pollIntervalMinutes: interval,
  runOnStart: z.boolean(),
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
