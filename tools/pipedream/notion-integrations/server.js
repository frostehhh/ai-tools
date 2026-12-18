import 'dotenv/config';
import path from 'path';
import { fileURLToPath } from 'url';
import express from 'express';
import { loadConfig, moduleConfig } from './config.js';
import { MODULES } from './modules/index.js';
import { createPd, pipedreamRoutes } from './shared/pipedream.js';
import { createProxy } from './shared/proxy.js';
import { createLock } from './shared/lock.js';
import { createNotion } from './shared/notion.js';
import { createRunner } from './shared/runner.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const config = loadConfig();
const app = express();
app.use(express.json());
app.use(express.static(path.join(root, 'public')));

const pd = createPd(process.env);
const proxy = createProxy(pd, config.pipedream.userId, config.http);
const notion = createNotion(proxy);
pipedreamRoutes(app, pd, config.pipedream.userId);

const mounted = MODULES.filter((m) => config.modules[m.name].enabled).map((m) => {
  const cfg = moduleConfig(config, m.name);
  const instance = m.create({ cfg, proxy, notion, dataDir: path.join(root, 'data') });
  const runner = createRunner({
    name: m.name,
    lock: createLock({ staleMs: config.staleLockMinutes * 60_000 }),
    proxy,
    sync: instance.sync,
    onStart: instance.onStart,
    onFinish: instance.onFinish,
  });
  const router = express.Router();
  router.post('/sync', async (req, res) => {
    try {
      res.json({ success: true, ...(await runner.run('manual', { dryRun: req.query.dryRun === '1' })) });
    } catch (err) {
      if (err.code === 'BUSY') return res.status(409).json({ error: err.message });
      if (err.code === 'ABORTED') return res.status(503).json({ error: err.message });
      console.error(`[${m.name}] sync failed:`, err);
      res.status(500).json({ error: err.message });
    }
  });
  router.get('/sync-status', (req, res) => res.json({ ...instance.status(), running: runner.running() }));
  instance.routes(router);
  app.use(`/api/${m.route}`, router);
  if (instance.ready) {
    runner.start({ intervalMinutes: cfg.pollIntervalMinutes, runOnStart: cfg.runOnStart });
    console.log(`[${m.name}] auto-polling every ${cfg.pollIntervalMinutes} min`);
  }
  return { m, instance, runner };
});

app.get('/api/modules', (req, res) => res.json(mounted.map(({ m }) => ({ name: m.name, route: m.route }))));

const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, () => {
  console.log(`notion-integrations running at http://localhost:${PORT} (${mounted.map((x) => x.m.name).join(', ')})`);
});

async function shutdown(signal) {
  console.log(`[shutdown] ${signal}: stopping`);
  await Promise.all(mounted.map((x) => x.runner.stop()));
  server.close(() => {
    for (const x of mounted) x.instance.close?.();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 2_000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
