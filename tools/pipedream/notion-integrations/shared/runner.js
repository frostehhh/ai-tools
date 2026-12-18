export function createRunner({ name, lock, proxy, sync, onStart = () => {}, onFinish = () => {}, log = console }) {
  let stopping = false;
  let current = Promise.resolve();
  let timer;

  function run(trigger, { dryRun = false } = {}) {
    const runId = lock.acquire();
    if (!runId) return Promise.reject(Object.assign(new Error(`${name}: sync already running`), { code: 'BUSY' }));
    const guard = () => {
      if (stopping || !lock.holds(runId)) throw Object.assign(new Error('Run stopped or superseded'), { code: 'ABORTED' });
    };
    const started = Date.now();
    if (!dryRun) onStart(new Date(started).toISOString());
    proxy.reset();
    current = (async () => {
      try {
        const summary = await sync({ guard, dryRun });
        log.log(`[${name}] [${trigger}]${dryRun ? ' [dry-run]' : ''} ${summary?.text ?? ''} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
        return summary;
      } finally {
        if (!dryRun && lock.holds(runId)) onFinish(new Date().toISOString());
        lock.release(runId);
      }
    })();
    return current;
  }

  const tick = (trigger) =>
    run(trigger).catch((err) => {
      if (err.code !== 'BUSY') log.error(`[${name}] [${trigger}] sync error:`, err.message);
    });

  return {
    run,
    start({ intervalMinutes, runOnStart }) {
      if (intervalMinutes > 0) timer = setInterval(() => tick('auto-poll'), intervalMinutes * 60_000);
      if (runOnStart) tick('startup');
    },
    async stop(ms = 10_000) {
      stopping = true;
      clearInterval(timer);
      let t;
      await Promise.race([current.catch(() => {}), new Promise((r) => { t = setTimeout(r, ms); })]);
      clearTimeout(t);
    },
    running: () => Boolean(lock.current()),
  };
}
