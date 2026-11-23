import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';

const FILE = path.resolve('sync-state.db');
const META_KEYS = ['lastRunStartedAt', 'lastRunFinishedAt', 'calendarId', 'syncToken'];
export const emptyState = () => ({ lastRunStartedAt: null, lastRunFinishedAt: null, calendarId: null, syncToken: null, pages: {} });

export function createStore(file = FILE, legacyFile = path.join(path.dirname(file), 'sync-state.json')) {
  let db;
  try {
    db = new Database(file);
    db.pragma('journal_mode = WAL');
    db.exec(`
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS pages (page_id TEXT PRIMARY KEY, event_id TEXT NOT NULL, baseline TEXT NOT NULL);
    `);
  } catch (err) {
    if (err.code === 'SQLITE_NOTADB' || err.code === 'SQLITE_CORRUPT') {
      throw new Error(`${file} is not a valid SQLite database. Fix or delete it (entries are re-adopted on the next run).`);
    }
    throw err;
  }

  const getMeta = db.prepare('SELECT key, value FROM meta');
  const setMeta = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  const delMeta = db.prepare('DELETE FROM meta WHERE key = ?');
  const getPages = db.prepare('SELECT page_id, event_id, baseline FROM pages');
  const setPage = db.prepare('INSERT INTO pages (page_id, event_id, baseline) VALUES (?, ?, ?) ON CONFLICT(page_id) DO UPDATE SET event_id = excluded.event_id, baseline = excluded.baseline');
  const delPage = db.prepare('DELETE FROM pages WHERE page_id = ?');
  const countPages = db.prepare('SELECT COUNT(*) AS n FROM pages');
  const countMeta = db.prepare('SELECT COUNT(*) AS n FROM meta');

  const write = db.transaction((state) => {
    for (const k of META_KEYS) {
      if (state[k] == null) delMeta.run(k);
      else setMeta.run(k, String(state[k]));
    }
    const keep = new Set(Object.keys(state.pages));
    for (const { page_id } of getPages.all()) if (!keep.has(page_id)) delPage.run(page_id);
    for (const [pageId, p] of Object.entries(state.pages)) setPage.run(pageId, p.eventId, JSON.stringify(p.baseline));
  });

  function save(state) {
    write.immediate(state);
  }

  function load() {
    if (countPages.get().n === 0 && countMeta.get().n === 0 && fs.existsSync(legacyFile)) {
      let legacy;
      try { legacy = JSON.parse(fs.readFileSync(legacyFile, 'utf8')); } catch {
        throw new Error(`${legacyFile} is not valid JSON. Fix or delete it (entries are re-adopted on the next run).`);
      }
      save({ ...emptyState(), ...legacy, pages: legacy.pages ?? {} });
      fs.renameSync(legacyFile, `${legacyFile}.migrated`);
    }
    const state = emptyState();
    for (const { key, value } of getMeta.all()) if (META_KEYS.includes(key)) state[key] = value;
    for (const r of getPages.all()) state.pages[r.page_id] = { eventId: r.event_id, baseline: JSON.parse(r.baseline) };
    return state;
  }

  return { load, save, close: () => db.close() };
}
