export const PRESETS = {
  light: {
    allDay: [{ method: 'popup', daysBefore: 1, at: '18:00' }],
    timed: [{ method: 'popup', minutesBefore: 10 }],
  },
  standard: {
    allDay: [{ method: 'popup', daysBefore: 1, at: '18:00' }, { method: 'popup', daysBefore: 1, at: '09:00' }],
    timed: [{ method: 'popup', minutesBefore: 60 }, { method: 'popup', minutesBefore: 10 }],
  },
  heavy: {
    allDay: [
      { method: 'popup', daysBefore: 1, at: '18:00' },
      { method: 'popup', daysBefore: 1, at: '09:00' },
      { method: 'popup', daysBefore: 2, at: '09:00' },
      { method: 'email', daysBefore: 1, at: '09:00' },
    ],
    timed: [
      { method: 'popup', minutesBefore: 60 },
      { method: 'popup', minutesBefore: 10 },
      { method: 'popup', minutesBefore: 1440 },
      { method: 'email', minutesBefore: 1440 },
    ],
  },
};

export function toMinutes(r) {
  if (r.minutesBefore !== undefined) return r.minutesBefore;
  const [h, m] = r.at.split(':').map(Number);
  return r.daysBefore * 1440 - (h * 60 + m);
}

export function lookup(cfg, ref, kind) {
  if (Array.isArray(ref)) return ref;
  const custom = cfg.presets?.[ref];
  if (custom) return Array.isArray(custom) ? custom : custom[kind];
  return PRESETS[ref]?.[kind];
}

export function presetErrors(cfg) {
  const errs = [];
  const check = (ref, kind, label) => {
    if (ref === undefined) return;
    const list = lookup(cfg, ref, kind);
    if (!Array.isArray(list)) return errs.push(`${label}: unknown preset "${ref}" for ${kind}`);
    if (list.length > 5) errs.push(`${label}: max 5 reminders`);
    if (kind === 'timed' && list.some((r) => r.minutesBefore === undefined)) errs.push(`${label}: timed reminders need minutesBefore`);
  };
  for (const kind of ['allDay', 'timed']) {
    check(cfg.default?.[kind], kind, `default.${kind}`);
    for (const [tag, o] of Object.entries(cfg.byTag ?? {})) check(o[kind], kind, `byTag.${tag}.${kind}`);
  }
  return errs;
}

export function resolveReminders(task, cfg, kind) {
  const tag = task.tags.find((t) => cfg.byTag?.[t]?.[kind] !== undefined);
  const list = lookup(cfg, tag ? cfg.byTag[tag][kind] : cfg.default[kind], kind);
  return { useDefault: false, overrides: list.map((r) => ({ method: r.method, minutes: toMinutes(r) })) };
}
