'use strict';

// Minimal Supabase Auth client for OTPilot extension.
// Google OAuth (chrome.identity.launchWebAuthFlow), or a one-time code sent by
// email (the web's magic-link email carries the code too: `{{ .Token }}` in
// Supabase's Magic Link and Confirm signup templates).
// Session persisted in chrome.storage.local under 'cloudSession'.

const SupabaseAuth = (() => {
  const URL_BASE  = CONFIG.SUPABASE_URL;
  const ANON_KEY  = CONFIG.SUPABASE_ANON_KEY;
  const STORE_KEY = 'cloudSession';

  // ── Storage ────────────────────────────────────────────────────────────────

  let _memSession = null; // in-memory cache to avoid storage propagation races

  function loadSession() {
    if (_memSession) return Promise.resolve(_memSession);
    return new Promise(r =>
      chrome.storage.local.get([STORE_KEY], d => {
        _memSession = d[STORE_KEY] ?? null;
        r(_memSession);
      })
    );
  }
  function saveSession(s) {
    // Which sign-in this is: a token refresh keeps it, so leaving an account
    // and coming back is told apart from having stayed (cloudSync.js).
    if (!('signInId' in s)) s.signInId = crypto.randomUUID();
    _memSession = s;
    // Persist email and clear any stale sign-out reason when a new session is
    // established (sign-in or token refresh).  Done here so it fires on every
    // path: Google, email code, and token refresh.
    const extras = {};
    if (s.user?.email) extras.lastSignedInEmail = s.user.email;
    extras.signOutReason = null; // cleared on new session; null = remove below
    return new Promise(r =>
      chrome.storage.local.set({ [STORE_KEY]: s }, () =>
        chrome.storage.local.remove(
          Object.keys(extras).filter(k => extras[k] === null),
          () => {
            const toSet = Object.fromEntries(Object.entries(extras).filter(([, v]) => v !== null));
            if (Object.keys(toSet).length) chrome.storage.local.set(toSet, r);
            else r();
          }
        )
      )
    );
  }
  function clearSession() {
    _memSession = null;
    return new Promise(r => chrome.storage.local.remove([STORE_KEY], r));
  }

  // Invalidate the in-memory cache when another context (popup, background)
  // signs out or the session is cleared externally (e.g. remote erase).  This
  // prevents a background context from handing out a stale token after a
  // sign-out performed in the popup has already removed cloudSession from
  // storage, and prevents a stale refresh from re-writing a cleared session.
  if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes[STORE_KEY]) return;
      // Another context removed the session: invalidate our cache so the next
      // getAccessToken() reads from storage and finds nothing.
      // Or signed another one in: ours is no longer the session.
      const next = changes[STORE_KEY].newValue;
      if (!next || next.user?.id !== _memSession?.user?.id) _memSession = null;
    });
  }

  // Called by the popup right after receiving a session from the background,
  // so getAccessToken() doesn't race against the background's storage write.
  function cacheSession(s) {
    _memSession = s;
  }

  // ── Token refresh ──────────────────────────────────────────────────────────

  // Serialises concurrent refresh attempts in the background SW: Supabase's
  // refresh-token-reuse detection revokes the whole session when two callers
  // consume the same refresh token.  A single in-flight promise is shared so
  // only one HTTP call runs at a time.
  let _refreshInFlight = null;

  async function refreshToken(currentRefreshToken) {
    const res = await fetch(`${URL_BASE}/auth/v1/token?grant_type=refresh_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: ANON_KEY },
      body: JSON.stringify({ refresh_token: currentRefreshToken }),
    });
    if (!res.ok) {
      // Rejections (including transport errors) are retryable. Only a
      // rejected refresh token can expire the session.
      if (res.status !== 400 && res.status !== 401) {
        throw new Error('Could not reach the auth server. Try again.');
      }
      const still = await loadSession();
      if (still?.refresh_token === currentRefreshToken) {
        await clearSession();
        await chrome.storage.local.set({ signOutReason: 'expired' }).catch(() => {});
        // Clean up shared items even when expiry was detected outside doSync().
        await cleanupSharedData();
      }
      return null;
    }
    const d = await res.json();
    const s = {
      access_token:  d.access_token,
      refresh_token: d.refresh_token,
      expires_at:    Date.now() + d.expires_in * 1000,
      user: { id: d.user.id, email: d.user.email },
    };
    // Before writing, verify that the session in storage is still the one we
    // refreshed (same refresh_token).  If it was cleared (sign-out, erase) or
    // replaced by a new sign-in while the HTTP call was in flight, discard the
    // result rather than overwriting the new state.
    const current = await loadSession();
    if (!current || current.refresh_token !== currentRefreshToken) return null;
    s.signInId = current.signInId;
    await saveSession(s); // also persists lastSignedInEmail and clears signOutReason
    return s;
  }

  // ── Public API ─────────────────────────────────────────────────────────────

  async function getSession() {
    return loadSession();
  }

  async function getAccessToken() {
    // In popup/content-script contexts (window exists), delegate to the background
    // SW via message passing. This ensures only one context ever calls refreshToken()
    // at a time, preventing concurrent refresh races that trigger Supabase's
    // token-reuse detection and revoke the entire session.
    if (typeof window !== 'undefined') {
      return new Promise((resolve, reject) => {
        chrome.runtime.sendMessage({ action: 'getAccessToken' }, resp => {
          if (chrome.runtime.lastError || !resp || resp.retryable) {
            // A missing reply or a failed refresh cannot confirm expiry.
            reject(new Error('Could not reach the auth server. Try again.'));
            return;
          }
          resolve(resp?.token ?? null);
        });
      });
    }
    // Background SW path: perform the refresh directly.
    // We also serialise here: multiple concurrent callers (alarm handlers,
    // refreshNotices, resolveIconUrls…) can all see an expired token and race
    // to call refreshToken().  A shared promise ensures only one HTTP call runs.
    const s = await loadSession();
    if (!s) return null;
    if (Date.now() > s.expires_at - 60000) {
      if (!_refreshInFlight) {
        _refreshInFlight = refreshToken(s.refresh_token)
          .finally(() => { _refreshInFlight = null; });
      }
      const refreshed = await _refreshInFlight;
      if (refreshed) return refreshed.access_token;
      // Null means the worker expired the session or discarded a stale
      // result. If another session exists, ask callers to retry.
      const still = await loadSession();
      if (still) throw new Error('Could not reach the auth server. Try again.');
      return null; // session gone — permanent failure already recorded
    }
    return s.access_token;
  }

  async function signInWithGoogle() {
    const redirectUrl = chrome.identity.getRedirectURL();
    const authUrl = `${URL_BASE}/auth/v1/authorize`
      + `?provider=google`
      + `&redirect_to=${encodeURIComponent(redirectUrl)}`
      + `&apikey=${ANON_KEY}`
      + `&flow_type=implicit`;

    return new Promise((resolve, reject) => {
      chrome.identity.launchWebAuthFlow({ url: authUrl, interactive: true }, async responseUrl => {
        if (chrome.runtime.lastError || !responseUrl) {
          reject(new Error(chrome.runtime.lastError?.message ?? 'Cancelled'));
          return;
        }
        try {
          const params       = new URLSearchParams(new URL(responseUrl).hash.slice(1));
          const access_token  = params.get('access_token');
          const refresh_token = params.get('refresh_token');
          const expires_in    = parseInt(params.get('expires_in') ?? '3600', 10);

          if (!access_token) { reject(new Error('No token in response')); return; }

          const userRes = await fetch(`${URL_BASE}/auth/v1/user`, {
            headers: { Authorization: `Bearer ${access_token}`, apikey: ANON_KEY },
          });
          const user = await userRes.json();

          const session = {
            access_token, refresh_token,
            expires_at: Date.now() + expires_in * 1000,
            user: { id: user.id, email: user.email },
          };
          await saveSession(session);
          resolve(session);
        } catch (e) { reject(e); }
      });
    });
  }

  // Sends the sign-in email (creates the account when it's new). Its link
  // signs in on the website; the extension uses the code it carries.
  async function sendEmailCode(email) {
    const res = await fetch(`${URL_BASE}/auth/v1/otp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: ANON_KEY },
      body: JSON.stringify({ email, create_user: true }),
    });
    if (!res.ok) throw new Error(await authError(res, 'Could not send the email'));
  }

  async function verifyEmailCode(email, token) {
    const res = await fetch(`${URL_BASE}/auth/v1/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: ANON_KEY },
      body: JSON.stringify({ type: 'email', email, token }),
    });
    if (!res.ok) throw new Error(await authError(res, 'That code didn\'t work'));
    const d = await res.json();
    const session = {
      access_token:  d.access_token,
      refresh_token: d.refresh_token,
      expires_at:    Date.now() + d.expires_in * 1000,
      user: { id: d.user.id, email: d.user.email },
    };
    await saveSession(session);
    return session;
  }

  // Supabase's message for a failed auth call (rate limit, expired code…).
  async function authError(res, fallback) {
    if (res.status === 429) return 'Too many attempts. Wait a minute and try again.';
    try {
      const d = await res.json();
      const msg = d.msg || d.error_description || d.message;
      if (/expired|invalid/i.test(msg || '')) return 'That code is wrong or expired. Check the latest email, or send a new one.';
      return msg || fallback;
    } catch { return fallback; }
  }

  // Shared teardown of team/shared-item data: called by both explicit sign-out
  // and session expiry, without a remote logout request on the expiry path.
  // Under the vault lock, which every write of these takes after checking the
  // session (cloudSync.js): one under way lands before this, or not at all.
  async function cleanupSharedData() {
    try {
      await navigator.locks.request('otpilot-vault', async () => {
        const all = await chrome.storage.local.get(null);
        await chrome.storage.local.remove(Object.keys(all).filter(k => k.startsWith('sr:') || k === 'sharesWithMe' || k === 'sharesPublished'));
        await chrome.storage.session.remove(['shareKeys', 'collectionKeys', 'sharedKeysOf', 'sharedKeysReady']);
      });
    } catch { /* storage unavailable */ }
  }

  // Called when the caller detects that the session is permanently dead (a 401
  // from the API that couldn't be a transient failure) but the user did NOT
  // explicitly sign out.  Clears the session and shared data, writes 'expired'
  // only if no reason is already set so the refresh path's value is preserved.
  // `account`: the one the refused request was for. Its late 401 never ends a
  // session signed in since.
  async function clearExpiredSession(account) {
    if (account) {
      const { [STORE_KEY]: now } = await chrome.storage.local.get(STORE_KEY);
      if (now && (now.user?.id !== account.user || now.signInId !== account.signInId)) return;
    }
    await clearSession();
    await cleanupSharedData();
    const { signOutReason } = await chrome.storage.local.get('signOutReason').catch(() => ({}));
    if (!signOutReason) {
      await chrome.storage.local.set({ signOutReason: 'expired' }).catch(() => {});
    }
  }

  async function signOut() {
    // Remote logout is best effort, including obtaining a token. Signing out
    // on this browser must still work when the auth server is unreachable.
    try {
      const token = await getAccessToken();
      if (token) {
        await fetch(`${URL_BASE}/auth/v1/logout`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, apikey: ANON_KEY },
        });
      }
    } catch { /* continue with local sign-out */ }
    await clearSession();
    await chrome.storage.local.set({ signOutReason: 'signed-out' }).catch(() => {});
    // What the account could open as a team member — items shared with it,
    // collection and share keys — goes with it: another account signing in
    // here must not get it (autofill included).
    await cleanupSharedData();
  }

  return { getSession, getAccessToken, signInWithGoogle, sendEmailCode, verifyEmailCode, signOut, clearExpiredSession, cacheSession };
})();
