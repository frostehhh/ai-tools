import fs from 'fs';
import os from 'os';
import path from 'path';
import { pageId } from '../../shared/notion.js';
import * as fm from './frontmatter.js';

export const expandHome = (p) => (p === '~' || p.startsWith('~/') ? path.join(os.homedir(), p.slice(1)) : p);

export function createVault(cfg) {
  const root = expandHome(cfg.vault.path);
  const dir = path.join(root, cfg.vault.folder);
  const abs = (rel) => path.join(dir, rel);
  const exclude = new Set(cfg.vault.tagScanExclude);

  function toFile(rel, text) {
    const meta = fm.read(text);
    const linked = meta.source === 'Notion' && meta.sourceUrl;
    return {
      relPath: rel,
      title: rel.slice(0, -3).normalize('NFC'),
      status: meta.status,
      tags: meta.tags,
      author: meta.author,
      linkId: linked ? pageId(meta.sourceUrl) : null,
      matches: meta.tags.includes(cfg.vault.matchTag),
    };
  }

  function write(rel, text) {
    const tmp = path.join(dir, `.${rel}.${process.pid}.tmp`);
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, abs(rel));
  }

  return {
    root,
    dir,
    scan() {
      return fs
        .readdirSync(dir)
        .filter((f) => f.endsWith('.md') && !f.startsWith('.'))
        .map((f) => toFile(f, fs.readFileSync(abs(f), 'utf8')))
        .filter((f) => f.matches);
    },
    scanOne: (rel) => toFile(rel, fs.readFileSync(abs(rel), 'utf8')),
    tagIndex() {
      const tags = new Set();
      const walk = (d) => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          if (exclude.has(e.name)) continue;
          const p = path.join(d, e.name);
          if (e.isDirectory()) walk(p);
          else if (e.name.endsWith('.md')) {
            const text = fs.readFileSync(p, 'utf8');
            if (!text.startsWith('---')) continue;
            try { for (const t of fm.read(text).tags) tags.add(t); } catch { /* unparsable frontmatter */ }
          }
        }
      };
      walk(root);
      return tags;
    },
    customStatuses() {
      const data = JSON.parse(fs.readFileSync(path.join(root, cfg.vault.tasknotesData), 'utf8'));
      return (data.customStatuses ?? []).map((s) => s.value);
    },
    exists: (rel) => fs.existsSync(abs(rel)),
    read: (rel) => fs.readFileSync(abs(rel), 'utf8'),
    write,
    create(rel, text) {
      if (fs.existsSync(abs(rel))) throw new Error(`${rel} already exists`);
      write(rel, text);
    },
    rename(from, to) {
      const caseOnly = from.toLowerCase() === to.toLowerCase();
      if (!caseOnly && fs.existsSync(abs(to))) throw new Error(`${to} already exists`);
      fs.renameSync(abs(from), abs(to));
    },
  };
}
