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
// before(method, path): a status to answer with instead, or nothing;
// lose(method, path): true = applied, but the answer never arrives;
// command: waiting for the device ({ action, nonce, device? }), acked only by
// its account, device and nonce; tokens: { access token: user id } accepted;
// taken: ids another account holds;
// pageSize }) —
// the object stays live, so a test can change it.
export async function fakeServer(context, server) {
  await context.route(`${API}/**`, async route => {
    const request = route.request();
    const url = new URL(request.url());
    const path = url.pathname;
    const json = async (body, status = 200) => ((await server.lose?.(request.method(), path))
      ? route.abort()
      : route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) }));
    const token = request.headers().authorization?.replace('Bearer ', '');
    // Several accounts: each server answers its own tokens and passes the rest on.
    if (server.only && !server.only.includes(token)) return route.fallback();
    (server.calls ||= []).push(`${request.method()} ${path}`);
    const failed = server.fail?.[path] || server.fail?.[`${request.method()} ${path}`];
    if (failed) return json({}, failed);
    // Checked on arrival, as the API does.
    const user = (server.tokens ?? { at: 'u1' })[token];
    const instead = await server.before?.(request.method(), path);
    if (instead) return json({}, instead);
    if (token && !user) return json({ error: 'unauthorized' }, 401);
    if (path === '/auth/sync-user') return json({ plan: server.plan ?? 'personal' });
    const ack = path.match(/^\/devices\/([^/]+)\/ack$/);
    if (ack) {
      const c = server.command;
      if (!c || user !== (server.account ?? 'u1') || ack[1] !== c.device || request.postDataJSON().nonce !== c.nonce) return json({}, 403);
      server.command = null;
      return json({ ok: true });
    }
    if (path.startsWith('/recovery-copy')) return recovery(server, request, url, json);
    if (path.startsWith('/key-transfers')) return keyTransfers(server, request, url, token, json, route);
    if (path === '/accounts') {
      if (request.method() === 'GET') {
        // A command is its account's and its device's (the first that asks, unless set).
        const device = url.searchParams.get('device_id');
        const c = server.command;
        if (!c || !device || user !== (server.account ?? 'u1') || (c.device ??= device) !== device) return json(server.blob);
        return json({ ...server.blob, command: { action: c.action, nonce: c.nonce } });
      }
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
      const page = [...list].sort((a, b) => a.revision - b.revision).slice(0, server.pageSize ?? 1000);
      return json({ items: page, revision: page.reduce((n, i) => Math.max(n, i.revision), since), more: page.length < list.length });
    }
    if (path === '/vault/items/batch') {
      const conflicts = [], taken = [];
      const fresh = request.postDataJSON().items.filter(({ id }) => {
        if (server.taken?.has(id)) return void taken.push(id);
        if (items.some(i => i.id === id)) return void conflicts.push(id);
        return true;
      });
      const created = fresh.map(({ id, record }) => {
        const revision = next();
        items.push({ id, record, revision, deleted: false });
        return { id, revision };
      });
      return json({ created, conflicts, taken });
    }
    const item = items.find(i => `/vault/items/${i.id}` === path);
    const stale = base => json({ error: 'revision conflict', item: { id: item.id, revision: item.revision } }, base);
    if (request.method() === 'PUT' && path.startsWith('/vault/items/')) {
      if (server.taken?.has(path.split('/').pop())) return json({ error: 'not found' }, 404); // another account's
      const { record, base_revision: base } = request.postDataJSON();
      if (item && base !== item.revision) return stale(409);
      const row = item ?? items[items.push({ id: path.split('/').pop() }) - 1];
      Object.assign(row, { record, deleted: false, revision: next() });
      return json({ id: row.id, revision: row.revision });
    }
    if (item && request.method() === 'DELETE') {
      if (Number(url.searchParams.get('base_revision')) !== item.revision) return stale(409);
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

// Items stop coming after the key has been checked (which lists them once):
// the download that follows fails, until `server.before` is cleared.
export function failDownload(server) {
  let listings = 0;
  server.before = (method, path) => (path === '/vault/items' && ++listings > 1 ? 500 : undefined);
}

// /recovery-copy as the API keeps it (api/src/routes/recovery.rs):
// `server.recovery` = { revision, copy: { copy_id, wrapped, device_name } | null,
// downloads }.
function recovery(server, request, url, json) {
  const r = server.recovery ||= { revision: 0, copy: null, downloads: 0 };
  const status = () => ({
    exists: !!r.copy, copy_id: r.copy?.copy_id ?? null, revision: r.revision,
    device_name: r.copy?.device_name ?? null, set_at: r.copy ? '2026-06-01T12:00:00.000Z' : null,
  });
  const method = request.method();
  if (url.pathname === '/recovery-copy/download') {
    if (!r.copy) return json({}, 404);
    r.downloads++;
    return json({ copy_id: r.copy.copy_id, device_name: r.copy.device_name, wrapped: r.copy.wrapped });
  }
  if (method === 'GET') return json(status());
  if (method === 'DELETE') {
    const id = url.searchParams.get('copy_id');
    if (!id) return json({}, 400);
    if (r.copy?.copy_id === id) r.copy = null;
    r.revision++;
    return json(status());
  }
  const { copy_id, base_revision, wrapped, device_name } = request.postDataJSON();
  if (r.copy?.copy_id === copy_id) return json(status(), JSON.stringify(r.copy.wrapped) === JSON.stringify(wrapped) ? 200 : 409);
  if (base_revision !== r.revision) return json(status(), 409);
  r.copy = { copy_id, wrapped, device_name };
  r.revision++;
  return json(status());
}

// /key-transfers as the API keeps it (api/src/routes/transfer.rs):
// `server.transfer` = { id, wrapped, by (the token that made it), expiresAt,
// downloads, state, finishedBy } | null. `server.noTransfers`: an older API.
// `server.holdTransfer(method)`: a promise the request waits on before it is
// applied.
// Requests are told apart by sign-in (their token), not only by account:
// `server.transferCalls` = "METHOD token".
async function keyTransfers(server, request, url, by, json, route) {
  if (server.noTransfers) return route.fulfill({ status: 404, body: '' });
  const method = request.method();
  (server.transferCalls ||= []).push(`${method} ${by}`);
  await server.holdTransfer?.(method, url.pathname);
  let t = server.transfer;
  if (t && Date.now() >= t.expiresAt) t = server.transfer = null;
  const status = () => ({ state: t.state, expires_at: new Date(t.expiresAt).toISOString(), finished_by: t.finishedBy ?? null });
  if (url.pathname === '/key-transfers/download') {
    if (!t?.wrapped) return json({ error: 'not found' }, 404);
    server.downloads = (server.downloads ?? 0) + 1;
    t.state = 'downloaded';
    t.finishedBy = request.postDataJSON().device_name;
    return json({ id: t.id, wrapped: t.wrapped });
  }
  const id = url.pathname.split('/').pop();
  if (method === 'PUT') {
    const { wrapped } = request.postDataJSON();
    server.transfer = t = { id, wrapped, by, expiresAt: Date.now() + 600_000, state: 'waiting' };
    return json(status());
  }
  if (method === 'GET') return t?.id === id && t.by === by ? json(status()) : json({ error: 'not found' }, 404);
  if (t?.id === id) {
    if (url.searchParams.get('reason') !== 'done') server.transfer = null;
    else if (t.state === 'downloaded') Object.assign(t, { state: 'done', wrapped: null });
  }
  return route.fulfill({ status: 204 });
}
