'use strict';

// The background's side of OTPilot's frames in pages (pageFrame.js,
// frame.js). A content script opens one and gets a token; the frame that
// shows the token is told what to draw, and a click in it releases one fill.
// Uses background.js's formSender, loginsForPage and securePage (loaded with
// importScripts, so they're in the same scope).
//
// What's kept (chrome.storage.session): who opened each frame (`ui:<token>`),
// the one fill a click allows (`fillGrant:<tabId>`) and what waits in
// OTPilot's window (`unlockIntent`: names, usernames or a generated password,
// two minutes at most; see below).

const FILL_GRANT_TTL = 10 * 1000;
const uiKey = token => `ui:${token}`;
const fillGrantKey = tabId => `fillGrant:${tabId}`;

const uiRecord = async token => {
  if (typeof token !== 'string' || !/^[0-9a-f]{32}$/.test(token)) return null;
  const rec = (await chrome.storage.session.get(uiKey(token)))[uiKey(token)];
  return rec || null;
};

const tellContent = (rec, msg) => chrome.tabs.sendMessage(rec.sender.tab.id, msg,
  rec.sender.documentId ? { documentId: rec.sender.documentId } : { frameId: rec.sender.frameId }).catch(() => null);

async function uiOpen(sender, { kind, explicit, username, args }) {
  const ctx = formSender(sender);
  // (Subframes: only what forms.js shows in a same-site sign-in frame.)
  if (!ctx || !(kind in UI_KINDS) || (ctx.frame && !UI_KINDS[kind].frames)) return {};
  // (Confirmed in OTPilot there, so not before it's set up.)
  if (ctx.frame && kind === 'generate' && (await VaultLock.state()) === 'setup') return {};
  const token = [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('');
  // Only origins are kept, not addresses.
  const origin = url => `${new URL(url).origin}/`;
  const rec = {
    kind, explicit: explicit === true, username: username !== false, host: ctx.host,
    // What the page itself gave (a field's texts, a code it shows…).
    ...(args && JSON.stringify(args).length < 4000 ? { args } : {}),
    sender: {
      tab: { id: sender.tab.id, url: origin(sender.tab.url) }, frameId: sender.frameId, documentId: sender.documentId,
      url: origin(sender.url), origin: sender.origin,
    },
  };
  // One of each kind per frame: an earlier page's record goes.
  await forget(r => r.sender.tab.id === sender.tab.id && r.sender.frameId === sender.frameId && r.kind === kind);
  await chrome.storage.session.set({ [uiKey(token)]: rec });
  return { token };
}

// The sender is our frame.html, inside the tab (and not the document) that
// opened the record. (With use_dynamic_url its URL carries another id.)
const isFrameOf = (sender, rec) => {
  if (sender.id !== chrome.runtime.id || sender.tab?.id !== rec.sender.tab.id || sender.frameId === rec.sender.frameId) return false;
  try {
    const u = new URL(sender.url);
    return u.protocol === 'chrome-extension:' && u.pathname === '/frame.html';
  } catch { return false; }
};

// The logins that frame lists: those covering the page that opened it; an
// offer that opened on its own leaves out "Auto-fill" off, and a
// password-only step leaves out a login without one.
async function uiLogins(rec) {
  const { state, logins } = await loginsForPage(rec.sender);
  return {
    state,
    logins: logins.filter(l => (rec.explicit || l.autofill !== false) && (rec.username || l.hasPassword !== false)),
  };
}

async function uiHello(sender, token) {
  const rec = await uiRecord(token);
  if (!rec || !isFrameOf(sender, rec)) return {};
  await chrome.storage.session.set({ [uiKey(token)]: { ...rec, frame: sender.documentId } });
  // `shown`: kept here, not told: what a click on what's drawn is about.
  const { shown, ...data } = await UI_KINDS[rec.kind].data(rec);
  // Each drawing numbered: a new one when what's told or kept changes. A click
  // sends back its drawing's number, and an older one does nothing (`stale`).
  // (Only its hash is kept: the drawing holds names and usernames.)
  const sig = await sha256(JSON.stringify([data, shown ?? null]));
  // (Numbered one at a time; only this step, so a slow answer holds up none.)
  const draw = await navigator.locks.request(`ui-draw:${token}`, async () => {
    const now = await uiRecord(token);
    if (!now) return null;
    const next = now.sig === sig ? now.draw : (now.draw || 0) + 1;
    // (Locked while it was being worked out: what it was about isn't kept.)
    const keep = shown && (await VaultLock.state()) === 'unlocked';
    await chrome.storage.session.set({ [uiKey(token)]: { ...now, frame: sender.documentId, ...(keep ? { shown } : {}), sig, draw: next } });
    return next;
  });
  return draw === null ? {} : { kind: rec.kind, host: rec.host, draw, ...data };
}

// The save offer that frame shows (background.js pendingLoginOffer).
// With none: `gone` says whether it was saved already or ran out of time.
async function uiOffer(rec) {
  const offer = await pendingLoginOffer(rec.sender);
  const state = await VaultLock.state();
  if (offer && !offer.waiting) return { state, offer };
  const key = savedKey(rec.sender.tab.id);
  const saved = (await chrome.storage.session.get(key))[key];
  return { state, offer: null, gone: saved ? 'saved' : 'expired' };
}
const savedKey = tabId => `savedCapture:${tabId}`;

// What the save offer's buttons ask. `capture`: the sign-in it showed;
// `shown`: what it said it would do ({ kind, name, username, effects }),
// checked where it's written. Anything but
// dismissing is a click checked like a fill's.
async function uiSave(sender, { token, capture, choice, target, name, shown, at, draw }) {
  const rec = await uiOfFrame(sender, token);
  if (!rec || rec.kind !== 'save' || typeof capture !== 'string' || !['save', 'new', 'never', 'dismiss'].includes(choice)) return { ok: false };
  if (choice !== 'dismiss') {
    if (draw !== rec.draw) return { changed: true };
    const no = await clickRefusal(rec, token, at);
    if (no) return no;
  }
  const cleaned = typeof name === 'string' ? sanitizeTitle(name).slice(0, 60) || undefined : undefined;
  const result = await resolvePendingLogin(rec.sender, capture, choice, typeof target === 'string' ? target : undefined, cleaned,
    shown || {}).catch(() => ({ ok: false }));
  // Something it didn't say it would write: nothing written, drawn again.
  if (result?.changed) return { changed: true };
  if (result?.ok && (choice === 'save' || choice === 'new')) await saveOfferUsed(capture);
  // The page is told only whether it was saved.
  await tellContent(rec, { action: 'otpilotUiDone', token, ok: !!result?.ok, saved: choice === 'save' || choice === 'new' });
  return { ok: !!result?.ok };
}

// ── Save offers shown ────────────────────────────────────────────────────
// Offers per tab and site (registrable domain) are limited in time; one the
// user saves gives its place back.
const SAVE_BUDGET = 5;
const SAVE_WINDOW = 10 * 60 * 1000;
const saveBudget = step => navigator.locks.request('otpilot-save-budget', async () => {
  const { saveOffers = [] } = await chrome.storage.session.get('saveOffers');
  const recent = saveOffers.filter(o => Date.now() - o.at < SAVE_WINDOW);
  const [next, result] = step(recent);
  await chrome.storage.session.set({ saveOffers: next });
  return result;
});
const saveOfferAllowed = (capture, host, tabId) => saveBudget(recent => {
  const site = EmailCodes.registrableDomain(host);
  if (recent.some(o => o.capture === capture)) return [recent, true];
  if (recent.filter(o => o.tabId === tabId && o.site === site).length >= SAVE_BUDGET) return [recent, false];
  return [[...recent, { capture, site, tabId, at: Date.now() }], true];
});
const saveOfferUsed = capture => saveBudget(recent => [recent.filter(o => o.capture !== capture)]);

// What the page's content script is told: that there is something to show.
async function pendingLoginNotice(sender) {
  const offer = await pendingLoginOffer(sender);
  if (!offer) return null;
  if (offer.waiting) return { waiting: true };
  return (await saveOfferAllowed(offer.id, offer.host, sender.tab.id)) ? { show: true } : null;
}

// The record a message of its bound frame is about, or null.
async function uiOfFrame(sender, token) {
  const rec = await uiRecord(token);
  return rec && rec.frame && rec.frame === sender.documentId && isFrameOf(sender, rec) ? rec : null;
}

async function uiSize(sender, { token, height }) {
  const rec = await uiOfFrame(sender, token);
  if (!rec || !Number.isFinite(height)) return;
  await tellContent(rec, { action: 'otpilotUiSize', token, height: Math.min(600, Math.max(30, Math.ceil(height))) });
}

// A click in the frame: the page that opened it draws two frames, so what
// covers the offer by now is known to the frame before it asks to fill.
async function uiSettle(sender, { token }) {
  const rec = await uiOfFrame(sender, token);
  if (rec) await tellContent(rec, { action: 'otpilotUiSettle', token });
}

// Why a click made at `at` (Date.now(): what changes after it doesn't count)
// doesn't count here, or null: the page that opened the frame is asked whether
// it shows it as drawn. (In a sign-in frame a click delivers nothing: see
// askFrame.)
async function clickRefusal(rec, token, at) {
  if (!Number.isFinite(at) || Date.now() - at > FILL_GRANT_TTL || at > Date.now() + 1000) return { late: true };
  const check = await tellContent(rec, { action: 'otpilotUiCheck', token, at });
  return check?.ok ? null : check || { covered: true };
}
const inSubframe = rec => rec.sender.frameId !== 0;

// A button of the frame's views (frameViews.js).
async function uiAct(sender, msg) {
  const rec = await uiOfFrame(sender, msg.token);
  // "Unlock OTPilot", in any locked frame: a click like the others.
  let act = rec && (msg.act === 'unlock' ? { run: () => (inSubframe(rec) ? askFrame(rec, msg.token) : askUnlock(rec, msg.token)) }
    : UI_KINDS[rec.kind].acts?.[msg.act]);
  if (!act) return { ok: false };
  // In a sign-in frame nothing is delivered from the card: confirmed in OTPilot.
  if (inSubframe(rec) && msg.act === 'answer') act = { run: () => askFrame(rec, msg.token, { pick: msg.id }) };
  if (inSubframe(rec) && msg.act === 'use') {
    if (typeof msg.value !== 'string' || !msg.value || msg.value.length > 128) return { ok: false };
    act = { run: () => askFrame(rec, msg.token, { value: msg.value }) };
  }
  if (msg.draw !== rec.draw) return { changed: true };
  const no = await clickRefusal(rec, msg.token, msg.at);
  if (no) return no;
  return act.run(rec, msg);
}
// What the page's content script does with the answer.
const tellDone = (rec, token, msg) => tellContent(rec, { action: 'otpilotUiDone', token, ...msg });

// ── 2FA codes ────────────────────────────────────────────────────────────
// The page's content script never gets a secret: the code is computed here,
// for one account the page's user may use there.
async function codeAccountsFor(sender) {
  const host = formSender(sender)?.host;
  if (!host) return [];
  const { accounts } = await accountsForContent();
  return accounts.filter(a => hasCode(a) && accountMatchesHostname(a, host));
}
// Plain http only on this machine: a code there would travel in the clear.
const codeSafe = sender => ownOrigin(sender) && autoSecure(sender);

async function accountById(id) {
  const { locked, accounts } = await accountsForContent();
  return (!locked && accounts.find(a => a._id === id && a.secret)) || null;
}
async function codeOf(account) {
  try { return { ok: true, code: await generateTOTP(account.secret), autoLogin: account.autoLogin !== false }; }
  catch { return { ok: false, msg: 'This login\'s 2FA secret isn\'t valid' }; }
}

// `mode` 'auto': no click, so only the one account of the page that fills on
// its own, with that setting on. 'popup' (Fill Page, clicked there): the
// account chosen there, with the permission the popup asked for: one use, that
// document.
async function codeFor(sender, { id, mode }) {
  if (!sender.tab || !codeSafe(sender)) return { ok: false, insecure: true };
  if ((await VaultLock.state()) !== 'unlocked') return { ok: false, msg: 'OTPilot is locked' };
  let account = null;
  if (mode === 'auto') {
    const own = (await codeAccountsFor(sender)).filter(a => a.autofill !== false);
    const { autoFillCodes } = await chrome.storage.local.get('autoFillCodes');
    if (autoFillCodes !== false && own.length === 1 && (!id || own[0]._id === id)
        && Vault.loginCoversHost(own[0].urls, senderHost(sender))) account = own[0];
  } else if (mode === 'popup' && (await takeCodeGrant(sender, id))) account = await accountById(id);
  if (!account) return { ok: false, msg: 'No account configured for this URL' };
  return { ...(await codeOf(account)), id: account._id };
}
const codeGrantKey = tabId => `codeGrant:${tabId}`;
function takeCodeGrant(sender, id) {
  const key = codeGrantKey(sender.tab.id);
  return navigator.locks.request(key, async () => {
    const grant = (await chrome.storage.session.get(key))[key];
    if (!grant || grant.id !== id || grant.documentId !== sender.documentId || Date.now() - grant.at > FILL_GRANT_TTL) return false;
    await chrome.storage.session.remove(key);
    return true;
  });
}

async function codesData(rec) {
  const state = await VaultLock.state();
  const matching = (await codeAccountsFor(rec.sender)).filter(a => a.autofill !== false);
  const host = securePage(rec.sender) ? senderHost(rec.sender) : null;
  return {
    state, auto: rec.args?.auto === true,
    accounts: matching.map(a => ({
      id: a._id ?? a.id, name: a.name || '', email: a.email || '', auto: !!host && Vault.loginCoversHost(a.urls, host),
    })),
  };
}
// The account of a row, if it's still one of the page's.
const rowAccount = async (rec, id) => ((await codeAccountsFor(rec.sender)).some(a => a._id === id) ? accountById(id) : null);
const codeActs = {
  fill: {
    run: async (rec, { token, id }) => {
      const account = await rowAccount(rec, id);
      if (!account) return { changed: true };
      if (!codeSafe(rec.sender)) return { ok: false, insecure: true };
      const res = await codeOf(account);
      await VaultLock.touch();
      await tellDone(rec, token, { act: 'fill', ...res });
      return { ok: res.ok };
    },
  },
  // Copied by the frame: the page never sees it.
  copy: {
    run: async (rec, { id }) => {
      const account = await rowAccount(rec, id);
      return account ? codeOf(account) : { changed: true };
    },
  },
};

// ── A 2FA code found on a page ───────────────────────────────────────────
// `args` is the name and e-mail the page showed; the secret stays with its
// content script until the click. The logins it could join are named only in
// the frame.
async function suggestData(rec) {
  const state = await VaultLock.state();
  const { name = '', email = '' } = rec.args || {};
  return { state, name, candidates: state === 'unlocked' ? await attachCandidates(rec.sender, email) : [] };
}
// Whether the secret is already saved: compared with this site's accounts only.
async function hasSecret(sender, secret) {
  if (typeof secret !== 'string' || !secret || (await VaultLock.state()) !== 'unlocked') return false;
  return (await codeAccountsFor(sender)).some(a => a.secret === secret);
}
const suggestActs = {
  add: {
    run: async (rec, { token, attachTo }) => {
      const { name = '', email = '' } = rec.args || {};
      const secret = String((await tellDone(rec, token, { act: 'secret' }))?.secret || '');
      if (!secret) return { ok: false };
      const res = await addPageAccount(rec.sender, {
        account: { name, secret, email }, ...(typeof attachTo === 'string' ? { attachTo } : {}),
      });
      if (!res?.ok) return { ok: false };
      await tellDone(rec, token, { act: 'added', attached: !!res.attached });
      const code = (await codeOf({ secret })).code || '';
      return {
        ok: true, code, shown: res.attached ? res.name || name : name,
        ...(res.duplicate ? { duplicate: true } : {}), ...(res.siteNotSaved ? { siteNotSaved: rec.host } : {}),
      };
    },
  },
};

// What each kind of frame draws, and what its buttons do.
const UI_KINDS = {
  offer: { frames: true, data: rec => uiLogins(rec) },
  dropdown: { frames: true, data: rec => uiLogins(rec) },
  save: { data: rec => uiOffer(rec) },
  codes: { data: rec => codesData(rec), acts: codeActs },
  suggest: { data: rec => suggestData(rec), acts: suggestActs },
  // An API key the page shows: the script keeps the key; the choice made in
  // the frame goes to it, and its answer back.
  apikey: {
    data: async rec => ({
      ...(await apiKeyContext(rec.sender, rec.args?.hash)), name: rec.args?.name || '', mask: rec.args?.mask || '',
      shown: await apiKeyDrawn(rec.sender),
    }),
    acts: {
      save: {
        // The content script saves it; what may be replaced or linked is set
        // here, as drawn.
        run: async (rec, { token, name, linkTo, replace }) => {
          const drawn = rec.shown || {};
          const old = replace ? drawn.replace?.[replace] : null;
          if (replace && !old) return { ok: false, replace: true };
          await chrome.storage.session.set({ [apiKeyAllowedKey(rec.sender.tab.id)]: {
            documentId: rec.sender.documentId, at: Date.now(),
            ...(old ? { replace: { id: replace, state: old.state } } : {}),
            ...(linkTo && drawn.link?.[linkTo] ? { link: { id: linkTo, ...drawn.link[linkTo] } } : {}),
          } });
          return (await tellDone(rec, token, { act: 'apiSave', name, linkTo, replace })) || { ok: false };
        },
      },
      never: {
        run: async (rec, { token }) => {
          await apiKeyNeverSave(rec.sender);
          await tellDone(rec, token, { act: 'apiNever' });
          return { ok: true };
        },
      },
    },
  },
  // A security question's answer: which logins match is named only in the
  // frame; `args.texts` is what the page says its question is.
  answer: {
    frames: true,
    data: async rec => {
      const { state, logins } = await questionLogins(rec.sender, rec.args?.texts);
      return {
        state, logins: logins.map(({ id, name, username }) => ({ id, name, ...(username === undefined ? {} : { username }) })),
        shown: Object.fromEntries(logins.filter(l => l.field).map(l => [l.id, l.field])),
      };
    },
    // (The question's field is the one of the card as opened, never the frame's word.)
    acts: { answer: { run: async (rec, { token, id }) => answerWith(rec, token, id, rec.shown?.[id]) } },
  },
  // A generated password: made in the frame, written into the page on a click.
  generate: {
    frames: true,
    data: () => ({}),
    acts: {
      use: {
        run: async (rec, { token, value }) => {
          if (typeof value !== 'string' || !value || value.length > 128) return { ok: false };
          await tellDone(rec, token, { act: 'use', value });
          return { ok: true };
        },
      },
    },
  },
  // The code stays with the page's content script: only the click is told.
  email: { data: () => ({}), acts: { fill: { run: async (rec, { token }) => { await tellDone(rec, token, { act: 'emailFill' }); return { ok: true }; } } } },
};

// The saved answer `field` of a login into the page's question — if the page
// still asks that one. Otherwise the card is drawn again for the question as
// it is now, and waits for another click.
async function answerWith(rec, token, id, field) {
  const { texts } = (await tellDone(rec, token, { act: 'texts' })) || {};
  const res = await fillAnswer(rec.sender, id, texts, field);
  if (res.changed) {
    const now = await uiRecord(token);
    if (now) await chrome.storage.session.set({ [uiKey(token)]: { ...now, args: { ...now.args, texts: cleanTexts(texts) } } });
    return { changed: true };
  }
  await tellDone(rec, token, { act: 'answer', ...res });
  return { ok: res.ok };
}

// A click in the frame on a login, checked by the frame: re-checked here that
// it still covers the page, then the page that opened the frame is told to
// fill it — if it shows the frame as drawn — with permission to get that one
// login's password once.
async function uiPick(sender, { token, id, at, name, username, draw }) {
  const rec = await uiOfFrame(sender, token);
  if (!rec || typeof id !== 'string') return { ok: false };
  if (draw !== rec.draw) return { changed: true };
  const login = (await uiLogins(rec)).logins.find(l => l.id === id);
  // Not what the row said any more (edited, synced, gone): picked again.
  if (!login || login.name !== name || login.username !== username) return { changed: true };
  const no = await clickRefusal(rec, token, at);
  if (no) return no;
  if (inSubframe(rec)) return askFrame(rec, token, { pick: id });
  await allowFill(rec.sender.tab.id, id, rec.sender.documentId, username);
  const res = await tellContent(rec, { action: 'otpilotUiPick', token, id, at, autoLogin: login.autoLogin !== false });
  if (!res?.ok) await chrome.storage.session.remove(fillGrantKey(rec.sender.tab.id));
  return res || { ok: false };
}

// The frame's ✕ or Escape, or the content script taking it down.
async function uiClose(sender, { token, dismissed }) {
  const rec = await uiRecord(token);
  if (!rec) return;
  const fromFrame = isFrameOf(sender, rec) && rec.frame === sender.documentId;
  const fromOwner = sender.tab?.id === rec.sender.tab.id && sender.documentId === rec.sender.documentId;
  if (!fromFrame && !fromOwner) return;
  await chrome.storage.session.remove(uiKey(token));
  await dropIntent(token); // what waited for this card goes with it
  if (fromFrame) await tellContent(rec, { action: 'otpilotUiClosed', token, dismissed: dismissed === true });
}

// One fill of one login in one tab, for a few seconds. `documentId`: only
// that document (none: the popup's Fill Page, whichever frame takes it).
// `username`: the one the clicked row showed, the only one it may fill.
const allowFill = (tabId, id, documentId, username) => chrome.storage.session.set({
  [fillGrantKey(tabId)]: { id, at: Date.now(), ...(documentId ? { documentId } : {}), ...(username !== undefined ? { username } : {}) },
});
async function takeFillGrant(sender, id) {
  if (!sender.tab) return null;
  const key = fillGrantKey(sender.tab.id);
  return navigator.locks.request(key, async () => {
    const grant = (await chrome.storage.session.get(key))[key];
    if (!grant || grant.id !== id || Date.now() - grant.at > FILL_GRANT_TTL
        || (grant.documentId && grant.documentId !== sender.documentId)) return null;
    await chrome.storage.session.remove(key);
    return grant;
  });
}

// Records live until their frame closes, the next page's replaces them or the
// tab goes: an offer can sit on a page for hours.
async function forget(which) {
  const all = await chrome.storage.session.get(null);
  const gone = Object.keys(all).filter(k => k.startsWith('ui:') && which(all[k]));
  await chrome.storage.session.remove(gone);
  for (const key of gone) await dropIntent(key.slice(3));
}
// ── Unlocking from a page ────────────────────────────────────────────────
// The master password is only ever typed in OTPilot's own popup or window. A
// click in a locked frame keeps one request ({ frame, tab, document, site,
// login }, two minutes, the last one wins) and opens it there; unlocked in
// it, the request is used once: everything is checked again and the frame is
// told to go on with what the user asked, by its usual path.
const UNLOCK_INTENT = 'unlockIntent';
const INTENT_TTL = 2 * 60 * 1000;
const goKey = token => `unlockGo:${token}`;

async function intentNow() {
  const intent = (await chrome.storage.session.get(UNLOCK_INTENT))[UNLOCK_INTENT];
  if (intent && Date.now() - intent.at < INTENT_TTL) return intent;
  if (intent) await chrome.storage.session.remove(UNLOCK_INTENT);
  return null;
}
// It goes when its card does, when its time is up and when the vault locks.
async function dropIntent(token) {
  const intent = (await chrome.storage.session.get(UNLOCK_INTENT))[UNLOCK_INTENT];
  if (intent?.token === token) await chrome.storage.session.remove(UNLOCK_INTENT);
}
const INTENT_ALARM = 'otpilot-unlock-expiry';
const keepIntent = async intent => {
  await chrome.storage.session.set({ [UNLOCK_INTENT]: intent });
  chrome.alarms.create(INTENT_ALARM, { when: intent.at + INTENT_TTL });
};
chrome.alarms.onAlarm.addListener(alarm => { if (alarm.name === INTENT_ALARM) intentNow(); });
chrome.storage.onChanged.addListener((changes, area) => {
  const key = changes.vaultKeyUnlocked;
  if (area === 'session' && key?.oldValue !== undefined && key.newValue === undefined) {
    chrome.storage.session.remove(UNLOCK_INTENT);
    forgetDrawn();
  }
});
// On lock, what each card's record holds of its drawing goes (the number
// stays: the next drawing takes a new one).
async function forgetDrawn() {
  const keys = Object.keys(await chrome.storage.session.get(null)).filter(k => k.startsWith('ui:'));
  await Promise.all(keys.map(key => navigator.locks.request(`ui-draw:${key.slice(3)}`, async () => {
    const rec = (await chrome.storage.session.get(key))[key];
    if (!rec || (rec.shown === undefined && rec.sig === undefined)) return;
    const { shown, sig, ...rest } = rec;
    await chrome.storage.session.set({ [key]: rest });
  })));
}
const originOf = url => { try { return new URL(url).origin; } catch { return null; } };

// What the window says will happen, by the kind of frame. The password is
// asked for under this text, so nothing of the page's goes into it: the site
// is the browser's, names are the vault's, cut short.
const vaultName = name => sanitizeTitle(name).slice(0, 60);
async function unlockWhat(rec) {
  if (rec.kind === 'offer' || rec.kind === 'dropdown') {
    const { logins } = await uiLogins(rec);
    return logins.length === 1
      ? { then: `sign in with ${vaultName(logins[0].name)}`, signIn: true, login: { id: logins[0].id, name: logins[0].name } }
      : { then: 'pick the login to sign in with', signIn: true };
  }
  if (rec.kind === 'codes') {
    const account = oneCode(await codesData(rec));
    return account
      ? { then: `fill the 2FA code of ${vaultName(account.name)}`, account: { id: account.id, name: account.name } }
      : { then: 'pick your 2FA code' };
  }
  return { then: { save: 'save your login', suggest: 'add a 2FA code', apikey: 'save your API key', answer: 'fill your answer' }[rec.kind] || 'go on' };
}
// The one account whose code fills on its own, or nothing.
const oneCode = ({ auto, accounts }) => (auto && accounts.length === 1 && accounts[0].auto ? accounts[0] : null);

async function askUnlock(rec, token) {
  const tab = await chrome.tabs.get(rec.sender.tab.id).catch(() => null);
  if (!tab) return { ok: false };
  const what = await unlockWhat(rec);
  await chrome.storage.session.remove(goKey(token));
  await keepIntent({ id: crypto.randomUUID(), token, tabId: tab.id, origin: originOf(tab.url), host: rec.host, ...what, at: Date.now() });
  await openUnlock(tab.windowId);
  tellUnlockWindow();
  return { ok: true };
}

// The popup, or (where it can't be opened) one window of OTPilot's.
const UNLOCK_PAGE = 'popup.html?view=unlock';
async function openUnlock(windowId) {
  try {
    await chrome.action.openPopup(windowId != null ? { windowId } : undefined);
    return;
  } catch { /* a window instead */ }
  // (It can fail with the popup up all the same: then that one is used.)
  if ((await chrome.runtime.getContexts({ contextTypes: ['POPUP'] })).length) return;
  const { unlockWindow } = await chrome.storage.session.get('unlockWindow');
  if (unlockWindow && await chrome.windows.update(unlockWindow, { focused: true }).then(() => true, () => false)) return;
  const win = await chrome.windows.create({ url: chrome.runtime.getURL(`${UNLOCK_PAGE}&window=1`), type: 'popup', width: 620, height: 640, focused: true });
  await chrome.storage.session.set({ unlockWindow: win.id });
}

// ── A sign-in frame: confirmed in OTPilot ────────────────────────────────
// A card in a same-site frame delivers nothing: the window names the page, the
// frame (the browser's hosts) and the vault's login, and the confirmation
// there fills that document of that frame, once.
async function frameChoices(rec) {
  const { logins } = rec.kind === 'answer' ? await questionLogins(rec.sender, rec.args?.texts)
    : rec.kind === 'generate' ? { logins: [] } : await uiLogins(rec);
  return logins.map(l => ({
    id: l.id, name: l.name, ...(l.username === undefined ? {} : { username: l.username }),
    ...(l.question ? { question: l.question } : {}), ...(l.field ? { field: l.field } : {}),
  }));
}
// (Right away: a page still loading doesn't hold the click.)
const topDocument = async tabId => (await chrome.scripting.executeScript({ target: { tabId }, func: () => true, injectImmediately: true })
  .catch(() => []))[0]?.documentId;

async function askFrame(rec, token, { pick, value } = {}) {
  const choices = await frameChoices(rec);
  // No login to name: a plain unlock, which only draws the card again.
  if (rec.kind !== 'generate' && !choices.length) return askUnlock(rec, token);
  const tab = await chrome.tabs.get(rec.sender.tab.id).catch(() => null);
  const top = tab && await topDocument(tab.id);
  if (!top) return { ok: false };
  const action = rec.kind === 'generate' ? 'generate' : rec.kind === 'answer' ? 'answer' : 'login';
  await keepIntent({
    id: crypto.randomUUID(), token, tabId: tab.id, top, origin: originOf(tab.url), at: Date.now(),
    frame: true, action, host: new URL(tab.url).hostname, frameHost: rec.host, choices,
    ...(pick ? { pick } : {}), ...(value ? { value } : {}),
  });
  await openUnlock(tab.windowId);
  tellUnlockWindow();
  return { ok: true };
}

// The confirmed request, over that frame as it is now.
async function fillFrame(intent, rec, pick) {
  if (intent.action === 'generate') {
    return (await UI_KINDS.generate.acts.use.run(rec, { token: intent.token, value: intent.value })).ok;
  }
  const named = intent.choices.find(c => c.id === pick);
  const now = (await frameChoices(rec)).find(c => c.id === pick);
  if (!named || !now || now.name !== named.name || (named.username !== undefined && now.username !== named.username)) return false;
  if (intent.action === 'answer') {
    const res = await answerWith(rec, intent.token, pick, named.field);
    return res.changed ? 'question' : res.ok;
  }
  const login = (await uiLogins(rec)).logins.find(l => l.id === pick);
  await allowFill(rec.sender.tab.id, pick, rec.sender.documentId, now.username);
  const res = await tellContent(rec, { action: 'otpilotUiPick', token: intent.token, id: pick, confirmed: true, autoLogin: login.autoLogin !== false });
  if (!res?.ok) await chrome.storage.session.remove(fillGrantKey(rec.sender.tab.id));
  return !!res?.ok;
}

// A window already open shows what waits now.
const tellUnlockWindow = () => chrome.runtime.sendMessage({ action: 'unlockAsked' }).catch(() => {});

// The frame's ✕ or Escape: what it asked to unlock for is dropped.
async function uiRetire(sender, { token }) {
  if (!(await uiOfFrame(sender, token)) || (await intentNow())?.token !== token) return;
  await chrome.storage.session.remove(UNLOCK_INTENT);
  tellUnlockWindow();
}

// For the popup: what waits for an unlock, for the tab it's over (`tabId`),
// or for its own window.
async function unlockPending({ tabId, ownWindow }) {
  const intent = await intentNow();
  if (!intent || (!ownWindow && intent.tabId !== tabId)) return {};
  if (!intent.frame) return { id: intent.id, host: intent.host, then: intent.then, signIn: intent.signIn === true };
  // (As they are now: unlocked since, the usernames show.)
  const rec = await uiRecord(intent.token);
  const now = rec ? await frameChoices(rec) : [];
  // Asked while locked, the question's field shows only now: kept, as what the
  // window shows.
  await navigator.locks.request(UNLOCK_INTENT, async () => {
    const pending = await intentNow();
    if (pending?.id !== intent.id) return;
    const choices = pending.choices.map(c => {
      const field = c.field || now.find(n => n.id === c.id)?.field;
      return field ? { ...c, field } : c;
    });
    await chrome.storage.session.set({ [UNLOCK_INTENT]: { ...pending, choices } });
  });
  const choices = intent.choices.filter(c => now.some(n => n.id === c.id && n.name === c.name))
    .map(c => now.find(n => n.id === c.id))
    .map(c => ({
      id: c.id, name: vaultName(c.name), username: vaultName(c.username || ''),
      ...(c.question ? { question: sanitizeTitle(c.question).slice(0, 100) } : {}),
    }));
  return {
    id: intent.id, host: intent.host, frameHost: intent.frameHost, frame: true, action: intent.action,
    choices, pick: intent.pick, signIn: intent.action === 'login',
  };
}

async function focusTab(tab) {
  await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
  await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
}
// Cancelled on OTPilot's confirmation screen.
async function unlockCancel(id) {
  if ((await intentNow())?.id === id) await chrome.storage.session.remove(UNLOCK_INTENT);
}

// Unlocked, with the request on screen. `gone`: used, dropped or replaced by
// another meanwhile.
async function unlockContinue(id, pick) {
  const intent = await navigator.locks.request(UNLOCK_INTENT, async () => {
    const pending = (await chrome.storage.session.get(UNLOCK_INTENT))[UNLOCK_INTENT];
    if (!pending || pending.id !== id) return null;
    await chrome.storage.session.remove(UNLOCK_INTENT); // once
    await chrome.storage.session.set({ unlockUsed: id });
    return pending;
  });
  if (!intent) {
    const { unlockUsed } = await chrome.storage.session.get('unlockUsed');
    return { ok: false, used: unlockUsed === id };
  }
  if (Date.now() - intent.at >= INTENT_TTL || (await VaultLock.state()) !== 'unlocked') return { ok: false };
  // The same site in the same tab, the same document still showing that frame,
  // and the same login or account.
  const tab = await chrome.tabs.get(intent.tabId).catch(() => null);
  const rec = await uiRecord(intent.token);
  if (!tab || !rec || originOf(tab.url) !== intent.origin) return { ok: false };
  if (!(await tellContent(rec, { action: 'otpilotUiThere', token: intent.token }))?.there) return { ok: false };
  if (intent.frame) {
    // The same document above, too.
    if ((await topDocument(tab.id)) !== intent.top) return { ok: false };
    const filled = await fillFrame(intent, rec, pick);
    if (filled !== true) return { ok: false, ...(filled === 'question' ? { why: 'question' } : {}) };
    await focusTab(tab);
    return { ok: true };
  }
  if (intent.login && !(await uiLogins(rec)).logins.some(l => l.id === intent.login.id && l.name === intent.login.name)) return { ok: false };
  let go = intent.login?.id || true;
  if (intent.account) {
    const now = oneCode(await codesData(rec));
    // (The locked list may not say ids.)
    if (!now || now.name !== intent.account.name || (intent.account.id && now.id !== intent.account.id)) return { ok: false };
    go = now.id;
  }
  await focusTab(tab);
  await chrome.storage.session.set({ [goKey(intent.token)]: go });
  return { ok: true };
}

// The frame goes on, once.
async function uiContinue(sender, { token }) {
  if (!(await uiOfFrame(sender, token))) return { ok: false };
  const go = (await chrome.storage.session.get(goKey(token)))[goKey(token)];
  if (!go) return { ok: false };
  await chrome.storage.session.remove(goKey(token));
  return { ok: true, ...(typeof go === 'string' ? { id: go } : {}) };
}

chrome.tabs.onRemoved.addListener(async tabId => {
  if ((await intentNow())?.tabId === tabId) await chrome.storage.session.remove(UNLOCK_INTENT);
  await forget(r => r.sender.tab.id === tabId);
  await chrome.storage.session.remove([fillGrantKey(tabId), codeGrantKey(tabId)]);
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const run = {
    uiOpen: () => uiOpen(sender, msg),
    uiHello: () => uiHello(sender, msg.token),
    uiSize: () => uiSize(sender, msg),
    uiSettle: () => uiSettle(sender, msg),
    uiPick: () => uiPick(sender, msg),
    uiAct: () => uiAct(sender, msg),
    vaultCode: () => codeFor(sender, msg),
    vaultHasSecret: async () => ({ has: await hasSecret(sender, msg.secret) }),
    vaultAllowCode: async () => {
      if (!fromExtensionPage(sender) || !Number.isInteger(msg.tabId) || typeof msg.id !== 'string') return { ok: false };
      // The tab's page as it is now.
      const [page] = await chrome.scripting.executeScript({ target: { tabId: msg.tabId }, func: () => true }).catch(() => []);
      if (!page?.documentId) return { ok: false };
      await chrome.storage.session.set({ [codeGrantKey(msg.tabId)]: { id: msg.id, at: Date.now(), documentId: page.documentId } });
      return { ok: true };
    },
    uiSave: () => uiSave(sender, msg),
    uiClose: () => uiClose(sender, msg),
    uiContinue: () => uiContinue(sender, msg),
    uiRetire: () => uiRetire(sender, msg),
    // The popup's.
    unlockPending: async () => (fromExtensionPage(sender) ? unlockPending(msg) : {}),
    unlockContinue: async () => (fromExtensionPage(sender) ? unlockContinue(msg.id, msg.pick) : { ok: false }),
    unlockCancel: async () => (fromExtensionPage(sender) ? unlockCancel(msg.id) : { ok: false }),
    // The popup's Fill Page, before it asks the page to fill that login.
    vaultAllowFill: async () => {
      if (!fromExtensionPage(sender) || !Number.isInteger(msg.tabId) || typeof msg.id !== 'string') return { ok: false };
      await allowFill(msg.tabId, msg.id);
      return { ok: true };
    },
  }[msg?.action];
  if (!run) return;
  run().then(res => sendResponse(res ?? {}), () => sendResponse({}));
  return true;
});
