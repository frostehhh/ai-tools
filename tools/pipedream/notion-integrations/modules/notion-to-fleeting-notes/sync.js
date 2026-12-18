import { diffPair, planActions, snapshot } from './reconcile.js';
import { optionsOf, toProperties, toRow } from './notes.js';
import { createMapping, fileName } from './mapping.js';
import * as fm from './frontmatter.js';
import { wallInZone } from '../../shared/dates.js';

export const emptySummary = () => ({
  adopted: 0, pulled: 0, pushed: 0, renamed: 0, createdFiles: 0, createdRows: 0,
  conflicts: 0, forgotten: 0, orphans: 0, duplicates: 0, skipped: 0, errors: [],
});

export const formatSummary = (s) =>
  Object.entries(s).map(([k, v]) => `${k}=${Array.isArray(v) ? v.length : v}`).join(' ');

export const describe = (a) => ({
  type: a.type,
  pageId: a.row?.pageId ?? a.pageId ?? a.file?.linkId ?? null,
  title: a.row?.title ?? a.file?.title ?? null,
  file: a.file?.relPath ?? a.relPath ?? null,
  ...(a.changes && { changes: a.changes }),
});

const pushesNotion = (t) => t.title !== undefined || t.status !== undefined || t.tagsAdd.length > 0 || t.tagsRemove.length > 0;
const pullsFile = (t) => t.status !== undefined || t.tagsAdd.length > 0 || t.tagsRemove.length > 0;

export function createSync({ cfg, notion, vault, state, save, log = console }) {
  return async function sync({ guard, dryRun = false }) {
    if (!cfg.databaseId) throw new Error('databaseId is not set');
    const db = await notion.getDatabase(cfg.databaseId);
    const rows = (await notion.queryDatabase(cfg.databaseId)).map((p) => toRow(p, cfg)).filter((r) => !r.archived);
    const files = vault.scan();
    const map = createMapping(cfg, {
      customStatuses: vault.customStatuses(),
      vaultTags: vault.tagIndex(),
      notionOptions: optionsOf(db, cfg),
    });
    const diff = (row, file, pair) => diffPair(row, file, pair, map, fileName);
    const actions = planActions({ rows, files, state, diff });

    if (dryRun) {
      const counts = {};
      for (const a of actions) counts[a.type] = (counts[a.type] ?? 0) + 1;
      return { dryRun: true, counts, actions: actions.map(describe), text: JSON.stringify(counts) };
    }

    const summary = emptySummary();
    const author = cfg.newNote.author || mostCommon(files.map((f) => f.author).filter(Boolean)) || '';
    let creates = 0;
    const rebaseline = (pageId, relPath, row) => {
      state.pairs[pageId] = { relPath, baseline: { notion: snapshot(row), obsidian: snapshot(vault.scanOne(relPath)) } };
    };

    async function syncPair(a) {
      const { toNotion, toObsidian, conflicts, unmapped } = a.changes;
      let row = a.row;
      let rel = a.file.relPath;
      if (toObsidian.relPath) {
        vault.rename(rel, toObsidian.relPath);
        rel = toObsidian.relPath;
        summary.renamed++;
      }
      if (pushesNotion(toNotion)) {
        const tags = toNotion.tagsAdd.length || toNotion.tagsRemove.length
          ? [...new Set([...row.tags.filter((t) => !toNotion.tagsRemove.includes(t)), ...toNotion.tagsAdd])]
          : undefined;
        const page = await notion.updatePage(a.pageId, toProperties({ title: toNotion.title, status: toNotion.status, tags }, cfg));
        row = toRow(page, cfg);
        summary.pushed++;
      }
      if (pullsFile(toObsidian)) {
        const set = toObsidian.status !== undefined ? { status: toObsidian.status } : {};
        vault.write(rel, fm.update(vault.read(rel), { set, tagsAdd: toObsidian.tagsAdd, tagsRemove: toObsidian.tagsRemove }));
        summary.pulled++;
      }
      for (const p of conflicts) log.warn(`[conflict] ${a.pageId} (${rel}) ${p}: both sides changed, Obsidian wins`);
      for (const u of unmapped ?? []) log.warn(`[unmapped] ${a.pageId} (${rel}) ${u}`);
      summary.conflicts += conflicts.length;
      rebaseline(a.pageId, rel, row);
    }

    async function createFile(a) {
      if (!a.row.title) { summary.skipped++; return; }
      const rel = fileName(a.row.title);
      if (vault.exists(rel)) throw new Error(`${rel} exists but is not linked to ${a.row.pageId}`);
      let body = '';
      try { body = (await notion.getMarkdown(a.row.pageId)).trim(); }
      catch (err) { log.warn(`[body] ${a.row.pageId}: ${err.message}`); }
      const status = a.row.status ? map.statusToObsidian(a.row.status) : undefined;
      const tags = [...new Set([...cfg.vault.fixedTags, ...a.row.tags.map(map.tagToObsidian)])];
      vault.create(rel, fm.build({
        tags,
        dateCreated: wallInZone(Date.parse(a.row.createdTime), cfg.timeZone),
        ...(author && { author }),
        isDraft: cfg.newNote.isDraft,
        ...(status && { status }),
        source_url: a.row.url,
        Source: 'Notion',
      }, body ? `\n${body}\n` : ''));
      rebaseline(a.row.pageId, rel, a.row);
      summary.createdFiles++;
    }

    async function createRow(a) {
      const tags = [...new Set(a.file.tags.map(map.tagToNotion).filter(Boolean))];
      const status = (a.file.status && map.statusToNotion(a.file.status)) || cfg.notion.defaultStatus;
      const page = await notion.createPage(cfg.databaseId, toProperties({ title: a.file.title, status, tags }, cfg));
      const row = toRow(page, cfg);
      try {
        vault.write(a.file.relPath, fm.update(vault.read(a.file.relPath), { set: { source_url: page.url, Source: 'Notion' } }));
      } catch (err) {
        state.pairs[row.pageId] = { relPath: a.file.relPath, baseline: { notion: snapshot(row), obsidian: snapshot(a.file) } };
        throw new Error(`created ${page.url} but could not write link into ${a.file.relPath}: ${err.message}`);
      }
      rebaseline(row.pageId, a.file.relPath, row);
      log.warn(`[created-time] ${a.file.relPath}: Notion "Created time" is now, not the note's dateCreated`);
      summary.createdRows++;
    }

    for (const a of actions) {
      guard();
      if ((a.type === 'createFile' || a.type === 'createRow') && creates >= cfg.maxCreatesPerRun) {
        summary.skipped++;
        continue;
      }
      try {
        switch (a.type) {
          case 'adopt':
            state.pairs[a.row.pageId] = { relPath: a.file.relPath, baseline: { notion: snapshot(a.row), obsidian: snapshot(a.file) } };
            summary.adopted++;
            break;
          case 'sync':
            await syncPair(a);
            break;
          case 'createFile':
            creates++;
            await createFile(a);
            break;
          case 'createRow':
            creates++;
            await createRow(a);
            break;
          case 'forget':
            delete state.pairs[a.pageId];
            summary.forgotten++;
            break;
          case 'orphan':
            summary.orphans++;
            break;
          case 'duplicateLink':
            summary.duplicates++;
            log.warn(`[duplicate-link] ${a.file.relPath} links ${a.pageId}, already paired with another file`);
            break;
          default:
            summary.skipped++;
        }
        save(state);
      } catch (err) {
        summary.errors.push({ action: a.type, ...describe(a), error: err.message });
      }
    }
    return { ...summary, text: formatSummary(summary) };
  };
}

function mostCommon(values) {
  const counts = new Map();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0];
}
