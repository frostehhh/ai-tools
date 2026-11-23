const RETRYABLE = new Set([429, 500, 502, 503, 504]);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
export const statusOf = (err) => Number(/status: (\d{3})/.exec(err?.message ?? '')?.[1]) || null;

function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`Request timed out after ${ms} ms`), { code: 'TIMEOUT' })), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

export function createProxy(pd, userId, http, { sleep = wait } = {}) {
  const ms = http.timeoutSeconds * 1000;
  const accounts = new Map();

  async function account(slug) {
    if (!accounts.has(slug)) {
      const resp = await withTimeout(pd.getAccounts({ external_user_id: userId }), ms);
      const a = (resp?.data || []).find((x) => x.app?.name_slug === slug);
      if (!a) throw new Error(`No ${slug} account connected for user ${userId}.`);
      accounts.set(slug, a);
    }
    return accounts.get(slug);
  }

  return {
    reset: () => accounts.clear(),
    async request(slug, url, { method = 'GET', body, idempotent = method !== 'POST' } = {}) {
      const a = await account(slug);
      const headers = { 'Content-Type': 'application/json', ...(slug === 'notion' && { 'Notion-Version': '2022-06-28' }) };
      const options = { method, headers, ...(body !== undefined && { body: JSON.stringify(body) }) };
      for (let attempt = 0; ; attempt++) {
        try {
          return await withTimeout(
            pd.makeProxyRequest({ searchParams: { external_user_id: userId, account_id: a.id } }, { url, options }),
            ms
          );
        } catch (err) {
          err.status ??= statusOf(err);
          const retry = err.status === 429 || (idempotent && (err.code === 'TIMEOUT' || RETRYABLE.has(err.status)));
          if (!retry || attempt >= http.maxRetries) throw err;
          await sleep(Math.min(30_000, 500 * 2 ** attempt) + Math.floor(Math.random() * 250));
        }
      }
    },
  };
}
