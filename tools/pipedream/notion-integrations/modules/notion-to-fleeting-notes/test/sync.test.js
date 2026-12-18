import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { createVault } from '../vault.js';
import { createSync } from '../sync.js';
import { emptyState } from '../state.js';
import { fakeNotion } from './fake-notion.js';
import { note, tempVault, TASKNOTES } from './helpers.js';

const A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const quiet = { warn() {}, log() {}, error() {} };
const guard = () => {};

function setup(files = {}, cfgOver = {}) {
  const v = tempVault(files, { '.obsidian/plugins/tasknotes/data.json': TASKNOTES });
  const cfg = { ...v.cfg, ...cfgOver };
  const notion = fakeNotion(cfgOver.notionOpts);
  const state = emptyState();
  const warnings = [];
  const log = { ...quiet, warn: (m) => warnings.push(m) };
  const sync = createSync({ cfg, notion, vault: createVault(cfg), state, save: () => {}, log });
  return { ...v, cfg, notion, state, sync, warnings, read: (f) => fs.readFileSync(path.join(v.dir, f), 'utf8') };
}

test('adopt is silent, then second run is a no-op', async () => {
  const s = setup({ 'Q.md': note({ tags: ['fleeting-note', 'philosophy/ethics', 'task'], link: `https://app.notion.com/${A}` }) });
  s.notion.add(A, { title: 'Q', status: 'Not started', tags: ['Philosophy'] });
  const before = s.read('Q.md');
  const r1 = await s.sync({ guard });
  assert.equal(r1.adopted, 1);
  assert.equal(s.read('Q.md'), before);
  assert.equal(s.notion.calls.update.length, 0);
  const r2 = await s.sync({ guard });
  assert.equal(r2.pushed + r2.pulled + r2.renamed + r2.adopted, 0);
});

test('vault status change pushes to Notion; Notion tag change pulls; no echo', async () => {
  const s = setup({ 'Q.md': note({ tags: ['fleeting-note', 'psychology', 'task'], status: '0-open/backlog', link: `https://app.notion.com/p/${A}`, body: '\nBody stays.\n' }) });
  s.notion.add(A, { title: 'Q', status: 'Not started', tags: ['Psychology'] });
  await s.sync({ guard });

  fs.writeFileSync(path.join(s.dir, 'Q.md'), s.read('Q.md').replace('0-open/backlog', '2-inProgress/in-progress'));
  const r = await s.sync({ guard });
  assert.equal(r.pushed, 1);
  assert.deepEqual(s.notion.calls.update.at(-1).props, { Status: { status: { name: 'In progress' } } });

  s.notion.pages.get(A).properties.Tags.multi_select.push({ name: 'Philosophy' });
  const r2 = await s.sync({ guard });
  assert.equal(r2.pulled, 1);
  assert.match(s.read('Q.md'), /tags:\n {2}- fleeting-note\n {2}- psychology\n {2}- task\n {2}- notion\/philosophy\n/);
  assert.ok(s.read('Q.md').endsWith('---\n\nBody stays.\n'));

  const r3 = await s.sync({ guard });
  assert.equal(r3.pushed + r3.pulled + r3.renamed, 0);
});

test('conflict: Obsidian wins and is logged', async () => {
  const s = setup({ 'Q.md': note({ status: '0-open/backlog', link: `https://app.notion.com/${A}` }) });
  s.notion.add(A, { title: 'Q', status: 'Not started', tags: [] });
  await s.sync({ guard });
  s.notion.pages.get(A).properties.Status = { status: { name: 'Done' } };
  fs.writeFileSync(path.join(s.dir, 'Q.md'), s.read('Q.md').replace('0-open/backlog', '1-onHold/on-hold'));
  const r = await s.sync({ guard });
  assert.equal(r.conflicts, 1);
  assert.equal(s.notion.pages.get(A).properties.Status.status.name, 'On-hold');
  assert.match(s.read('Q.md'), /status: 1-onHold\/on-hold/);
  assert.ok(s.warnings.some((w) => w.startsWith('[conflict]')));
});

test('Notion rename renames file; vault rename updates Notion title', async () => {
  const s = setup({ 'Q.md': note({ link: `https://app.notion.com/${A}` }) });
  s.notion.add(A, { title: 'Q', status: 'Not started', tags: [] });
  await s.sync({ guard });
  s.notion.pages.get(A).properties.Name = { title: [{ plain_text: 'Q2?' }] };
  const r = await s.sync({ guard });
  assert.equal(r.renamed, 1);
  assert.ok(fs.existsSync(path.join(s.dir, 'Q2?.md')));
  fs.renameSync(path.join(s.dir, 'Q2?.md'), path.join(s.dir, 'Q3.md'));
  const r2 = await s.sync({ guard });
  assert.equal(r2.pushed, 1);
  assert.equal(s.notion.pages.get(A).properties.Name.title[0].plain_text, 'Q3');
  const r3 = await s.sync({ guard });
  assert.equal(r3.pushed + r3.pulled + r3.renamed, 0);
});

test('dry run writes nothing', async () => {
  const s = setup({ 'Q.md': note({ link: `https://app.notion.com/${A}` }), 'U.md': note() });
  s.notion.add(A, { title: 'Q', status: 'Not started', tags: [] });
  const r = await s.sync({ guard, dryRun: true });
  assert.deepEqual(r.counts, { adopt: 1, createRow: 1 });
  assert.deepEqual(s.state.pairs, {});
  assert.equal(s.notion.calls.create.length, 0);
});

test('createFile: frontmatter order, local dateCreated, author fallback, body once', async () => {
  const s = setup({ 'Existing.md': note({ link: `https://app.notion.com/${'b'.repeat(32)}` }) }, { notionOpts: { markdown: { [A]: '  Some *body*  ' } } });
  s.notion.add('b'.repeat(32), { title: 'Existing', status: 'Not started', tags: [] });
  s.notion.add(A, { title: 'New one?', status: 'In progress', tags: ['Psychology', 'Brand New'], created: '2026-11-18T14:33:59.000Z' });
  const r = await s.sync({ guard });
  assert.equal(r.createdFiles, 1);
  assert.equal(s.read('New one?.md'), [
    '---',
    'tags:',
    '  - fleeting-note',
    '  - task',
    '  - notion/psychology',
    '  - notion/brand-new',
    'dateCreated: 2026-11-18T22:33:59',
    'author: Me',
    'isDraft: true',
    'status: 2-inProgress/in-progress',
    `source_url: https://app.notion.com/p/${A}`,
    'Source: Notion',
    '---',
    '',
    'Some *body*',
    '',
  ].join('\n'));
  const r2 = await s.sync({ guard });
  assert.equal(r2.createdFiles + r2.pushed + r2.pulled, 0);
  assert.equal(s.notion.calls.markdown.length, 1);
});

test('createFile: empty or failing markdown -> empty body; existing unlinked name -> error', async () => {
  const s = setup({ 'Taken.md': note() }, { notionOpts: { markdown: { [A]: new Error('boom') } } });
  s.notion.add(A, { title: 'Fine', status: null, tags: [] });
  s.notion.add('c'.repeat(32), { title: 'Taken', status: null, tags: [] });
  const r = await s.sync({ guard });
  assert.ok(s.read('Fine.md').endsWith('Source: Notion\n---\n'));
  assert.ok(!/status:/.test(s.read('Fine.md')));
  assert.ok(r.errors.some((e) => e.action === 'createFile' && /Taken\.md exists/.test(e.error)));
  assert.ok(s.warnings.some((w) => w.startsWith('[body]')));
});

test('createRow: mapped tags without fixed tags, default status, link written back, body untouched', async () => {
  const s = setup({ 'Idea.md': note({ tags: ['fleeting-note', 'psychology', 'task'], body: '\nkeep me\n' }), 'Two.md': note({ status: '1-onHold/blocked' }) });
  const r = await s.sync({ guard });
  assert.equal(r.createdRows, 2);
  const byTitle = Object.fromEntries(s.notion.calls.create.map((c) => [c.props.Name.title[0].text.content, c.props]));
  assert.deepEqual(byTitle.Idea.Tags.multi_select, [{ name: 'Psychology' }]);
  assert.deepEqual(byTitle.Idea.Status, { status: { name: 'Not started' } });
  assert.deepEqual(byTitle.Two.Status, { status: { name: 'On-hold' } });
  const idea = s.read('Idea.md');
  assert.match(idea, /source_url: https:\/\/app\.notion\.com\/p\/[0-9a-f]{32}\nSource: Notion\n---\n\nkeep me\n$/);
  assert.ok(s.warnings.some((w) => w.startsWith('[created-time]')));
  const r2 = await s.sync({ guard });
  assert.equal(r2.createdRows + r2.pushed + r2.pulled, 0);
});

test('maxCreatesPerRun caps creates; rest follow next run', async () => {
  const files = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`N${i}.md`, note()]));
  const s = setup(files, { maxCreatesPerRun: 3 });
  const r = await s.sync({ guard });
  assert.equal(r.createdRows, 3);
  assert.equal(r.skipped, 2);
  const r2 = await s.sync({ guard });
  assert.equal(r2.createdRows, 2);
});
