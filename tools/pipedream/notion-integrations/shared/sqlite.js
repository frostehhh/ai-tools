import fs from 'fs';
import path from 'path';
import Database from 'better-sqlite3';

export function openDb(file, schemaSql) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    const db = new Database(file);
    db.pragma('journal_mode = WAL');
    db.exec(schemaSql);
    return db;
  } catch (err) {
    if (err.code === 'SQLITE_NOTADB' || err.code === 'SQLITE_CORRUPT') {
      throw new Error(`${file} is not a valid SQLite database. Fix or delete it (entries are re-adopted on the next run).`);
    }
    throw err;
  }
}
