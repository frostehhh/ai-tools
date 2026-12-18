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
