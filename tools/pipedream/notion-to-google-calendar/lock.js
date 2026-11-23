import { randomUUID } from 'crypto';

export function createLock({ staleMs, now = Date.now, log = console }) {
  let held = null;
  return {
    acquire() {
      if (held && now() - held.startedAt < staleMs) return null;
      if (held) log.warn(`[lock] run ${held.runId} held the lock ${Math.round((now() - held.startedAt) / 60000)} min; superseding`);
      held = { runId: randomUUID(), startedAt: now() };
      return held.runId;
    },
    holds: (runId) => held?.runId === runId,
    release(runId) { if (held?.runId === runId) held = null; },
    current: () => (held ? { ...held } : null),
  };
}
