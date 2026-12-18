export const kebab = (s) => s.trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '');
export const leaf = (t) => t.split('/').at(-1);
const rootSeg = (t) => t.split('/')[0];

export function createMapping(cfg, { customStatuses, vaultTags, notionOptions }) {
  const aliasTo = new Map(Object.entries(cfg.tagAliases));
  const aliasFrom = new Map([...aliasTo].map(([n, o]) => [o.toLowerCase(), n]));
  const vaultByKey = new Map();
  const sorted = [...vaultTags].sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
  for (const t of sorted) if (!vaultByKey.has(kebab(t))) vaultByKey.set(kebab(t), t);
  for (const t of sorted) if (!vaultByKey.has(kebab(leaf(t)))) vaultByKey.set(kebab(leaf(t)), t);
  const optionByKey = new Map(notionOptions.tags.map((o) => [kebab(o), o]));
  const fixed = new Set(cfg.vault.fixedTags);
  const statuses = new Set(customStatuses);

  return {
    statusToObsidian(name) {
      const v = cfg.statusMap.toObsidian[name];
      return v && statuses.has(v) ? v : undefined;
    },
    statusToNotion(value) {
      if (!value) return undefined;
      const n = cfg.statusMap.toNotion[value] ?? cfg.statusMap.toNotion[rootSeg(value)];
      return n && notionOptions.statuses.has(n) ? n : undefined;
    },
    tagToObsidian(name) {
      return aliasTo.get(name) ?? vaultByKey.get(kebab(name)) ?? `notion/${kebab(name)}`;
    },
    tagToNotion(tag) {
      if (fixed.has(tag)) return null;
      const alias = aliasFrom.get(tag.toLowerCase());
      if (alias) return alias;
      const bare = tag.replace(/^notion\//, '');
      return (
        optionByKey.get(kebab(bare)) ??
        optionByKey.get(kebab(leaf(bare))) ??
        optionByKey.get(kebab(rootSeg(bare))) ??
        bare.replace(/,/g, ' ').trim()
      ) || null;
    },
  };
}

export function fileName(title) {
  const clean = title
    .normalize('NFC')
    .replace(/[/:\x00-\x1f]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, 200)
    .trim();
  return `${clean || 'Untitled'}.md`;
}
