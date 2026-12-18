import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { createVault } from '../vault.js';
import { note, tempVault, TASKNOTES } from './helpers.js';

const ID1 = '2ae50704f72a80d0a2fde885400a0ae4';
const ID2 = '3de50704f72a81a7ab7ec001781080da';

test('scan filters by matchTag and normalizes both link forms', () => {
  const { cfg } = tempVault({
    'Linked a.md': note({ link: `https://app.notion.com/${ID1}` }),
    'Linked b?.md': note({ link: `https://app.notion.com/p/${ID2}`, status: '0-open/backlog' }),
    'Unlinked.md': note(),
    'Other.md': note({ tags: ['task'] }),
  });
  const files = createVault(cfg).scan().sort((a, b) => a.relPath.localeCompare(b.relPath));
  assert.deepEqual(files.map((f) => [f.relPath, f.title, f.linkId, f.status]), [
    ['Linked a.md', 'Linked a', ID1, null],
    ['Linked b?.md', 'Linked b?', ID2, '0-open/backlog'],
    ['Unlinked.md', 'Unlinked', null, null],
  ]);
});

test('source_url without Source: Notion is not linked', () => {
  const { cfg } = tempVault({ 'x.md': `---\ntags:\n  - fleeting-note\nsource_url: https://app.notion.com/${ID1}\n---\n` });
  assert.equal(createVault(cfg).scan()[0].linkId, null);
});

test('create refuses existing, write is atomic, rename allows case-only', () => {
  const { cfg, dir } = tempVault({ 'A.md': note() });
  const v = createVault(cfg);
  assert.throws(() => v.create('A.md', 'x'), /already exists/);
  v.create('B.md', 'hello');
  assert.equal(v.read('B.md'), 'hello');
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')), []);
  assert.throws(() => v.rename('A.md', 'B.md'), /already exists/);
  v.rename('A.md', 'a.md');
  assert.ok(fs.readdirSync(dir).includes('a.md'));
});

test('tagIndex collects tags across the vault and skips excluded dirs', () => {
  const { cfg } = tempVault(
    { 'n.md': note({ tags: ['fleeting-note', 'psychology'] }) },
    { 'Notes/x.md': note({ tags: ['notion/religion', 'philosophy/ethics'] }), '.obsidian/y.md': note({ tags: ['hidden'] }) }
  );
  const tags = createVault(cfg).tagIndex();
  for (const t of ['fleeting-note', 'psychology', 'notion/religion', 'philosophy/ethics']) assert.ok(tags.has(t), t);
  assert.ok(!tags.has('hidden'));
});

test('customStatuses reads TaskNotes values', () => {
  const { cfg } = tempVault({}, { '.obsidian/plugins/tasknotes/data.json': TASKNOTES });
  assert.equal(createVault(cfg).customStatuses().length, 7);
});

test('expands ~ in vault path', () => {
  const { cfg } = tempVault();
  const v = createVault({ ...cfg, vault: { ...cfg.vault, path: '~/Obsidian/Odyssey' } });
  assert.ok(!v.root.startsWith('~'));
  assert.ok(path.isAbsolute(v.root));
});
