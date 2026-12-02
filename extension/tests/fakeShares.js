// An in-memory stand-in for the API's /shares, /teams and /vault/items
// endpoints (same contract as api/src/routes/shares.rs), installed in an
// extension page on top of whatever CloudSync.api was (collections keep
// their fake). `window.fakeShares` exposes its state; `bob` is a teammate
// with his own ECDH keypair (`bob.jwk` opens what's wrapped to him).
export function installFakeShares(page) {
  return page.evaluate(async () => {
    const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveKey']);
    const bob = {
      user_id: 'user-bob', email: 'bob@team.test',
      public_key: VaultCrypto.b64e(await crypto.subtle.exportKey('raw', kp.publicKey)),
      jwk: await crypto.subtle.exportKey('jwk', kp.privateKey),
    };
    // `vault`: my personal items on the server ({ id, record, revision }), as /vault/items lists them.
    const S = window.fakeShares = { rev: 100, shares: new Map(), me: 'user-me', bob, calls: [], vault: [] };
    const reply = (status, body) => ({ status, ok: status === 200, json: async () => body });
    const prev = CloudSync.api;
    CloudSync.api = async (path, opts = {}) => {
      const url = new URL(path, 'https://api.test');
      const method = opts.method || 'GET';
      const body = opts.body ? JSON.parse(opts.body) : null;
      const parts = url.pathname.split('/').filter(Boolean);
      if (parts[0] === 'vault') {
        if (method === 'GET') {
          const since = Number(url.searchParams.get('since') || 0);
          const items = S.vault.filter(i => i.revision > since).sort((a, b) => a.revision - b.revision);
          return reply(200, { items: items.map(i => ({ id: i.id, record: i.record, revision: i.revision, deleted: false })), revision: items.length ? items[items.length - 1].revision : since, more: false });
        }
        if (parts[2] === 'batch') return reply(200, { created: body.items.map(i => ({ id: i.id, revision: ++S.rev })), conflicts: [] });
        return reply(200, { id: parts[2], revision: ++S.rev });
      }
      if (parts[0] === 'teams' && method === 'GET' && parts.length <= 2) {
        if (parts.length === 1) return reply(200, { id: 'team-1', name: 'T', owner_id: S.me });
        return reply(200, { team: { id: 'team-1', name: 'T', owner_id: S.me }, invites: S.invites || [], members: [
          { user_id: S.me, email: 'me@team.test', public_key: await TeamKeys.getPublicKeyB64() },
          { user_id: bob.user_id, email: bob.email, public_key: bob.public_key },
          { user_id: 'user-new', email: 'new@team.test', public_key: null },
        ] });
      }
      if (parts[0] !== 'shares') return prev ? prev(path, opts) : reply(404, {});
      S.calls.push(`${method} ${url.pathname}`);
      if (parts[1] === 'mine') {
        return reply(200, { shares: [...S.shares.values()].filter(s => s.owner === S.me).map(s => ({
          id: s.id, item_id: s.item_id, whole: s.whole, record: s.record, revision: s.revision,
          grants: s.grants.map(({ wrapped_key, ...g }) => g),
        })) });
      }
      if (parts[1] === 'with-me') {
        // Directly, or through a collection I'm in (its fake, if installed);
        // a collection member's role caps the grant, like the API.
        const memberRole = cid => window.fake?.collections?.get(cid)?.members.get(S.me)?.role;
        const reach = g => g.user_id === S.me || (g.collection_id && memberRole(g.collection_id));
        return reply(200, { shares: [...S.shares.values()].filter(s => s.owner !== S.me && s.grants.some(reach)).map(s => {
          const via = s.grants.filter(reach);
          const edit = s.whole && via.some(g => g.role === 'edit' && (g.user_id || ['edit', 'manage'].includes(memberRole(g.collection_id))));
          return {
            id: s.id, owner: { id: s.owner, email: s.ownerEmail }, whole: s.whole, record: s.record, revision: s.revision,
            role: edit ? 'edit' : 'view',
            via: via.map(g => (g.user_id ? { user_id: g.user_id, wrapped_key: g.wrapped_key } : { collection_id: g.collection_id, wrapped_key: g.wrapped_key })),
          };
        }) });
      }
      // Like the API: an edit grant only on a whole copy.
      const editOnPartial = (whole, grants) => !whole && grants.some(g => g.role === 'edit');
      if (parts.length === 1 && method === 'POST') {
        if (editOnPartial(body.whole, body.grants)) return reply(400, { error: 'only a whole-item share can be edited by others' });
        S.shares.set(body.id, { id: body.id, owner: S.me, item_id: body.item_id, whole: body.whole, record: body.record, revision: ++S.rev, grants: body.grants });
        return reply(200, { id: body.id, revision: S.rev });
      }
      const s = S.shares.get(parts[1]);
      if (!s) return reply(404, {});
      if (parts[2] === 'grants') {
        if (method === 'PUT') {
          if (editOnPartial(s.whole, [body])) return reply(400, { error: 'only a whole-item share can be edited by others' });
          s.grants = [...s.grants.filter(g => (body.user_id ? g.user_id !== body.user_id : g.collection_id !== body.collection_id)), body];
          return reply(200, { ok: true });
        }
        if (method === 'PATCH') {
          const g = s.grants.find(x => (body.user_id ? x.user_id === body.user_id : x.collection_id === body.collection_id));
          if (!g) return reply(404, {});
          if (editOnPartial(s.whole, [body])) return reply(400, { error: 'only a whole-item share can be edited by others' });
          g.role = body.role;
          return reply(200, { ok: true });
        }
        const uid = url.searchParams.get('user_id'), cid = url.searchParams.get('collection_id');
        s.grants = s.grants.filter(g => (uid ? g.user_id !== uid : g.collection_id !== cid));
        if (!s.grants.length) S.shares.delete(s.id);
        return reply(200, { ok: true, share_deleted: !s.grants.length });
      }
      if (method === 'PUT') {
        if (body.base_revision !== s.revision) return reply(409, { share: { id: s.id, record: s.record, revision: s.revision } });
        s.record = body.record;
        s.revision = ++S.rev;
        return reply(200, { id: s.id, revision: s.revision });
      }
      if (method === 'DELETE') { S.shares.delete(s.id); return reply(200, { ok: true }); }
      return reply(400, {});
    };
    // The popup's team lookups (sharing.js has its own fetch) use the fake too.
    // Live 2FA codes (2-of-2, /teams/:id/codes): `S.codes`, my shared codes
    // ({ id, account_name, account_email, secret, recipient_ids, collection_ids,
    // collShares: { [cid]: K1 encrypted under the collection key } }).
    S.codes = [];
    if (typeof Sharing !== 'undefined') {
      Sharing.getMyTeam = async () => (await CloudSync.api('/teams')).json();
      Sharing.getMembers = async id => (await (await CloudSync.api(`/teams/${id}`)).json()).members;
      Sharing.getTeam = async id => (await CloudSync.api(`/teams/${id}`)).json();
      Sharing.getMyCodes = async () => [...S.codes].reverse().map(({ secret, collShares, ...c }) => ({ ...c, recipients: c.recipient_ids.length, recipient_ids: [...c.recipient_ids], collection_ids: [...c.collection_ids] }));
      Sharing.shareCode = async (teamId, name, email, secret, recipients, colls = []) => {
        if (recipients.some(r => !r.public_key)) throw new Error('not set up');
        if (colls.some(c => !c.key)) throw new Error('no key');
        const collShares = {};
        for (const c of colls) collShares[c.id] = await VaultCrypto.encryptName('k1', c.key, `code-share:${c.id}`);
        S.codes.push({ id: crypto.randomUUID(), account_name: name, account_email: email || null, secret, recipient_ids: recipients.map(r => r.user_id), collection_ids: colls.map(c => c.id), collShares });
        S.calls.push('POST codes');
        return true;
      };
      Sharing.revokeCode = async (teamId, id) => { S.codes = S.codes.filter(c => c.id !== id); S.calls.push('DELETE code'); return true; };
      Sharing.revokeAccess = async (teamId, id, uid) => {
        const c = S.codes.find(x => x.id === id);
        if (!c) return false;
        c.recipient_ids = c.recipient_ids.filter(u => u !== uid);
        S.calls.push('DELETE code access');
        return true;
      };
      Sharing.revokeCollection = async (teamId, id, cid) => {
        const c = S.codes.find(x => x.id === id);
        if (!c?.collection_ids.includes(cid)) return false;
        c.collection_ids = c.collection_ids.filter(x => x !== cid);
        S.calls.push('DELETE code collection');
        return true;
      };
    }
    // Opens a share's copy as Bob would: his private key unwraps the SK.
    S.openAsBob = async shareId => {
      const s = S.shares.get(shareId);
      const g = s.grants.find(x => x.user_id === bob.user_id);
      const mine = await TeamKeys.exportPrivJwk();
      await TeamKeys.adoptPrivJwk(bob.jwk);
      try {
        const sk = VaultCrypto.b64e(await TeamKeys.unwrapUserShare(g.wrapped_key));
        return { sk, item: await VaultCrypto.decryptItem(s.record, sk) };
      } finally { await TeamKeys.adoptPrivJwk(mine); }
    };
    // A share Bob owns, granted to me — or, with `collection` ({ id, key }),
    // to a collection (its key encrypts the share key).
    S.shareFromBob = async (item, role = 'view', collection = null) => {
      const id = crypto.randomUUID();
      const sk = VaultCrypto.b64e(VaultCrypto.generateKey());
      const record = await VaultCrypto.encryptItem({ ...item, id }, sk);
      const grant = collection
        ? { collection_id: collection.id, role, wrapped_key: await VaultCrypto.encryptName(sk, collection.key, id) }
        : { user_id: S.me, role, wrapped_key: await TeamKeys.wrapUserShare(VaultCrypto.b64d(sk), await TeamKeys.getPublicKeyB64()) };
      S.shares.set(id, { id, owner: bob.user_id, ownerEmail: bob.email, item_id: item.id, whole: true, record, revision: ++S.rev, grants: [grant] });
      return { id, sk };
    };
  });
}
