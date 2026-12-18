import { parseDocument } from 'yaml';

const FM = /^---\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;
const STRINGIFY = { lineWidth: 0 };

export function split(text) {
  const m = FM.exec(text);
  if (!m) return { yaml: '', body: text, has: false };
  return { yaml: m[1] ?? '', body: text.slice(m[0].length), has: true };
}

const itemValue = (i) => String(i?.value ?? i);

function tagsOf(doc) {
  const t = doc.get('tags');
  if (t == null) return [];
  if (typeof t === 'string') return t.split(/[,\s]+/).filter(Boolean);
  return (t.items ?? []).map(itemValue).filter((v) => v && v !== 'null');
}

const scalar = (v) => (v == null ? null : String(v));

export function read(text) {
  const { yaml, has } = split(text);
  if (!has) return { tags: [], status: null, sourceUrl: null, source: null, author: null };
  const doc = parseDocument(yaml);
  return {
    tags: tagsOf(doc),
    status: scalar(doc.get('status')),
    sourceUrl: scalar(doc.get('source_url')),
    source: scalar(doc.get('Source')),
    author: scalar(doc.get('author')),
  };
}

export function update(text, { set = {}, tagsAdd = [], tagsRemove = [] } = {}) {
  const { yaml, body, has } = split(text);
  const doc = parseDocument(yaml);
  for (const [k, v] of Object.entries(set)) doc.set(k, v);
  if (tagsAdd.length || tagsRemove.length) {
    let seq = doc.get('tags', true);
    if (!seq?.items) {
      doc.set('tags', doc.createNode([]));
      seq = doc.get('tags', true);
    }
    const drop = new Set(tagsRemove);
    seq.items = seq.items.filter((i) => !drop.has(itemValue(i)));
    const have = new Set(seq.items.map(itemValue));
    for (const t of tagsAdd) if (!have.has(t)) { seq.items.push(doc.createNode(t)); have.add(t); }
  }
  return `---\n${doc.toString(STRINGIFY)}---\n${has ? body : text}`;
}

export function build(fields, body = '') {
  const doc = parseDocument('');
  doc.contents = doc.createNode(fields);
  return `---\n${doc.toString(STRINGIFY)}---\n${body}`;
}
