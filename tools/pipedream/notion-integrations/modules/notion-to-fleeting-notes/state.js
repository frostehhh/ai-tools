import { openDb } from '../../shared/sqlite.js';

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE IF NOT EXISTS pairs (
    page_id TEXT PRIMARY KEY,
    rel_path TEXT NOT NULL,
    baseline_notion TEXT NOT NULL,
    baseline_obsidian TEXT NOT NULL
  );
`;
const META_KEYS = ['lastRunStartedAt', 'lastRunFinishedAt'];
export const emptyState = () => ({ lastRunStartedAt: null, lastRunFinishedAt: null, pairs: {} });

export function createStore(file) {
  const db = openDb(file, SCHEMA);
  const getMeta = db.prepare('SELECT key, value FROM meta');
  const setMeta = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  const delMeta = db.prepare('DELETE FROM meta WHERE key = ?');
  const getPairs = db.prepare('SELECT page_id, rel_path, baseline_notion, baseline_obsidian FROM pairs');
  const setPair = db.prepare(`INSERT INTO pairs (page_id, rel_path, baseline_notion, baseline_obsidian) VALUES (?, ?, ?, ?)
    ON CONFLICT(page_id) DO UPDATE SET rel_path = excluded.rel_path, baseline_notion = excluded.baseline_notion, baseline_obsidian = excluded.baseline_obsidian`);
  const delPair = db.prepare('DELETE FROM pairs WHERE page_id = ?');

  const write = db.transaction((state) => {
    for (const k of META_KEYS) {
      if (state[k] == null) delMeta.run(k);
      else setMeta.run(k, String(state[k]));
    }
    const keep = new Set(Object.keys(state.pairs));
    for (const { page_id } of getPairs.all()) if (!keep.has(page_id)) delPair.run(page_id);
    for (const [id, p] of Object.entries(state.pairs)) {
      setPair.run(id, p.relPath, JSON.stringify(p.baseline.notion), JSON.stringify(p.baseline.obsidian));
    }
  });

  function load() {
    const state = emptyState();
    for (const { key, value } of getMeta.all()) if (META_KEYS.includes(key)) state[key] = value;
    for (const r of getPairs.all()) {
      state.pairs[r.page_id] = {
        relPath: r.rel_path,
        baseline: { notion: JSON.parse(r.baseline_notion), obsidian: JSON.parse(r.baseline_obsidian) },
      };
    }
    return state;
  }

  return { load, save: (state) => write.immediate(state), close: () => db.close() };
}
