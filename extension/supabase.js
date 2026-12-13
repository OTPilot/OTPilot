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
    _memSession = s;
    return new Promise(r => chrome.storage.local.set({ [STORE_KEY]: s }, r));
  }
  function clearSession() {
    _memSession = null;
    return new Promise(r => chrome.storage.local.remove([STORE_KEY], r));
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
      // Permanent auth failure (expired/revoked token) — clear dead session so
      // getSession() returns null and the UI shows the sign-in screen.
      // On transient errors (5xx, network) we leave the session intact to retry.
      if (res.status === 400 || res.status === 401) {
        await clearSession();
        await chrome.storage.local.set({ signOutReason: 'expired' }).catch(() => {});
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
    await saveSession(s);
    // Persist the email so the sign-in screen can greet the user by name even
    // after they sign out (not a secret; it's what they typed / chose).
    if (s.user?.email) {
      await chrome.storage.local.set({ lastSignedInEmail: s.user.email }).catch(() => {});
    }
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
      return new Promise(resolve => {
        chrome.runtime.sendMessage({ action: 'getAccessToken' }, resp => {
          if (chrome.runtime.lastError) { resolve(null); return; }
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
      return refreshed?.access_token ?? null;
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

  async function signOut() {
    const token = await getAccessToken();
    if (token) {
      await fetch(`${URL_BASE}/auth/v1/logout`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, apikey: ANON_KEY },
      }).catch(() => {});
    }
    await clearSession();
    await chrome.storage.local.set({ signOutReason: 'signed-out' }).catch(() => {});
    // What the account could open as a team member — items shared with it,
    // collection and share keys — goes with it: another account signing in
    // here must not get it (autofill included).
    try {
      const all = await chrome.storage.local.get(null);
      await chrome.storage.local.remove(Object.keys(all).filter(k => k.startsWith('sr:') || k === 'sharesWithMe' || k === 'sharesPublished'));
      await chrome.storage.session.remove(['shareKeys', 'collectionKeys']);
    } catch { /* storage unavailable */ }
  }

  return { getSession, getAccessToken, signInWithGoogle, sendEmailCode, verifyEmailCode, signOut, cacheSession };
})();
