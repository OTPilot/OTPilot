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

// Records `items` under a new recovery key, as another device would have.
// Each: { title, username, urls, password, secret, notes, history, updatedAt, type }.
// `blob`: false (never written), true (a 2.0 device's, no accounts) or
// { writer: null, accounts, tombstones } (a 1.x device's).
export async function account(context, extensionId, logins, { blob = true } = {}) {
  const page = await context.newPage();
  await page.goto(`chrome-extension://${extensionId}/popup.html`);
  const made = await page.evaluate(async ([list, spec]) => {
    const key = VaultCrypto.b64e(VaultCrypto.generateKey());
    const items = [];
    for (const [i, { title, username = '', urls = [], password = '', secret = '', notes = '', history = [], updatedAt, type = 'login' }] of list.entries()) {
      const item = Vault.newItem(type);
      item.title = title;
      item.notes = notes;
      if (type === 'login') {
        Vault.getField(item, 'username').value = username;
        Vault.getField(item, 'password').value = password;
        item.urls = urls;
      }
      if (secret) item.totp = { secret, digits: 6, period: 30, algorithm: 'SHA1' };
      item.passwordHistory = history.map(value => ({ value, changedAt: '2026-01-01T00:00:00.000Z' }));
      if (updatedAt) item.updatedAt = updatedAt;
      items.push({ id: item.id, record: await VaultCrypto.encryptItem(item, key), revision: i + 1, deleted: false });
    }
    if (!spec) return { key, server: { blob: null, items } };
    const { writer = 'v2', accounts = [], tombstones = {} } = spec === true ? {} : spec;
    const raw = await crypto.subtle.importKey('raw', VaultCrypto.b64d(key), 'AES-GCM', false, ['encrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, raw,
      new TextEncoder().encode(JSON.stringify({ accounts, tombstones, ...(writer ? { writer } : {}) })));
    return { key, server: { blob: { encrypted_blob: JSON.stringify({ v: 1, iv: VaultCrypto.b64e(iv), data: VaultCrypto.b64e(new Uint8Array(data)) }), updated_at: '2026-06-01T00:00:00.000Z' }, items } };
  }, [logins, blob]);
  await page.close();
  return made;
}

// What the server holds now, decrypted: live items, sorted by title.
export const serverItems = (page, { key, server }) => page.evaluate(async ([k, items]) => {
  const out = [];
  for (const i of items) {
    if (i.deleted) continue;
    const item = await VaultCrypto.decryptItem(i.record, k);
    out.push({ id: i.id, title: item.title, username: Vault.getValue(item, 'username'), urls: item.urls || [], password: Vault.getValue(item, 'password'), secret: item.totp?.secret || '', notes: item.notes || '', history: (item.passwordHistory || []).map(h => h.value) });
  }
  return out.sort((a, b) => a.title.localeCompare(b.title));
}, [key, server.items]);

// Serves `server` ({ blob, items, fail: { path | 'METHOD path': status }, hold,
// before(method, path): a status to answer with instead, or nothing }) —
// the object stays live, so a test can change it.
export async function fakeServer(context, server) {
  await context.route(`${API}/**`, async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const json = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });
    (server.calls ||= []).push(`${request.method()} ${path}`);
    const failed = server.fail?.[path] || server.fail?.[`${request.method()} ${path}`];
    if (failed) return json({}, failed);
    const instead = await server.before?.(request.method(), path);
    if (instead) return json({}, instead);
    if (path === '/auth/sync-user') return json({ plan: server.plan ?? 'personal' });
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
      const conflicts = [];
      const fresh = request.postDataJSON().items.filter(({ id }) => !items.some(i => i.id === id) || (conflicts.push(id), false));
      const created = fresh.map(({ id, record }) => {
        const revision = next();
        items.push({ id, record, revision, deleted: false });
        return { id, revision };
      });
      return json({ created, conflicts, taken: [] });
    }
    const item = items.find(i => `/vault/items/${i.id}` === path);
    if (item && request.method() === 'PUT') {
      Object.assign(item, { record: request.postDataJSON().record, deleted: false, revision: next() });
      return json({ id: item.id, revision: item.revision });
    }
    if (item && request.method() === 'DELETE') {
      Object.assign(item, { record: null, deleted: true, revision: next() });
      return json({ id: item.id, revision: item.revision });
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
