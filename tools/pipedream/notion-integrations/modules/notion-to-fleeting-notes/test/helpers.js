import fs from 'fs';
import os from 'os';
import path from 'path';
import { defaults } from '../config.js';

export const baseCfg = (over = {}) => ({ timeZone: 'Asia/Manila', ...structuredClone(defaults), databaseId: 'db', ...over });

export function tempVault(files = {}, extra = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vault-'));
  const dir = path.join(root, 'Fleeting Notes', 'Notes');
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  for (const [rel, text] of Object.entries(extra)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return { root, dir, cfg: baseCfg({ vault: { ...defaults.vault, path: root } }) };
}

export const note = ({ tags = ['fleeting-note', 'task'], status, link, body = '' } = {}) =>
  `---\ntags:\n${tags.map((t) => `  - ${t}`).join('\n')}\ndateCreated: 2026-01-01T10:00:00\nauthor: Me\n${status ? `status: ${status}\n` : ''}${link ? `source_url: ${link}\nSource: Notion\n` : ''}---\n${body}`;

export const TASKNOTES = JSON.stringify({
  customStatuses: [
    { value: '0-open/none' }, { value: '0-open/backlog' }, { value: '0-open/pending' }, { value: '1-onHold/blocked' },
    { value: '1-onHold/on-hold' }, { value: '2-inProgress/in-progress' }, { value: '3-completed/done' },
  ],
});
