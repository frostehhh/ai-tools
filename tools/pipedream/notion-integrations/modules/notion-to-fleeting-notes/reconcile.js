export const snapshot = (x) => ({ title: x.title, status: x.status ?? null, tags: [...x.tags].sort() });

export function planActions({ rows, files, state, diff }) {
  const pairing = [];
  const creates = [];
  const rowById = new Map(rows.map((r) => [r.pageId, r]));
  const fileByLink = new Map();
  for (const f of files) if (f.linkId && !fileByLink.has(f.linkId)) fileByLink.set(f.linkId, f);
  const fileByPath = new Map(files.map((f) => [f.relPath, f]));
  const paired = new Set();
  const used = new Set();

  for (const [pageId, pair] of Object.entries(state.pairs)) {
    const row = rowById.get(pageId);
    const file = fileByLink.get(pageId) ?? fileByPath.get(pair.relPath);
    if (!row || !file || (file.linkId && file.linkId !== pageId)) {
      pairing.push({ type: 'forget', pageId, relPath: pair.relPath });
      continue;
    }
    paired.add(pageId);
    used.add(file.relPath);
    const changes = diff?.(row, file, pair);
    if (changes && hasChanges(changes)) pairing.push({ type: 'sync', pageId, row, file, pair, changes });
  }

  for (const row of rows) {
    if (paired.has(row.pageId)) continue;
    const file = fileByLink.get(row.pageId);
    if (file && !used.has(file.relPath)) {
      pairing.push({ type: 'adopt', row, file });
      paired.add(row.pageId);
      used.add(file.relPath);
    } else {
      creates.push({ type: 'createFile', row });
    }
  }

  for (const file of files) {
    if (used.has(file.relPath)) continue;
    if (!file.linkId) creates.push({ type: 'createRow', file });
    else if (!rowById.has(file.linkId)) pairing.push({ type: 'orphan', file });
    else pairing.push({ type: 'duplicateLink', file, pageId: file.linkId });
  }

  return [...pairing, ...creates];
}

export function hasChanges({ toNotion = {}, toObsidian = {} }) {
  return (
    toNotion.title !== undefined ||
    toNotion.status !== undefined ||
    (toNotion.tagsAdd?.length ?? 0) > 0 ||
    (toNotion.tagsRemove?.length ?? 0) > 0 ||
    toObsidian.relPath !== undefined ||
    toObsidian.status !== undefined ||
    (toObsidian.tagsAdd?.length ?? 0) > 0 ||
    (toObsidian.tagsRemove?.length ?? 0) > 0
  );
}

const minus = (a, b) => a.filter((x) => !b.includes(x));
const uniq = (a) => [...new Set(a)];

export function diffPair(row, file, pair, map, fileNameOf) {
  const bn = pair.baseline.notion;
  const bo = pair.baseline.obsidian;
  const toNotion = { tagsAdd: [], tagsRemove: [] };
  const toObsidian = { tagsAdd: [], tagsRemove: [] };
  const conflicts = [];
  const unmapped = [];

  const nTitle = row.title !== bn.title;
  const oTitle = file.title !== bo.title;
  if (oTitle) {
    toNotion.title = file.title;
    if (nTitle) conflicts.push('title');
  } else if (nTitle && row.title) {
    const rel = fileNameOf(row.title);
    if (rel !== file.relPath) toObsidian.relPath = rel;
  }

  const nStatus = (row.status ?? null) !== bn.status;
  const oStatus = (file.status ?? null) !== bo.status;
  if (oStatus && file.status) {
    const s = map.statusToNotion(file.status);
    if (s === undefined) unmapped.push(`status:${file.status}`);
    else if (s !== row.status) toNotion.status = s;
    if (nStatus) conflicts.push('status');
  } else if (nStatus && row.status) {
    const s = map.statusToObsidian(row.status);
    if (s === undefined) unmapped.push(`status:${row.status}`);
    else if (s !== file.status) toObsidian.status = s;
  }

  const oAdded = minus(file.tags, bo.tags);
  const oRemoved = minus(bo.tags, file.tags);
  const nAdded = minus(row.tags, bn.tags);
  const nRemoved = minus(bn.tags, row.tags);
  const still = new Set(file.tags.map(map.tagToNotion).filter(Boolean));
  const oTouched = new Set([...oAdded, ...oRemoved].map(map.tagToNotion).filter(Boolean));

  toNotion.tagsAdd = uniq(oAdded.map(map.tagToNotion).filter((t) => t && !row.tags.includes(t)));
  toNotion.tagsRemove = uniq(oRemoved.map(map.tagToNotion).filter((t) => t && !still.has(t) && row.tags.includes(t)));

  const nAddKept = nAdded.filter((t) => !oTouched.has(t));
  const nRemKept = nRemoved.filter((t) => !oTouched.has(t));
  if (nAddKept.length + nRemKept.length < nAdded.length + nRemoved.length) conflicts.push('tags');
  toObsidian.tagsAdd = uniq(nAddKept.map(map.tagToObsidian).filter((t) => !file.tags.includes(t)));
  toObsidian.tagsRemove = uniq(
    nRemKept.map(map.tagToObsidian).filter((t) => file.tags.includes(t) && !toObsidian.tagsAdd.includes(t))
  );

  return { toNotion, toObsidian, conflicts, unmapped };
}
