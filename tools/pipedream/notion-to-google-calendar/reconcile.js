import { eventFields, sameFields } from './mapping.js';

const pageOf = (ev) => ev.extendedProperties?.private?.notionPageId;
const isGone = (ev, full) => ev?.status === 'cancelled' || (full && !ev);

export function planActions({ tasks, removed, changes, full, state, twoWay }) {
  const actions = [];
  const changed = new Map(changes.map((e) => [e.id, e]));
  const adoptable = new Map();
  if (full) for (const e of changes) if (pageOf(e) && e.status !== 'cancelled') adoptable.set(pageOf(e), e);
  const active = new Set(tasks.map((t) => t.pageId));

  for (const t of tasks) {
    const tracked = state.pages[t.pageId];
    if (!tracked) {
      const orphan = adoptable.get(t.pageId);
      if (!orphan) { actions.push({ type: 'create', task: t }); continue; }
      actions.push({ type: 'adopt', task: t, event: orphan });
      if (!sameFields(t.fields, eventFields(orphan))) actions.push({ type: 'patchEvent', task: t, eventId: orphan.id });
      continue;
    }
    const ev = changed.get(tracked.eventId);
    if (isGone(ev, full)) {
      actions.push({ type: 'forget', pageId: t.pageId }, { type: 'create', task: t });
      continue;
    }
    if (!sameFields(t.fields, tracked.baseline)) actions.push({ type: 'patchEvent', task: t, eventId: tracked.eventId });
  }

  for (const [pageId, tracked] of Object.entries(state.pages)) {
    if (active.has(pageId) || !removed.has(pageId)) continue;
    const ev = changed.get(tracked.eventId);
    actions.push(isGone(ev, full) ? { type: 'forget', pageId } : { type: 'deleteEvent', pageId, eventId: tracked.eventId });
  }
  return actions;
}
