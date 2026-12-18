import test from 'node:test';
import assert from 'node:assert/strict';
import { createMapping, fileName, kebab } from '../mapping.js';
import { baseCfg } from './helpers.js';

const customStatuses = ['0-open/none', '0-open/backlog', '0-open/pending', '1-onHold/blocked', '1-onHold/on-hold', '2-inProgress/in-progress', '3-completed/done'];
const notionOptions = {
  statuses: new Set(['Not started', 'In progress', 'On-hold', 'Archived/Dropped', 'Done']),
  tags: ['Philosophy', 'Religion', 'Software Engineer', 'Psychology', 'Self-help', 'General', 'Cognitive Science', 'Relationships'],
};
const vaultTags = new Set(['fleeting-note', 'task', 'psychology', 'philosophy', 'philosophy/ethics', 'self-help', 'software-engineering', 'notion/religion', 'notion/general', 'cognitive-science/focus', 'relationships/friends']);
const map = createMapping(baseCfg({ tagAliases: { 'Software Engineer': 'software-engineering' } }), { customStatuses, vaultTags, notionOptions });

test('status Notion -> Obsidian', () => {
  assert.equal(map.statusToObsidian('Not started'), '0-open/backlog');
  assert.equal(map.statusToObsidian('On-hold'), '1-onHold/on-hold');
  assert.equal(map.statusToObsidian('Archived/Dropped'), '3-completed/done');
  assert.equal(map.statusToObsidian('Nope'), undefined);
});

test('status Obsidian -> Notion by full value then prefix', () => {
  assert.equal(map.statusToNotion('0-open/pending'), 'Not started');
  assert.equal(map.statusToNotion('0-open/none'), 'Not started');
  assert.equal(map.statusToNotion('1-onHold/blocked'), 'On-hold');
  assert.equal(map.statusToNotion('2-inProgress/in-progress'), 'In progress');
  assert.equal(map.statusToNotion('3-completed/done'), 'Done');
  assert.equal(map.statusToNotion('9-weird/x'), undefined);
  assert.equal(map.statusToNotion(null), undefined);
});

test('status value missing from TaskNotes is unmappable', () => {
  const m = createMapping(baseCfg(), { customStatuses: ['0-open/backlog'], vaultTags, notionOptions });
  assert.equal(m.statusToObsidian('Done'), undefined);
});

test('tag Notion -> Obsidian', () => {
  assert.equal(map.tagToObsidian('Psychology'), 'psychology');
  assert.equal(map.tagToObsidian('Self-help'), 'self-help');
  assert.equal(map.tagToObsidian('Religion'), 'notion/religion');
  assert.equal(map.tagToObsidian('Software Engineer'), 'software-engineering');
  assert.equal(map.tagToObsidian('Cognitive Science'), 'notion/cognitive-science');
  assert.equal(map.tagToObsidian('Note Taking'), 'notion/note-taking');
});

test('tag Obsidian -> Notion', () => {
  assert.equal(map.tagToNotion('fleeting-note'), null);
  assert.equal(map.tagToNotion('task'), null);
  assert.equal(map.tagToNotion('notion/general'), 'General');
  assert.equal(map.tagToNotion('software-engineering'), 'Software Engineer');
  assert.equal(map.tagToNotion('psychology'), 'Psychology');
  assert.equal(map.tagToNotion('philosophy/ethics'), 'Philosophy');
  assert.equal(map.tagToNotion('cognitive-science/focus'), 'Cognitive Science');
  assert.equal(map.tagToNotion('relationships/friends'), 'Relationships');
  assert.equal(map.tagToNotion('foo/bar'), 'foo/bar');
  assert.equal(map.tagToNotion('a,b'), 'a b');
});

test('fileName keeps ? and curly quotes, replaces / and :', () => {
  assert.equal(fileName('Why is resistance suffering?'), 'Why is resistance suffering?.md');
  assert.equal(fileName('people’s standards'), 'people’s standards.md');
  assert.equal(fileName('a/b: c'), 'a-b- c.md');
  assert.equal(fileName('  '), 'Untitled.md');
  assert.equal(fileName('.hidden'), 'hidden.md');
});

test('kebab', () => {
  assert.equal(kebab('Software Engineer'), 'software-engineer');
  assert.equal(kebab(' Note-taking '), 'note-taking');
});
