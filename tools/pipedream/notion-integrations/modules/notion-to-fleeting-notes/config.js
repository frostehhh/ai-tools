import { z } from 'zod';
import { interval, name } from '../../shared/schema.js';

export const defaults = {
  enabled: true,
  pollIntervalMinutes: 360,
  runOnStart: true,
  maxCreatesPerRun: 25,
  databaseId: '',
  notion: {
    titleProperty: 'Name',
    statusProperty: 'Status',
    statusPropertyType: 'status',
    tagsProperty: 'Tags',
    defaultStatus: 'Not started',
  },
  vault: {
    path: '~/Obsidian/Odyssey',
    folder: 'Fleeting Notes/Notes',
    matchTag: 'fleeting-note',
    fixedTags: ['fleeting-note', 'task'],
    tagScanExclude: ['.obsidian', '.git', '.trash', '--Attachments--', 'node_modules'],
    tasknotesData: '.obsidian/plugins/tasknotes/data.json',
  },
  newNote: { author: '', isDraft: true },
  statusMap: {
    toObsidian: {
      'Not started': '0-open/backlog',
      'In progress': '2-inProgress/in-progress',
      'On-hold': '1-onHold/on-hold',
      Done: '3-completed/done',
      'Archived/Dropped': '3-completed/done',
    },
    toNotion: {
      '0-open': 'Not started',
      '1-onHold': 'On-hold',
      '2-inProgress': 'In progress',
      '3-completed': 'Done',
    },
  },
  tagAliases: {},
};

export const schema = z.object({
  enabled: z.boolean(),
  pollIntervalMinutes: interval,
  runOnStart: z.boolean(),
  maxCreatesPerRun: z.number().int().min(0),
  databaseId: z.string(),
  notion: z.object({
    titleProperty: name,
    statusProperty: name,
    statusPropertyType: z.enum(['status', 'select']),
    tagsProperty: name,
    defaultStatus: name,
  }).strict(),
  vault: z.object({
    path: name,
    folder: name,
    matchTag: name,
    fixedTags: z.array(name),
    tagScanExclude: z.array(name),
    tasknotesData: name,
  }).strict(),
  newNote: z.object({ author: z.string(), isDraft: z.boolean() }).strict(),
  statusMap: z.object({ toObsidian: z.record(name, name), toNotion: z.record(name, name) }).strict(),
  tagAliases: z.record(name, name),
}).strict();
