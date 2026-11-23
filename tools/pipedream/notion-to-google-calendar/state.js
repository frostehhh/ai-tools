import fs from 'fs';
import path from 'path';

const FILE = path.resolve('sync-state.json');
export const emptyState = () => ({ lastRunStartedAt: null, lastRunFinishedAt: null, calendarId: null, syncToken: null, pages: {} });

export function loadState(file = FILE) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (err) {
    if (err.code === 'ENOENT') return emptyState();
    throw err;
  }
  try { return { ...emptyState(), ...JSON.parse(raw) }; } catch {
    throw new Error(`${file} is not valid JSON. Fix or delete it (entries are re-adopted on the next run).`);
  }
}

export function saveState(state, file = FILE) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, file);
}
