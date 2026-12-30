'use strict';

// "Set up another computer" (needs vaultCrypto.js, vaultKeys.js, cloudSync.js).
//
// The computer that works shows a one-time code and uploads the vault key
// wrapped with a key derived from it; the other one types the code and opens it
// (api/src/routes/transfer.rs). The code and the key never leave either.
//
// chrome.storage.session.keyTransfer, only on the computer showing the code:
//   { id, account: { user, signInId }, sent, code, expiresAt, unread }
// Without `code` it's one being made. Removed by a lock, turning sync off,
// signing out, another sign-in and a reset; the background then deletes it from
// the server, as the account that made it (without that session it expires).
const KeyTransfer = (() => {
  const STATE = 'keyTransfer';
  const TTL_MS = 10 * 60_000; // the server's; it enforces it
  const DROP_MS = 3000; // a sign out waits this long for the DELETE, at most
  const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford base32: no I L O U
  const DOMAIN = 'otpilot:key-transfer:v1';
  const session = chrome.storage.session;

  const locked = fn => navigator.locks.request('otpilot-vault', fn);
  const read = async () => (await session.get(STATE))[STATE] ?? null;
  const same = (a, b) => !!a && !!b && a.user === b.user && a.signInId === b.signInId;
  const fail = message => { throw new Error(message); };

  // 80 bits. 32 symbols, so a byte's low 5 bits are unbiased.
  const newCode = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), b => ALPHABET[b & 31]).join('');
  const format = code => (code.match(/.{1,4}/g) ?? []).join('-');

  const lookalikes = text => String(text).toUpperCase().replace(/O/g, '0').replace(/[IL]/g, '1');
  // Only what a code can hold, whatever else was typed.
  const clean = typed => [...lookalikes(typed)].filter(c => ALPHABET.includes(c)).join('');

  // What was typed, as the code it means; null when it can't be one.
  function normalize(typed) {
    const code = lookalikes(typed).replace(/[\s\-\u2010-\u2015]/g, '');
    return code.length === 16 && [...code].every(c => ALPHABET.includes(c)) ? code : null;
  }

  // The one code in a pasted text (a message around it, say); null when there
  // is none or more than one.
  function fromText(text) {
    const whole = normalize(text);
    if (whole) return whole;
    const upper = String(text).toUpperCase();
    // Every way of writing one is looked for: another code written differently
    // must not go unseen.
    const dashed = /(?<![0-9A-Z]|[0-9A-Z]-)(?:[0-9A-Z]{4}\s*[-\u2010-\u2015]\s*){3}[0-9A-Z]{4}(?![0-9A-Z]|-[0-9A-Z])/g;
    const unbroken = /(?<![0-9A-Z])[0-9A-Z]{16}(?![0-9A-Z])/g;
    const spaced = /(?<![0-9A-Z])(?=([0-9A-Z]{4}(?:\s+[0-9A-Z]{4}){3})(?![0-9A-Z]))/g;
    const codes = new Set([
      ...[...upper.matchAll(dashed), ...upper.matchAll(unbroken)].map(m => m[0]),
      // Spaced, four short words look like one ("then type this code"): it
      // needs a digit, as nearly every code has.
      ...[...upper.matchAll(spaced)].map(m => m[1]).filter(t => /[0-9]/.test(t)),
    ].map(normalize).filter(Boolean));
    return codes.size === 1 ? [...codes][0] : null;
  }

  // The password `VaultCrypto.wrapVaultKey` gets: bound to the code, this use
  // of it, the account and the transfer. Each field goes with its length.
  async function secretFor(code, user, id) {
    const encoder = new TextEncoder();
    const bytes = [DOMAIN, user, id].flatMap(field => {
      const value = encoder.encode(field);
      const length = new Uint8Array(4);
      new DataView(length.buffer).setUint32(0, value.length);
      return [...length, ...value];
    });
    const key = await crypto.subtle.importKey('raw', encoder.encode(code), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return VaultCrypto.b64e(new Uint8Array(await crypto.subtle.sign('HMAC', key, new Uint8Array(bytes))));
  }

  async function call(path, opts) {
    let res;
    try { res = await CloudSync.api(path, opts); }
    catch (e) {
      if (e instanceof TypeError) fail('Connect to the internet and try again.');
      throw e;
    }
    // `api`: this route answered. An older API's 404 has no JSON.
    const body = await res.json().catch(() => null);
    return { ok: res.ok, status: res.status, body };
  }

  const NOT_YET = 'Not available yet. Use your recovery key.';
  const refusal = status => (status === 403 ? 'Syncing needs a plan.'
    : status === 429 ? 'Too many attempts. Try again later, or use your recovery key.'
      : "Couldn't reach OTPilot. Try again.");

  const remove = (id, account) => CloudSync.api(`/key-transfers/${id}`, { method: 'DELETE', asUser: account }).catch(() => {});

  // ── The computer that works ──────────────────────────────────────────────

  // Why a code can't be made now, or null. `standing`: in the PUT's guard,
  // which holds the vault lock, the one that never takes it (settledStanding
  // may, to record an owner).
  async function blocked(key, standing = () => CloudSync.settledStanding(key)) {
    if (!key) return 'The vault is locked.';
    if ((await standing()) !== 'mine') return "Sync isn't on for this account on this browser.";
    const { pendingStartFresh, restoreUnfinished } = await chrome.storage.local.get(['pendingStartFresh', 'restoreUnfinished']);
    if (pendingStartFresh) return "Start fresh isn't finished. Finish it first.";
    if (restoreUnfinished) return "This browser hasn't finished restoring. Press Sync now first.";
    return null;
  }

  // A new code, replacing any other. Everything that ends one (lock, cancel,
  // another account…) also ends this while it's being made: registered first,
  // checked at every step.
  async function create(password) {
    const account = await CloudSync.currentAccount();
    if (!account) fail('Sign in first.');
    const id = crypto.randomUUID();
    await locked(() => session.set({ [STATE]: { id, account } }));
    const ours = async () => {
      if ((await read())?.id !== id) fail('Cancelled.');
      await CloudSync.assertAccount(account);
    };
    let sent = false;
    try {
      if (!(await VaultKeys.verifyPassword(password))) fail('Incorrect master password.');
      await ours();
      const key = await VaultKeys.getKey();
      const why = await blocked(key);
      if (why) fail(why);
      const found = await CloudSync.checkKey(key).catch(() => fail('Connect to the internet and try again.'));
      if (found.blob === null && !found.items) fail('Nothing is synced yet. Press Sync now, then try again.');
      if (found.blob !== true && found.items === found.unreadable) {
        fail("This browser's key doesn't open your synced data, so a code wouldn't work.");
      }
      const code = newCode();
      const wrapped = await VaultCrypto.wrapVaultKey(key, await secretFor(code, account.user, id));
      const expiresAt = Date.now() + TTL_MS;
      await locked(async () => {
        await ours();
        // Dated here: a popup closed mid-upload leaves nothing that stays.
        await session.set({ [STATE]: { id, account, sent: true, expiresAt } });
      });
      sent = true;
      const res = await call(`/key-transfers/${id}`, {
        method: 'PUT',
        asUser: account,
        body: JSON.stringify({ wrapped, device_name: CloudSync.deviceName() }),
        guard: async () => {
          await ours();
          if ((await VaultKeys.getKey()) !== key || (await blocked(key, CloudSync.standing))) fail('Cancelled.');
        },
      });
      if (!res.ok) fail(res.status === 404 ? NOT_YET : refusal(res.status));
      const unread = found.unreadable > 0 || found.blob === false;
      await locked(async () => {
        await ours();
        if ((await VaultKeys.getKey()) !== key) fail('Cancelled.');
        await session.set({ [STATE]: { id, account, sent: true, code, expiresAt, unread } });
      });
    } catch (e) {
      await forget(id);
      // It may have reached the server after whatever removed it asked for
      // it to be deleted: asked again, now the answer is in.
      if (sent) await remove(id, account);
      throw e;
    }
  }

  const forget = id => locked(async () => {
    if ((await read())?.id === id) await session.remove(STATE);
  });

  // Drops a code (or an upload) past its time. Also the background's alarm, for
  // a popup that's closed.
  const expire = () => locked(async () => {
    const state = await read();
    if (!state?.expiresAt || Date.now() < state.expiresAt) return false;
    await session.remove(STATE);
    return true;
  });

  // The code to show, or null: this account's, with the vault unlocked.
  async function current() {
    await expire();
    const state = await read();
    if (!state?.code || !same(state.account, await CloudSync.currentAccount()) || !(await VaultKeys.getKey())) return null;
    return state;
  }

  // 'waiting' | 'downloaded' | 'done' (with `by`), 'gone', or null: not known.
  async function status({ id, account }) {
    let res;
    try { res = await call(`/key-transfers/${id}`, { asUser: account }); } catch { return null; }
    if (res.status === 404 || res.status === 403) return { state: 'gone' };
    return res.ok && res.body ? { state: res.body.state, by: res.body.finished_by } : null;
  }

  const cancel = () => locked(() => session.remove(STATE));

  // The other computer is set up: the code goes from here, and the server's
  // mark saying so stays until it expires (nothing to delete).
  const finished = id => locked(async () => {
    const state = await read();
    if (state?.id !== id) return;
    await session.set({ [STATE]: { ...state, sent: false } });
    await session.remove(STATE);
  });

  // Signing out: the code leaves this browser now, with no network. What it
  // returns deletes the upload, as the account that made it and while there's
  // still a session to do it with — never holding the sign out for long.
  async function take() {
    const state = await read();
    await cancel();
    return async () => {
      if (state?.sent) await Promise.race([remove(state.id, state.account), new Promise(r => setTimeout(r, DROP_MS))]);
    };
  }

  // The background's: a state removed or replaced takes its upload with it.
  function removed({ oldValue, newValue }) {
    if (oldValue?.sent && oldValue.id !== newValue?.id) return remove(oldValue.id, oldValue.account);
    return Promise.resolve();
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.cloudSession) return;
    // Read under the lock: a late event never takes a newer account's.
    locked(async () => {
      const state = await read();
      if (state && !same(state.account, await CloudSync.currentAccount())) await session.remove(STATE);
    }).catch(() => {});
  });

  // ── The new computer ─────────────────────────────────────────────────────

  // { id, wrapped } of the code waiting on the account.
  async function download(account) {
    const res = await call('/key-transfers/download', {
      method: 'POST', asUser: account, body: JSON.stringify({ device_name: CloudSync.deviceName() }),
    });
    if (res.status === 404) {
      fail(res.body ? "There's no code waiting. Make one on the other computer (update OTPilot there if you don't see the button)." : NOT_YET);
    }
    if (!res.ok) fail(refusal(res.status));
    return res.body;
  }

  // Set up: the server forgets the wrapped key. Best effort: it expires anyway.
  const done = (id, account) => CloudSync.api(`/key-transfers/${id}?reason=done`, { method: 'DELETE', asUser: account }).catch(() => {});

  return { STATE, clean, normalize, fromText, format, secretFor, create, current, expire, status, cancel, finished, take, removed, forget, download, done };
})();
