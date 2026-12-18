import { planActions, snapshot } from './reconcile.js';
import { toRow } from './notes.js';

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

export function createSync({ cfg, notion, vault, state, save, log = console }) {
  return async function sync({ guard, dryRun = false }) {
    if (!cfg.databaseId) throw new Error('databaseId is not set');
    const rows = (await notion.queryDatabase(cfg.databaseId)).map((p) => toRow(p, cfg)).filter((r) => !r.archived);
    const files = vault.scan();
    const actions = planActions({ rows, files, state });

    if (dryRun) {
      const counts = {};
      for (const a of actions) counts[a.type] = (counts[a.type] ?? 0) + 1;
      return { dryRun: true, counts, actions: actions.map(describe), text: JSON.stringify(counts) };
    }

    const summary = emptySummary();
    for (const a of actions) {
      guard();
      try {
        switch (a.type) {
          case 'adopt':
            state.pairs[a.row.pageId] = { relPath: a.file.relPath, baseline: { notion: snapshot(a.row), obsidian: snapshot(a.file) } };
            summary.adopted++;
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
