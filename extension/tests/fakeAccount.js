import { seedUnlocked } from './fixtures.js';

// An account as the API keeps it: the v1 blob (/accounts) and the per-item
// vault (/vault/items), encrypted with the account's recovery key.

const API = 'http://localhost:9999';

export const session = () => ({ access_token: 'at', refresh_token: 'rt', expires_at: Date.now() + 3600e3, user: { id: 'u1', email: 'ana@acme.io' } });

export async function openPopup(context, extensionId, local = {}) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  await seedUnlocked(page, local);
  await page.reload();
  return page;
}

// Records `logins` under a new recovery key, as another device would have.
// `blob: false`: an account whose v1 blob was never written.
export async function account(context, extensionId, logins, { blob = true } = {}) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  const made = await page.evaluate(async ([list, withBlob]) => {
    const key = VaultCrypto.b64e(VaultCrypto.generateKey());
    const items = [];
    for (const [i, { title, password }] of list.entries()) {
      const item = Vault.newItem('login');
      item.title = title;
      Vault.getField(item, 'password').value = password;
      items.push({ id: item.id, record: await VaultCrypto.encryptItem(item, key), revision: i + 1, deleted: false });
    }
    if (!withBlob) return { key, server: { blob: null, items } };
    const raw = await crypto.subtle.importKey('raw', VaultCrypto.b64d(key), 'AES-GCM', false, ['encrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, raw,
      new TextEncoder().encode(JSON.stringify({ accounts: [], tombstones: {}, writer: 'v2' })));
    return { key, server: { blob: { encrypted_blob: JSON.stringify({ v: 1, iv: VaultCrypto.b64e(iv), data: VaultCrypto.b64e(new Uint8Array(data)) }), updated_at: new Date().toISOString() }, items } };
  }, [logins, blob]);
  await page.close();
  return made;
}

// Serves `server` ({ blob, items, fail: { path: status }, hold: Promise }) —
// the object stays live, so a test can change it.
export async function fakeServer(context, server) {
  await context.route(`${API}/**`, async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    const failed = server.fail?.[path];
    if (failed) return json({}, failed);
    if (path === '/auth/sync-user') return json({ plan: 'personal' });
    if (path === '/accounts') {
      if (request.method() === 'GET') return json(server.blob);
      const body = request.postDataJSON();
      server.blob = { encrypted_blob: body.encrypted_blob, updated_at: body.updated_at };
      return json({});
    }
    const items = server.items ||= [];
    const next = () => items.reduce((n, i) => Math.max(n, i.revision), 0) + 1;
    if (path === '/vault/items') {
      await server.hold;
      const since = Number(url.searchParams.get('since') || 0);
      const list = items.filter(i => i.revision > since);
      return json({ items: list, revision: list.reduce((n, i) => Math.max(n, i.revision), since), more: false });
    }
    if (path === '/vault/items/batch') {
      const created = request.postDataJSON().items.map(({ id, record }) => {
        const revision = next();
        items.push({ id, record, revision, deleted: false });
        return { id, revision };
      });
      return json({ created, conflicts: [], taken: [] });
    }
    return route.fulfill({ status: 404, body: '' });
  });
}

// Whether #home-empty was ever shown from now on (a flash counts).
export async function watchEmptyHome(page) {
  await page.addInitScript(() => {
    const look = () => {
      const el = document.getElementById('home-empty');
      if (el && !el.hidden && el.offsetParent) window.__emptySeen = true;
    };
    new MutationObserver(look).observe(document, { subtree: true, childList: true, attributes: true });
  });
  await page.evaluate(() => {
    const el = document.getElementById('home-empty');
    const look = () => { if (!el.hidden && el.offsetParent) window.__emptySeen = true; };
    new MutationObserver(look).observe(document.body, { subtree: true, attributes: true });
  });
}

export const emptyHomeSeen = page => page.evaluate(() => !!window.__emptySeen);
