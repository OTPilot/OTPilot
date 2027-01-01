'use strict';

// 2.1 OTPilot for AI agents (docs/agents/plan.md). An agent is an OTPilot MCP
// server on the user's computer, with its own ECDH P-256 key; it never uses
// the extension. Here the user approves it (after checking its verification
// code) and lets it use some items: per agent and item, a copy projected to
// the allowed scope, encrypted under a fresh key wrapped to the agent's
// public key (keys.js, the same ECIES as team shares). The server only sees
// ciphertext; expiry, "ask every time" and revocation are enforced there.
//
// Trust: a public key is only encrypted to once the user checked its code on
// this device (`agentPins`), and only what the user allowed on this device is
// ever encrypted to it (`agentsApproved`: item + scope): a compromised server
// can't widen a grant (2FA → sign-in) or add an item by editing its list.
// Another device that didn't pin an agent or approve a grant leaves those
// copies alone (the device that did keeps them current), and says so: the
// user can adopt such a grant here (`adopt`), after checking the agent's
// code, which records exactly the scope the server lists — never wider —
// once they confirmed it.
//
// Items shared with the user (a teammate's share, `sr:<shareId>`, or a team
// collection's item, `cr:<cid>:<id>`) can be given to an agent too: a viewer
// can already read them. Their copy follows the shared item, and goes once
// the user loses access to it (`from` in `agentsApproved`).
//
// Needs vault.js, vaultCrypto.js, vaultStore.js, vaultKeys.js, keys.js,
// cloudSync.js, vaultShares.js (project()).
const Agents = (() => {
  const local = chrome.storage.local;
  const PINS = 'agentPins';           // { [agentId]: { key, code } } keys checked on this device
  const PUBLISHED = 'agentsPublished'; // { [agentId:itemId]: fingerprint } what this device last uploaded
  const APPROVED = 'agentsApproved';   // { [agentId:itemId]: scope (+ from) } what the user allowed on this device

  // ── Verification code ──────────────────────────────────────────────────
  // First 40 bits of SHA-256 over the raw public key, base32, XXXX-XXXX.
  // Mirrored in web/src/lib/agentCode.ts and mcp/src/code.ts (same vector).
  const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  async function code(publicKeyB64) {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', VaultCrypto.b64d(publicKeyB64)));
    let bits = 0, value = 0, out = '';
    for (const b of hash.subarray(0, 5)) {
      value = (value << 8) | b;
      bits += 8;
      while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
    }
    return `${out.slice(0, 4)}-${out.slice(4)}`;
  }

  // ── API ────────────────────────────────────────────────────────────────
  // `account`: the sign-in a pass started for; its requests are its own.
  async function ok(path, opts, account) {
    const res = await CloudSync.api(path, account ? { ...opts, asUser: account } : opts);
    const body = await res.json().catch(() => null);
    if (!res.ok) throw Object.assign(new Error(body?.error || `agents ${res.status}`), { status: res.status, body });
    return body;
  }

  const pins = async () => (await local.get(PINS))[PINS] || {};
  // The popup and the background both write these maps: every
  // read-modify-write takes one lock, so neither drops the other's entry.
  const locked = fn => navigator.locks.request('otpilot-agents', fn);

  function setPin(id, pin) {
    return locked(async () => {
      const all = await pins();
      if (pin) all[id] = pin; else delete all[id];
      await local.set({ [PINS]: all });
    });
  }

  // What this device last uploaded for a grant: { fp, revision }, or a bare fingerprint (older versions).
  const fpOf = r => (typeof r === 'string' ? r : r?.fp);
  async function published() { return (await local.get(PUBLISHED))[PUBLISHED] || {}; }
  async function approved() { return (await local.get(APPROVED))[APPROVED] || {}; }
  function noteApproved(key, scope) {
    return locked(async () => {
      const all = await approved();
      if (scope) all[key] = scope; else delete all[key];
      await local.set({ [APPROVED]: all });
    });
  }
  const scopeKey = s => JSON.stringify({ kind: s?.kind, parts: [...(s?.parts || [])].sort(), sso: [...(s?.sso || [])].sort() });
  const sameScope = (a, b) => scopeKey(a) === scopeKey(b);
  // The scope the user approved on this device for this agent and item (null
  // when nothing was approved here): the server's list is never permission.
  async function approvedScope(agentId, itemId) {
    return (await approved())[`${agentId}:${itemId}`] || null;
  }
  function notePublished(entries) {
    return locked(async () => {
      const all = await published();
      for (const [k, fp] of entries) { if (fp) all[k] = fp; else delete all[k]; }
      await local.set({ [PUBLISHED]: all });
    });
  }

  // Everything the Agents view shows, each agent with its code and whether
  // its key was checked on this device (`pinned`; false when the server
  // reports a key other than the pinned one).
  async function list({ signal } = {}) {
    // When it was asked for, comparable between the popup and the background.
    const askedAt = performance.timeOrigin + performance.now();
    const data = await ok('/agents', signal ? { signal } : undefined);
    data.askedAt = askedAt;
    // Agents connected: the background checks for their requests every
    // minute (refreshNotices), not only at the 5-minute poll.
    chrome.storage.local.set({ agentsKnown: (data.agents || []).length > 0 }).catch(() => {});
    const p = await pins();
    for (const a of data.agents) {
      a.code = await code(a.public_key);
      a.pinned = !!p[a.id] && p[a.id].key === a.public_key;
      a.keyChanged = !!p[a.id] && p[a.id].key !== a.public_key;
    }
    return data;
  }

  // Approves a pending agent whose code the user checked (shown from its own
  // key, never from the server's word).
  async function approve(agent) {
    await setPin(agent.id, { key: agent.public_key, code: await code(agent.public_key) });
    await ok(`/agents/${agent.id}/approve`, { method: 'POST' });
  }

  // Trusts an active agent's key on this device (the user compared its code).
  async function pin(agent) {
    await setPin(agent.id, { key: agent.public_key, code: await code(agent.public_key) });
  }

  // One agent's activity, newest first, ten at a time ({ items, more });
  // `before`: the id of the last use already shown.
  function activity(agentId, before = null, { limit = 10, signal } = {}) {
    return ok(`/agents/${agentId}/activity?limit=${limit}${before != null ? `&before=${before}` : ''}`, signal ? { signal } : undefined);
  }

  // Renames an agent (what the user calls it here and in its activity).
  function rename(agentId, name) {
    return ok(`/agents/${agentId}`, { method: 'PATCH', body: JSON.stringify({ name }) });
  }

  // The MCP client an agent last ran in, by its clientInfo name.
  const CLIENTS = {
    'claude-code': 'Claude Code', 'claude-ai': 'Claude', 'claude desktop': 'Claude Desktop',
    'codex-mcp-client': 'Codex', codex: 'Codex', 'cursor-vscode': 'Cursor', cursor: 'Cursor',
    windsurf: 'Windsurf', 'visual studio code': 'VS Code', vscode: 'VS Code', zed: 'Zed', cline: 'Cline', goose: 'Goose',
  };
  function clientLabel(agent) {
    const raw = String(agent?.client || '').trim();
    return raw && Object.hasOwn(CLIENTS, raw.toLowerCase()) ? CLIENTS[raw.toLowerCase()] : raw;
  }

  // What its MCP server runs: "MCP 0.3.4 · Windows" (sent from 0.3.4 on), for support.
  const OS = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };
  function runtimeLabel(agent) {
    const os = String(agent?.platform || '').split(' ')[0];
    return [agent?.mcp_version && `MCP ${agent.mcp_version}`, Object.hasOwn(OS, os) ? OS[os] : os].filter(Boolean).join(' · ');
  }

  // Denies a pending agent or revokes an active one.
  async function remove(agentId) {
    await ok(`/agents/${agentId}`, { method: 'DELETE' });
    await setPin(agentId, null);
    const keep = all => Object.fromEntries(Object.entries(all).filter(([k]) => !k.startsWith(`${agentId}:`)));
    await locked(async () => local.set({ [PUBLISHED]: keep(await published()), [APPROVED]: keep(await approved()) }));
  }

  // ── Scopes ─────────────────────────────────────────────────────────────
  // { kind: '2fa' } the 2FA secret (+ sites); { kind: 'login' } username,
  // password, 2FA and sites; { kind: 'fields', parts: [...] } chosen parts
  // (VaultShares.parts keys). The title always goes.
  // Providers a login may sign in with through browser_login ("Sign in with
  // Google"): the agent then also needs that provider's account allowed.
  const SSO_LABELS = { google: 'Google', github: 'GitHub' };
  const SCOPE_LABELS = { '2fa': '2FA code only', login: 'Username, password, 2FA & sites', fields: 'Chosen fields' };

  function partsOf(scope, item) {
    if (scope.kind === '2fa') return ['totp', 'urls'];
    if (scope.kind === 'login') {
      const base = ['f:username', 'f:password', 'totp', 'urls'];
      if (!item) return base;
      const rcKeys = (item.fields || []).filter(f => Vault.isRecoveryCode(f) && String(f.value ?? '') !== '').map(f => `f:${f.id}`);
      return [...base, ...rcKeys];
    }
    if (scope.kind === 'fields' && Array.isArray(scope.parts)) return scope.parts.filter(p => typeof p === 'string');
    return []; // an unknown kind gives nothing
  }

  // A scope this version knows how to show and enforce: kind exactly 2fa,
  // login or fields; parts (strings) only with fields; sso (known providers)
  // only with login. Anything else is never encrypted to, nor adopted: the
  // user would approve something they weren't shown.
  function validScope(s) {
    if (!s || typeof s !== 'object' || Array.isArray(s)) return false;
    if (!['2fa', 'login', 'fields'].includes(s.kind)) return false;
    const strings = v => Array.isArray(v) && v.every(x => typeof x === 'string');
    if (s.kind === 'fields' ? !strings(s.parts) : s.parts !== undefined) return false;
    if (s.sso !== undefined && (s.kind !== 'login' || !strings(s.sso) || !s.sso.every(p => Object.hasOwn(SSO_LABELS, p)))) return false;
    return true;
  }
  const BAD_SCOPE = 'OTPilot doesn\'t recognize what this access allows, so it isn\'t allowed here. Remove its access, then add it again.';

  // The parts an agent can be given: never a crypto wallet's recovery phrase,
  // passphrase or private keys (Vault.isWalletSecret) — they move funds —,
  // nor the answer to a security question. Recovery codes are allowed.
  const withheld = p => p.walletSecret || p.securityQuestion;
  function partsFor(item) {
    return VaultShares.parts(item).filter(p => !withheld(p));
  }

  // The scope that suits an item by default: a login's whole sign-in
  // (username, password, 2FA: what the agent needs to sign in), else the
  // 2FA code of another item that has one, else the item's own fields (a
  // server, an API key…).
  function defaultScope(item) {
    if (item.type === 'login') return { kind: 'login' };
    if (item.totp?.secret) return { kind: '2fa' };
    return { kind: 'fields', parts: partsFor(item).map(p => p.key) };
  }

  // What a scope gives of this item, for the UI ("2FA code · Password").
  // A login's sign-in names what this login holds ("Username & password").
  function scopeSummary(item, scope) {
    if (scope.kind === 'login') {
      const has = id => !!Vault.getField(item, id)?.value;
      const hasRc = (item.fields || []).some(f => Vault.isRecoveryCode(f) && String(f.value ?? '') !== '');
      const parts = [has('username') && 'username', has('password') && 'password', item.totp?.secret && '2FA', hasRc && 'recovery codes'].filter(Boolean);
      const sso = (scope.sso || []).map(p => SSO_LABELS[p]).filter(Boolean);
      const via = sso.length ? ` · or with ${sso.join(' / ')}` : '';
      if (!parts.length) return SCOPE_LABELS.login + via;
      const text = parts.length === 1 ? parts[0] : `${parts.slice(0, -1).join(', ')} & ${parts[parts.length - 1]}`;
      return text[0].toUpperCase() + text.slice(1) + via;
    }
    if (scope.kind !== 'fields') return SCOPE_LABELS[scope.kind];
    const all = VaultShares.parts(item);
    const labels = new Map(all.map(p => [p.key, p.label]));
    const kept = new Set(all.filter(withheld).map(p => p.key));
    return (scope.parts || []).filter(k => !kept.has(k)).map(k => labels.get(k) || k).join(' · ') || 'Nothing';
  }

  // Wallet secrets and security answers are dropped here too, whatever the
  // scope says (one approved before this rule, or a field that became one).
  function copyOf(item, scope) {
    const copy = VaultShares.project(item, { id: item.id, whole: false, parts: partsOf(scope, item) });
    copy.fields = copy.fields.filter(f => !Vault.withheldFromAgents(item, f));
    return copy;
  }

  // "Sign in with <Provider>" is never offered on that provider's own login
  // (its websites are the provider's sign-in: accounts.google.com, github.com),
  // and one already saved there is dropped when the copy is published.
  function ssoChoices(item) {
    if (item?.type !== 'login') return [];
    const own = new Set((item.urls || []).map(u => Vault.providerOfPattern(u)).filter(Boolean));
    return Object.keys(SSO_LABELS).filter(p => !own.has(p));
  }
  function cleanScope(item, scope) {
    if (!scope?.sso) return scope;
    const allowed = new Set(ssoChoices(item));
    const { sso, ...rest } = scope;
    const kept = scope.kind === 'login' ? sso.filter(p => allowed.has(p)) : [];
    return kept.length ? { ...rest, sso: kept } : rest;
  }

  const hasPassword = item => !!String(Vault.getField(item, 'password')?.value ?? '');
  // The label every grant carries (title + sites, and for a login whether it
  // has a password), readable by the agent before the copy is released.
  // Older MCPs ignore the keys they don't know.
  function labelOf(item) {
    return {
      id: item.id, type: item.type, title: item.title || '', urls: [...(item.urls || [])], fields: [], totp: null, notes: '', tags: [],
      ...(item.type === 'login' ? { hasPassword: hasPassword(item) } : {}),
    };
  }
  // What the label says that the copy doesn't (a 2FA-only copy has no
  // password field; a "Choose fields" copy may have no sites): part of the
  // fingerprint, so a change there is published too.
  function labelExtra(item, copy) {
    const out = {};
    if (item.type === 'login' && !copy.fields.some(f => f.id === 'password')) out.hasPassword = hasPassword(item);
    if (JSON.stringify(copy.urls) !== JSON.stringify(item.urls || [])) out.urls = [...(item.urls || [])];
    return Object.keys(out).length ? out : null;
  }

  // The fingerprint of what a grant publishes for an item: its copy, the
  // grant's settings and what the label adds.
  async function fingerprint(item, meta) {
    const copy = copyOf(item, meta.scope);
    const label = labelExtra(item, copy);
    const bytes = new TextEncoder().encode(JSON.stringify({ copy: { ...copy, updatedAt: null }, grant: meta, ...(label ? { label } : {}) }));
    return VaultCrypto.b64e(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
  }

  // ── Grants ─────────────────────────────────────────────────────────────

  // Lets `agent` use `item` (as stored in the vault): writes its copy.
  // opts: { scope, expiresAt (ISO | null), askEveryTime, commands, baseRevision }
  // (baseRevision: rewrite only the grant read at that revision — 404 once
  // the user removed or changed it meanwhile).
  async function grant(agent, item, opts) {
    // The whole grant is this sign-in's: the copy is never written as another.
    const account = opts.account ?? await CloudSync.currentAccount();
    // An item the agent's list holds twice: its grant is trusted for nothing.
    if (listedTwice(agent).has(item.id)) throw new Error(DUPLICATE);
    if (opts.scope !== undefined && !validScope(opts.scope)) throw new Error(BAD_SCOPE);
    const p = (await pins())[agent.id];
    if (!p || p.key !== agent.public_key) throw new Error('Check this agent\'s code on this device first');
    if (!(await CloudSync.agentsMayAct())) throw await CloudSync.notYours();
    // keepScope: an add_site rewrite, which the agent checks against the
    // grant as its sign-in opened it.
    const scope = opts.keepScope ? opts.scope : cleanScope(item, opts.scope || defaultScope(item));
    const meta = {
      scope,
      expires_at: opts.expiresAt || null,
      ask_every_time: !!opts.askEveryTime,
      commands: (opts.commands || []).map(c => c.trim()).filter(Boolean),
    };
    const copy = copyOf(item, scope);
    const sk = VaultCrypto.generateKey();
    // The label (title + sites) is always readable by the agent, so it can
    // name an "ask every time" account before its copy is released.
    const label = labelOf(item);
    const body = {
      ...meta,
      record: await VaultCrypto.encryptItem(copy, VaultCrypto.b64e(sk)),
      label: await VaultCrypto.encryptItem(label, VaultCrypto.b64e(sk)),
      wrapped_key: await TeamKeys.wrapUserShare(sk, p.key),
      ...(opts.baseRevision != null ? { base_revision: opts.baseRevision } : {}),
      ...(opts.createOnly ? { create_only: true } : {}),
      ...(opts.moveFrom ? { move_from: opts.moveFrom } : {}),
    };
    const written = await ok(`/agents/${agent.id}/grants/${item.id}`, { method: 'PUT', body: JSON.stringify(body) }, account);
    await noteApproved(`${agent.id}:${item.id}`, item._shared ? { ...scope, from: item._shared } : scope);
    await notePublished([[`${agent.id}:${item.id}`, { fp: await fingerprint(item, meta), revision: written.revision }]]);
    if (opts.moveFrom) {
      await notePublished([[`${agent.id}:${opts.moveFrom}`, null]]);
      await noteApproved(`${agent.id}:${opts.moveFrom}`, null);
    }
    return written;
  }

  async function ungrant(agentId, itemId, account) {
    account ??= await CloudSync.currentAccount();
    try {
      await ok(`/agents/${agentId}/grants/${itemId}`, { method: 'DELETE' }, account);
    } catch (e) { if (e.status !== 404) throw e; }
    await notePublished([[`${agentId}:${itemId}`, null]]);
    await noteApproved(`${agentId}:${itemId}`, null);
  }

  // Answers a request: allow (writing the grant first when it's for a new
  // account) or deny.
  async function decide(request, decision, grantArgs) {
    const account = await CloudSync.currentAccount();
    if (decision === 'allow' && grantArgs) await grant(grantArgs.agent, grantArgs.item, { ...grantArgs.opts, account });
    await answer(request, decision, grantArgs?.item?.id, account);
  }

  async function recoveryItem(request) {
    const key = await VaultKeys.getKey();
    if (!key || await VaultLock.state() !== 'unlocked') throw new Error('Unlock your vault first');
    const { items } = await VaultStore.readAll(key);
    const item = items.find(i => i.id === request.item_id && !i.deleted && i.type === 'login');
    if (!item || !Vault.loginCoversHost(item.urls, 'www.npmjs.com')) throw new Error('This request needs your own npm login');
    return { key, item, fields: item.fields.filter(f => Vault.isRecoveryCode(f) && f.value?.trim()) };
  }

  // Deduplicate even when the same code was saved in two fields. A keyed
  // tag prevents the server from guessing short codes from the reservation.
  async function recoveryTag(key, itemId, value) {
    const mac = await crypto.subtle.importKey('raw', VaultCrypto.b64d(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const tag = await crypto.subtle.sign('HMAC', mac, new TextEncoder().encode(`otpilot:npm-recovery:v1:${itemId}:${value.trim().toLowerCase()}`));
    return Array.from(new Uint8Array(tag), b => b.toString(16).padStart(2, '0')).join('');
  }

  async function recoveryChoices(request) {
    const { key, item, fields } = await recoveryItem(request);
    const reserved = new Set(await ok(`/agents/requests/${request.id}`));
    return Promise.all(fields.map(async f => ({ id: f.id, reserved: reserved.has(await recoveryTag(key, item.id, f.value)) })));
  }

  async function approveRecovery(agent, request, fieldId) {
    const account = await CloudSync.currentAccount();
    if (request.tool !== 'npm_recovery' || request.agent_id !== agent?.id) throw new Error('Invalid recovery request');
    const pin = (await pins())[agent.id];
    if (!pin || pin.key !== agent.public_key) throw new Error('Check this agent’s code on this device first');
    const { item, key, fields } = await recoveryItem(request);
    if (!(await CloudSync.agentsMayAct(key))) throw await CloudSync.notYours();
    const value = fields.find(f => f.id === fieldId)?.value.trim();
    if (!value || value.length > 256 || /\s/.test(value)) throw new Error('Choose a field containing one recovery code');
    const code_tag = await recoveryTag(key, item.id, value);
    const sk = VaultCrypto.generateKey();
    const record = await VaultCrypto.encryptItem({ id: request.id, item_id: item.id, origin: 'https://www.npmjs.com', fields: [{ id: 'recovery', kind: 'hidden', value }] }, VaultCrypto.b64e(sk));
    const wrapped_key = await TeamKeys.wrapUserShare(sk, pin.key);
    if (await VaultKeys.getKey() !== key || await VaultLock.state() !== 'unlocked') throw new Error('The vault was locked or changed');
    await ok(`/agents/requests/${request.id}`, { method: 'POST', body: JSON.stringify({ decision: 'allow', recovery: { code_tag, record, wrapped_key } }) }, account);
  }

  // Only the answer (the grant, when one is needed, is already written).
  async function answer(request, decision, itemId, account) {
    await ok(`/agents/requests/${request.id}`, {
      method: 'POST',
      body: JSON.stringify({ decision, item_id: itemId ?? request.item_id ?? null }),
    }, account ?? await CloudSync.currentAccount());
  }


  // ── Adding a site to a login (an agent's add_site request) ────────────
  // An agent's sign-in ended on a site the login doesn't cover, reached by a
  // redirect from one it does (app.slack.com from acme.slack.com). The
  // agent's MCP keeps the session and asks; allowing adds the site to the
  // login, rewrites the agent's copy from the revision the sign-in opened,
  // and answers with the new revision (the only one the MCP accepts).

  const bareHost = h => String(h || '').trim().toLowerCase().replace(/\.+$/, '');

  // What allowing would do. The two hosts are what the agent's OTPilot
  // reported; what they mean is checked here, never taken from it: the site's
  // relation to the saved one ('same' / 'other'; a shared host's other
  // tenant or anything else is refused), the login (own, or shared with
  // edit access), the agent's grant as the sign-in opened it.
  // → { ok, relation, site, item, where, why }
  async function siteCheck(request, key) {
    const host = bareHost(request.query), from = bareHost(request.site_from);
    const relation = typeof SiteRelation !== 'undefined' ? SiteRelation.relation(from, host) : null;
    // A saved site covers its subdomains too (Vault.loginCoversHost, a
    // leading www. ignored): adding a registrable domain (slack.com,
    // www.slack.com) lets the login fill on every one of them.
    const bare = host.replace(/^www\./, '');
    const wholeSite = !!relation && SiteRelation.site(bare) === bare;
    const out = { host, from, relation, site: relation === 'same' ? SiteRelation.site(host) : '', wholeSite, domain: bare };
    if (relation !== 'same' && relation !== 'other') {
      return { ...out, ok: false, why: relation === 'tenant'
        ? `${host} is another customer's site on the same hosting service as ${from}, not part of this login's app. OTPilot doesn't add it.`
        : `OTPilot can't add ${host || 'this site'} to a login.` };
    }
    const item = (await vaultItems(key)).find(i => i.id === request.item_id);
    if (!item || item.type !== 'login') return { ...out, ok: false, why: 'This login is no longer in your vault.' };
    if (!Vault.loginCoversHost(item.urls || [], from)) return { ...out, item, ok: false, why: `${item.title || 'This login'} no longer covers ${from}.` };
    // Never a host that would mix the login's site with a sign-in provider
    // (accounts.google.com, gmail.com, github.com beside acme.com), or give it
    // a second provider: its credentials would be offered on the provider's
    // domain. A login already mixed is separated first.
    const title = item.title || 'This login';
    const providersOf = urls => [...new Set(urls.map(u => Vault.providerOfPattern(u)).filter(Boolean))]
      .map(p => Vault.SIGN_IN_PROVIDERS[p]?.name || p);
    const before = item.urls || [];
    if (Vault.mixedProviders(before).length || providersOf(before).length > 1) {
      return { ...out, item, ok: false, why: `${title} already mixes its sites with ${providersOf(before).join(' and ')}. Separate it in Vault (Separate…) before adding sites to it.` };
    }
    const after = [...before, host];
    if (Vault.mixedProviders(after).length || providersOf(after).length > 1) {
      const names = providersOf(after).join(' and ');
      return { ...out, item, ok: false, why: `Adding ${host} would mix ${title} with ${names}. Keep ${names} in its own login.` };
    }
    const where = await editTarget(item);
    if (!where) return { ...out, item, ok: false, why: `${item.title || 'This login'} is shared with you to view only: ask its owner to add ${host}.` };
    return { ...out, item, where, ok: true };
  }

  // Where a login is written: the vault, a whole share the user edits, or a
  // collection they edit or manage. Null when they can't change it.
  async function editTarget(item) {
    if (!item._shared) return { kind: 'vault' };
    if (item._shared.share) {
      const id = item._shared.share;
      const data = await local.get(['sharesWithMe', `sr:${id}`]);
      const row = data.sharesWithMe?.shares?.find(s => s.id === id);
      if (!row?.whole || row.role !== 'edit') return null;
      const key = (await CloudSync.sharedKeyMaps()).shareKeys[id];
      const current = key && data[`sr:${id}`] && await VaultCrypto.decryptItem(data[`sr:${id}`], key);
      return current && { kind: 'share', row, current };
    }
    if (typeof VaultCollections === 'undefined') return null;
    const c = (await VaultCollections.list().catch(() => [])).find(x => x.id === item._shared.collection);
    if (!c?.key || !['edit', 'manage'].includes(c.role)) return null;
    const at = (await VaultCollections.snapshot(c)).find(s => s.item.id === item.id);
    return at?.revision && { kind: 'collection', c, revision: at.revision, current: at.item };
  }

  // Writes `host` into the login's websites where it lives → the item as written.
  async function addUrl(item, host, where, key) {
    const { _shared, _sharedBy, ...plain } = item;
    const matches = it => JSON.stringify(it) === JSON.stringify(plain);
    const next = { ...plain, urls: [...(plain.urls || []), host] };
    if (where.kind === 'vault') {
      const r = await VaultAccounts.changeItem(item.id, key, it => matches(it) ? next : 'changed');
      if (!r.ok) throw new Error('This login changed before the site could be added.');
      await VaultAccounts.rebuildIndex(key).catch(() => {});
      return (await VaultStore.readAll(key)).items.find(i => i.id === item.id);
    }
    if (!matches(where.current)) throw new Error('Someone changed the shared login. Open it again and retry.');
    const res = where.kind === 'share' ? await VaultShares.saveCopy(where.row, next) : await VaultCollections.save(where.c, next, where.revision);
    if (res.conflict) throw new Error('Someone changed this login meanwhile. Open it again and retry.');
    return { ...next, _shared, _sharedBy };
  }

  // Allows an add_site request: the site added, the agent's copy rewritten
  // from the revision the sign-in opened, then the answer with the new one.
  function addSite(agent, request) {
    return copiesLock(async () => {
      if (request?.tool !== 'add_site' || request.agent_id !== agent?.id) throw new Error('Invalid request');
      const p = (await pins())[agent.id];
      if (!p || p.key !== agent.public_key) throw new Error('Check this agent\'s code on this device first');
      const key = await VaultKeys.getKey();
      if (!key || await VaultLock.state() !== 'unlocked') throw new Error('Unlock your vault first');
      // Whose vault it is, before the login is changed.
      const account = await CloudSync.currentAccount();
      if (!(await CloudSync.agentsMayAct(key))) throw await CloudSync.notYours();
      const check = await siteCheck(request, key);
      if (!check.ok) throw new Error(check.why);
      const live = await ok('/agents', undefined, account);
      const waiting = live.requests?.find(r => r.id === request.id && r.agent_id === agent.id && r.tool === 'add_site' && r.query === request.query && r.item_id === request.item_id);
      if (!waiting) throw new Error('This request is no longer waiting.');
      // Nothing is written for a sign-in about to end (it would get no session).
      if (waiting.site_expires_at && Date.parse(waiting.site_expires_at) < Date.now() + 15_000)
        throw new Error('This sign-in has ended. The agent can sign in again.');
      const liveAgent = live.agents.find(a => a.id === agent.id);
      if (listedTwice(liveAgent).has(request.item_id)) throw new Error(DUPLICATE);
      const g = (liveAgent?.grants || []).find(x => x.item_id === request.item_id);
      if (!g || g.revision !== request.site_base_revision) throw new Error('This agent\'s access to the login changed since it asked. Deny this request; it can sign in again.');
      const mine = (await approved())[`${agent.id}:${g.item_id}`];
      if (!mine || !sameScope(mine, g.scope)) throw new Error('This login was allowed for the agent on another device. Allow it here first, or answer there.');
      const receipt = (await published())[`${agent.id}:${g.item_id}`];
      const meta = { scope: g.scope, expires_at: g.expires_at, ask_every_time: g.ask_every_time, commands: g.commands };
      // A receipt from before this version has no revision: its fingerprint
      // alone. None at all: adopted here (`adopt`) from another device, which
      // published the copy; the agent then checks the rewrite against the
      // grant its sign-in opened.
      const unchanged = async it => !receipt || ((typeof receipt === 'string' || receipt?.revision === g.revision)
        && fpOf(receipt) === await fingerprint(it, meta));
      if (!await unchanged(check.item) || Vault.loginCoversHost(check.item.urls || [], check.host))
        throw new Error('The saved login or the published copy changed. Deny this request and sign in again.');
      await CloudSync.assertAccount(account);
      const item = await addUrl(check.item, check.host, check.where, key);
      if (item?.urls?.at(-1) !== check.host || !await unchanged({ ...item, urls: item.urls.slice(0, -1) }))
        throw new Error('The login changed while the site was added. The session was not approved.');
      // From here the login has the site: a failure must say so.
      try {
        const written = await grant(agent, item, { account, scope: g.scope, keepScope: true, expiresAt: g.expires_at, askEveryTime: g.ask_every_time, commands: g.commands, baseRevision: g.revision });
        await ok(`/agents/requests/${request.id}`, { method: 'POST', body: JSON.stringify({ decision: 'allow', revision: written.revision }) }, account);
      } catch (e) {
        throw Object.assign(new Error(`${check.host} was added to ${item.title || 'the login'}, but the agent's request ended before OTPilot could answer it (${e.message || 'no answer'}), so the agent got no session. It can sign in again; remove the site from the login if you don't want it.`), { siteAdded: true, shared: !!item._shared });
      }
      return item;
    });
  }

  const hostOf = u => String(u || '').trim().toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    .replace(/[/?#].*$/, '').replace(/:\d+$/, '').replace(/^\*\./, '').replace(/^www\./, '');
  // The last two labels (acme.io); not for a public suffix like co.uk.
  const domainOf = h => {
    const d = h.split('.').slice(-2);
    return d.length === 2 && !['co', 'com', 'net', 'org', 'gov', 'edu', 'ac'].includes(d[0]) ? d.join('.') : null;
  };
  // Find domains in prose as well as URLs. Skip email addresses and consume a
  // site's URL path/query as part of the match, not as more domain candidates.
  const querySites = /(?<![\p{L}\p{N}_@.-])(?:[a-z][a-z0-9+.-]*:\/\/)?(?:\*\.)?((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,})(?![\p{L}\p{N}_@-]|\.[\p{L}\p{N}_-])(?::\d+)?(?:[/?#][^\s<>()\[\]"']*)?/giu;
  function hostOfQuery(query) {
    let host = null;
    let depth = 0;
    for (const [, site] of String(query || '').matchAll(querySites)) {
      const h = hostOf(site);
      const labels = h.split('.').length;
      if (labels > depth) { host = h; depth = labels; }
    }
    return host;
  }
  const stopWords = new Set('app id login logon account sign signin the for with please use need access con de del para por los las una com'.split(' '));
  const tokens = value => String(value ?? '').toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  const searchWords = value => tokens(value).filter(w => w.length >= 3 && !stopWords.has(w));
  const matchesWords = (value, words) => words.length > 0 && tokens(value).some(t => words.some(w => t.startsWith(w)));

  // Vault items that may answer free text, best first: exact host (3),
  // same domain (2), then a word or prefix in the title, host or username (1).
  function candidates(query, items, limit = 8) {
    return matchItems(query, items, limit, false);
  }

  // User-entered search is also a way to look up short names and partial
  // usernames. Keep substring matching even when the text looks like a site.
  function searchCandidates(query, items, limit = 8) {
    return matchItems(query, items, limit, true);
  }

  function matchItems(query, items, limit, manual) {
    const q = String(query || '').trim().toLowerCase();
    const usable = items.filter(i => i.type === 'login' || (i.fields || []).some(f => f.value));
    if (!q) return usable;
    const host = hostOfQuery(q);
    const domain = host && domainOf(host);
    const words = manual ? q.split(/\s+/) : searchWords(q.replace(querySites, ' '));
    const matches = value => {
      if (!manual) return matchesWords(value, words);
      const text = String(value ?? '').toLowerCase();
      return words.some(w => text.includes(w));
    };
    return usable
      .map(i => {
        const urls = i.urls || [];
        const hosts = urls.map(hostOf);
        const site = host && hosts.includes(host) ? 3
          : host && (Vault.loginCoversHost(urls, host) || (domain && hosts.some(h => domainOf(h) === domain))) ? 2 : 0;
        const rank = matches(i.title) ? 3
          : (manual ? urls : hosts).some(matches) ? 2
          : matches(Vault.getValue(i, 'username')) ? 1 : 0;
        return [i, site || (rank ? 1 : 0), rank];
      })
      .filter(([, n]) => n)
      .sort(([a, x, p], [b, y, r]) => (y - x) || (r - p) || ((a.type !== 'login') - (b.type !== 'login')))
      .map(([i]) => i)
      .slice(0, limit);
  }

  // ── Keeping copies current ─────────────────────────────────────────────
  // Rewrites the copies whose item changed since this device uploaded them,
  // and removes the grants of items deleted here (a Free vault doesn't sync,
  // so the server can't know). Only for agents pinned here, and only grants
  // the user approved here with the same scope: what the server lists is
  // never taken as permission to encrypt more. Returns how many copies were
  // written.
  // Rewriting copies and adding a site to a login (addSite) one at a time:
  // a copy rewritten in between would leave addSite's rewrite refused.
  const copiesLock = fn => navigator.locks.request('otpilot-agent-copies', fn);

  function syncCopies(key) { return copiesLock(() => syncCopiesNow(key)); }

  async function syncCopiesNow(key) {
    if (!(await SupabaseAuth.getSession().catch(() => null))) return 0;
    // The whole pass is this sign-in's: sent as another, a removal would answer
    // 404 and forget an approval that isn't that account's.
    const account = await CloudSync.currentAccount();
    // Nothing from another account's vault, not even removals: what was
    // deleted in it says nothing about this one.
    if ((await CloudSync.standing()) === 'other') return 0;
    // Writing needs a vault shown to be this account's; removing the copies of
    // what was deleted here doesn't.
    const may = await CloudSync.agentsMayAct(key);
    const p = await pins();
    if (!Object.keys(p).length) return 0;
    const ok_ = await approved();
    // Copies of shared items: what's shared is re-read from the server first
    // (the background may run long after the popup last did), so a revoked
    // share or a changed password is seen here. A failed refresh changes no
    // list, so it never reads as lost access.
    if (may && Object.values(ok_).some(s => s?.from)) await refreshShared();
    const { agents, requests = [] } = await ok('/agents', undefined, account);
    // A sign-in waiting for a site to be added needs the copy it opened:
    // addSite rewrites it, or the request ends.
    const waitingSite = new Set(requests.filter(r => r.tool === 'add_site').map(r => `${r.agent_id}:${r.item_id}`));
    const { items } = await VaultStore.readAll(key);
    const byId = new Map([...items, ...await sharedItems()].map(i => [i.id, i]));
    const deleted = new Set(Object.keys(await VaultStore.listTombstones()));
    // Items sync gave a new id (their old one belonged to another account):
    // the grant moves to the new id.
    const moved = (await chrome.storage.local.get('vaultRemapped')).vaultRemapped || {};
    // Followed to the last move (A → B → C).
    const finalId = id => { const seen = new Set(); while (moved[id] && !seen.has(id)) { seen.add(id); id = moved[id]; } return id; };
    const pub = await published();
    let written = 0;
    for (const agent of agents) {
      if (agent.status !== 'active' || p[agent.id]?.key !== agent.public_key) continue;
      const twice = listedTwice(agent);
      for (const g of agent.grants) {
        // Listed twice, or a scope this version doesn't know: never written.
        if (twice.has(g.item_id) || !validScope(g.scope)) continue;
        const mine = ok_[`${agent.id}:${g.item_id}`];
        if (!mine || !sameScope(mine, g.scope)) continue;
        const item = byId.get(g.item_id);
        const now = !item && moved[g.item_id] && byId.get(finalId(g.item_id));
        if (now && may) {
          if (agent.grants.some(x => x.item_id === now.id)) { await ungrant(agent.id, g.item_id, account).catch(() => {}); continue; }
          // One step on the server: only the grant as read, and no new slot.
          try {
            await grant(agent, now, { scope: g.scope, expiresAt: g.expires_at, askEveryTime: g.ask_every_time, commands: g.commands, baseRevision: g.revision, account, moveFrom: g.item_id });
            written++;
          } catch (e) { if (e.status !== 404) throw e; }
          continue;
        }
        if (!item) {
          // Only a deletion this device knows of (an unreadable record, or an
          // item this device never had, isn't one), or a shared item the
          // user can no longer open.
          if (deleted.has(g.item_id) || (may && mine.from && await sharedGone(mine.from, g.item_id))) {
            await ungrant(agent.id, g.item_id, account).catch(() => {});
          }
          continue;
        }
        if (!may || waitingSite.has(`${agent.id}:${item.id}`)) continue;
        const meta = { scope: cleanScope(item, g.scope), expires_at: g.expires_at, ask_every_time: g.ask_every_time, commands: g.commands };
        if (fpOf(pub[`${agent.id}:${item.id}`]) === await fingerprint(item, meta)) continue;
        // Only the grant as read: one removed or narrowed meanwhile stays so.
        try {
          await grant(agent, item, { scope: g.scope, expiresAt: g.expires_at, askEveryTime: g.ask_every_time, commands: g.commands, baseRevision: g.revision, account });
        } catch (e) { if (e.status === 404) continue; throw e; }
        written++;
      }
    }
    return written;
  }

  // ── Grants allowed on another device ───────────────────────────────────
  // The items an agent's list holds more than once.
  function listedTwice(agent) {
    const seen = new Set(), twice = new Set();
    for (const g of agent?.grants || []) (seen.has(g.item_id) ? twice : seen).add(g.item_id);
    return twice;
  }
  const DUPLICATE = 'OTPilot\'s server lists this account twice for this agent, so it can\'t be allowed here. Remove its access, then add it again.';

  // How each grant the server lists stands on this device (set on the grants
  // of `agents`): `here` — allowed here with that scope, so this device keeps
  // its copy current —, and `stale` when it isn't and the agent's copy is
  // older than the item: this device's last upload of it differs, or (never
  // uploaded here) the item changed after the copy was written.
  async function grantStates(agents, items) {
    const ok_ = await approved(), pub = await published();
    const byId = new Map(items.map(i => [i.id, i]));
    for (const a of agents) {
      const twice = listedTwice(a);
      for (const g of a.grants || []) {
        const k = `${a.id}:${g.item_id}`;
        // One item listed twice for an agent (the server keeps one grant per
        // agent and item): neither is trusted, nor offered to adopt.
        g.duplicate = twice.has(g.item_id);
        g.invalid = !validScope(g.scope);
        g.here = !g.duplicate && !g.invalid && !!ok_[k] && sameScope(ok_[k], g.scope);
        g.stale = false;
        if (g.duplicate || g.invalid) continue;
        const item = byId.get(g.item_id);
        if (g.here || !item) continue;
        const receipt = pub[k];
        if (receipt && typeof receipt !== 'string' && receipt.revision === g.revision) {
          const meta = { scope: cleanScope(item, g.scope), expires_at: g.expires_at, ask_every_time: g.ask_every_time, commands: g.commands };
          g.stale = fpOf(receipt) !== await fingerprint(item, meta);
        } else {
          g.stale = !!g.updated_at && !!item.updatedAt && Date.parse(item.updatedAt) > Date.parse(g.updated_at);
        }
      }
    }
    return agents;
  }

  // Allows on this device a grant another device allowed: exactly the scope
  // the server lists (shown to the user, who confirmed it), never wider. Then
  // publishes the copy from this device's item — unless `publish` is false:
  // an add_site request, whose own rewrite publishes it. Never automatic.
  async function adopt(agent, g, item, { publish = true } = {}) {
    if (listedTwice(agent).has(g.item_id)) throw new Error(DUPLICATE);
    if (!validScope(g.scope)) throw new Error(BAD_SCOPE);
    const p = (await pins())[agent.id];
    if (!p || p.key !== agent.public_key) throw new Error('Check this agent\'s code on this device first');
    if (!item || item.id !== g.item_id) throw new Error('This account isn\'t on this device');
    if (g.expires_at && Date.parse(g.expires_at) <= Date.now()) throw new Error('This access has expired. Renew it instead.');
    if (publish) {
      return copiesLock(() => grant(agent, item, { scope: g.scope, expiresAt: g.expires_at, askEveryTime: g.ask_every_time, commands: g.commands, baseRevision: g.revision }));
    }
    const k = `${agent.id}:${item.id}`;
    // What this device uploaded before (another scope) isn't the agent's copy any more.
    await notePublished([[k, null]]);
    await noteApproved(k, item._shared ? { ...g.scope, from: item._shared } : g.scope);
    return null;
  }

  // ── Items shared with the user ─────────────────────────────────────────
  // The ones this session can open (their keys are in chrome.storage.session
  // once the popup refreshed them), each with `_shared`: { share } or
  // { collection } — where it comes from — and `_sharedBy` for the UI.
  async function sharedItems() {
    if (!(await SupabaseAuth.getSession().catch(() => null))) return [];
    const { collectionKeys, shareKeys } = await CloudSync.sharedKeyMaps();
    if (!Object.keys(collectionKeys).length && !Object.keys(shareKeys).length) return [];
    const all = await local.get(null);
    const owners = new Map((all.sharesWithMe?.shares || []).map(s => [s.id, s.owner?.email]));
    const names = new Map();
    for (const c of all.collectionsList?.collections || []) {
      if (!collectionKeys[c.id]) continue;
      try { names.set(c.id, await VaultCrypto.decryptName(c.encrypted_name, collectionKeys[c.id], c.id)); } catch { /* unnamed */ }
    }
    const out = [];
    for (const [k, rec] of Object.entries(all)) {
      const m = /^cr:([0-9a-f-]{36}):/.exec(k);
      const sk = m ? collectionKeys[m[1]] : (k.startsWith('sr:') ? shareKeys[k.slice(3)] : null);
      if (!sk) continue;
      try {
        const item = await VaultCrypto.decryptItem(rec, sk);
        if (item.deleted) continue;
        out.push(m
          ? { ...item, _shared: { collection: m[1] }, _sharedBy: names.get(m[1]) || 'a collection' }
          : { ...item, _shared: { share: k.slice(3) }, _sharedBy: owners.get(k.slice(3)) || 'a teammate' });
      } catch { /* unreadable: left out */ }
    }
    return out;
  }

  // Pulls the collections (their keys, items, the list) and the shares with
  // the user, as the popup does when it opens. Each failure is skipped.
  async function refreshShared() {
    if (typeof VaultCollections !== 'undefined') {
      try {
        for (const c of await VaultCollections.list()) {
          if (c.key && !c.offline) await VaultCollections.pull(c).catch(() => {});
        }
      } catch { /* offline or not on a team: the last lists stay */ }
    }
    await VaultShares.refresh().catch(() => {});
  }

  // Whether the user can no longer open a shared item, by the last lists the
  // server gave this user (not knowing is never "gone").
  async function sharedGone(from, itemId) {
    const userId = (await SupabaseAuth.getSession().catch(() => null))?.user?.id;
    if (!userId) return false;
    if (from.share) {
      const list = (await local.get('sharesWithMe')).sharesWithMe;
      return list?.userId === userId && !list.shares.some(s => s.id === from.share);
    }
    const cid = from.collection;
    const list = (await local.get('collectionsList')).collectionsList;
    if (list?.userId !== userId) return false;
    if (!list.collections.some(c => c.id === cid)) return true;
    // Still a member: gone once a pull of the collection no longer has it.
    const state = (await local.get(`cs:${cid}`))[`cs:${cid}`];
    return !!state?.cursor && !(state.revs && itemId in state.revs);
  }

  // The vault items, decrypted, then the items shared with the user (for
  // the pickers and the editor).
  async function vaultItems(key) {
    const { items } = await VaultStore.readAll(key);
    return [...items.filter(i => !i.deleted), ...await sharedItems()];
  }

  return {
    code, list, approve, pin, remove, approvedScope, sameScope, grantStates, adopt, listedTwice, validScope, ssoChoices, labelOf, activity, rename, clientLabel, runtimeLabel, grant, ungrant, decide, answer, recoveryChoices, approveRecovery, candidates, syncCopies, siteCheck, addSite,
    searchCandidates, hostOfQuery, editTarget,
    defaultScope, scopeSummary, partsOf, partsFor, copyOf, vaultItems, SCOPE_LABELS, SSO_LABELS,
  };
})();
