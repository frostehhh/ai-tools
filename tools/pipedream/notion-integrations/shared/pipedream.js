import { createBackendClient } from '@pipedream/sdk';

export const createPd = (env) =>
  createBackendClient({
    credentials: { clientId: env.PIPEDREAM_CLIENT_ID, clientSecret: env.PIPEDREAM_CLIENT_SECRET },
    projectId: env.PIPEDREAM_PROJECT_ID,
    environment: env.PIPEDREAM_ENVIRONMENT || 'development',
  });

export function pipedreamRoutes(app, pd, userId) {
  app.get('/api/token', async (req, res) => {
    try {
      const { token, expires_at, connect_link_url } = await pd.createConnectToken({ external_user_id: userId });
      res.json({ token, expires_at, connectUrl: `${connect_link_url}&app=${req.query.app}` });
    } catch (err) {
      console.error('Token creation failed:', err);
      res.status(500).json({ error: err.message });
    }
  });

  app.get('/api/accounts', async (req, res) => {
    try {
      res.json(await pd.getAccounts({ external_user_id: userId }));
    } catch (err) {
      console.error('Account listing failed:', err);
      res.status(500).json({ error: err.message });
    }
  });
}
