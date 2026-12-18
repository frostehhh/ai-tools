import path from 'path';
import { defaults, schema } from './config.js';
import { createStore } from './state.js';
import { createVault } from './vault.js';
import { createSync } from './sync.js';
import { describeSchema } from './notes.js';

export default {
  name: 'notion-to-fleeting-notes',
  route: 'fleeting-notes',
  defaults,
  schema,
  create({ cfg, notion, dataDir }) {
    const store = createStore(path.join(dataDir, 'notion-to-fleeting-notes.db'));
    const state = store.load();
    const vault = createVault(cfg);
    const sync = createSync({ cfg, notion, vault, state, save: store.save });

    return {
      ready: Boolean(cfg.databaseId),
      sync,
      onStart: (t) => { state.lastRunStartedAt = t; },
      onFinish: (t) => { state.lastRunFinishedAt = t; store.save(state); },
      status: () => ({
        lastRunStartedAt: state.lastRunStartedAt,
        lastRunFinishedAt: state.lastRunFinishedAt,
        pairedCount: Object.keys(state.pairs).length,
        databaseId: cfg.databaseId || null,
        folder: vault.dir,
        pollIntervalMinutes: cfg.pollIntervalMinutes,
      }),
      routes(router) {
        router.get('/schema', async (req, res) => {
          try {
            res.json(describeSchema(await notion.getDatabase(cfg.databaseId)));
          } catch (err) {
            res.status(err.status ?? 500).json({ error: err.message });
          }
        });
      },
      close: () => store.close(),
    };
  },
};
