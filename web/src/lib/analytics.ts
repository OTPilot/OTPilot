/**
 * analytics.ts — single point of contact with gtag.
 *
 * Rules:
 * - Never accessed at module-level in SSR/prerender (no top-level `window`).
 * - Never sends PII: no email, user id, item names, team names.
 * - URLs are sanitised before being sent (tokens, pairing ids and fragments stripped).
 * - utm_*, gclid and ref query param values are passed through as-is (attribution).
 * - track() / trackPageView() are silent until enableMeasurement() is called.
 * - No side-effects on import.
 */

// ─── URL sanitisation ────────────────────────────────────────────────────────

const ALLOWED_QUERY_PARAMS = new Set(['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'gclid', 'ref'])

/**
 * Decode a URL pathname safely (handles %-encoded segments; never throws).
 * React Router decodes path segments when matching, so a token like
 * %2Fabc that round-trips through the router arrives decoded; we normalise
 * before redacting so both encoded and decoded forms are caught.
 */
export function decodePathSafely(pathname: string): string {
  try { return decodeURIComponent(pathname) } catch { return pathname }
}

/** Redact a path that may carry a secret or id segment (case-insensitive). */
function sanitisePath(pathname: string): string {
  const decoded = decodePathSafely(pathname)
  // /teams/accept/<token>  →  /teams/accept/[token]  (case-insensitive match)
  return decoded.replace(/^(\/teams\/accept\/)([^/]+)(.*)/i, '$1[token]$3')
}

/** Remove non-allowlisted query params and strip the fragment entirely. */
function sanitiseSearch(search: string): string {
  if (!search) return ''
  const params = new URLSearchParams(search)
  for (const key of [...params.keys()]) {
    if (!ALLOWED_QUERY_PARAMS.has(key)) params.delete(key)
  }
  const out = params.toString()
  return out ? `?${out}` : ''
}

/** Full safe URL string to send as page_location. */
export function sanitiseUrl(raw: string): string {
  try {
    const u = new URL(raw, 'https://otpilot.app')
    // Fragment is intentionally dropped (Supabase puts tokens there).
    return u.origin + sanitisePath(u.pathname) + sanitiseSearch(u.search)
  } catch {
    return 'https://otpilot.app/'
  }
}

/** Safe pathname + sanitised search (no origin, no fragment). */
export function sanitisePath2(raw: string): string {
  try {
    const u = new URL(raw, 'https://otpilot.app')
    return sanitisePath(u.pathname) + sanitiseSearch(u.search)
  } catch {
    return '/'
  }
}

/**
 * Sanitise document.referrer before sending it to GA:
 * - Same-origin referrers go through the full URL sanitiser (strip tokens).
 * - Cross-origin referrers are truncated to just the origin (no path/query).
 * - Empty / data: / blob: → empty string.
 */
export function sanitiseReferrer(referrer: string): string {
  if (!referrer) return ''
  try {
    const u = new URL(referrer)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return ''
    const ownOrigin = typeof g['location'] !== 'undefined'
      ? (g['location'] as Location).origin
      : 'https://otpilot.app'
    if (u.origin === ownOrigin) {
      // Same-origin: apply full sanitisation.
      return sanitiseUrl(referrer)
    }
    // Cross-origin: return only the origin (no path/query/fragment).
    return u.origin
  } catch {
    return ''
  }
}

// ─── Page type ────────────────────────────────────────────────────────────────

export type PageType = 'landing' | 'guide' | 'comparison' | 'legal' | 'dashboard' | 'auth' | 'agents' | 'other'

export function getPageType(pathname: string): PageType {
  if (pathname === '/') return 'landing'
  if (pathname.startsWith('/dashboard')) return 'dashboard'
  // /auth/* but NOT /authy (the comparison page)
  if (pathname.startsWith('/auth/') || pathname === '/auth') return 'auth'
  if (pathname.startsWith('/agents') || pathname.startsWith('/ai-agents') || pathname.startsWith('/2fa-for-ai-agents')) return 'agents'
  if (['/privacy', '/tos', '/gdpr', '/refunds', '/security'].includes(pathname)) return 'legal'
  // Comparison pages: check before guide prefixes (some paths start with guide-ish words)
  if (pathname.includes('-vs-') || pathname.includes('-alternative')) return 'comparison'
  // Guides: /guides/* or known top-level guide prefixes (see guides.ts)
  if (pathname.startsWith('/guides/') || pathname.startsWith('/google-') || pathname.startsWith('/authy') ||
      pathname.startsWith('/1password') || pathname.startsWith('/bitwarden') || pathname.startsWith('/keeper') ||
      pathname.startsWith('/dashlane') || pathname.startsWith('/lastpass') || pathname.startsWith('/autofill') ||
      pathname.startsWith('/two-factor') || pathname.startsWith('/totp') || pathname.startsWith('/how-to') ||
      pathname.startsWith('/authenticator-extension') || pathname.startsWith('/ai-agent-password-manager')) return 'guide'
  return 'other'
}

// ─── Gtag helpers ─────────────────────────────────────────────────────────────

type GtagFn = (...args: unknown[]) => void

// Use globalThis so unit tests in Node can inject gtag/dataLayer/localStorage
// by setting globalThis.gtag etc., without needing jsdom.
const g = globalThis as Record<string, unknown>

function isBrowser(): boolean {
  return typeof g['window'] !== 'undefined'
}

function getGtag(): GtagFn | null {
  if (!isBrowser()) return null
  return typeof g['gtag'] === 'function' ? (g['gtag'] as GtagFn) : null
}

function getDataLayer(): unknown[] | null {
  if (!isBrowser()) return null
  return Array.isArray(g['dataLayer']) ? (g['dataLayer'] as unknown[]) : null
}

// ─── Measurement state ────────────────────────────────────────────────────────

/**
 * Measurement is enabled when:
 *   - The GA script is loaded (outside EEA, or EEA with Accept), AND
 *   - The user hasn't rejected.
 * track() / trackPageView() are silent until enableMeasurement() is called.
 */
let _measurementEnabled = false

export function isMeasurementEnabled(): boolean { return _measurementEnabled }

/** Set measurement state directly — for unit tests only. */
export function _setMeasurementEnabledForTest(v: boolean) { _measurementEnabled = v }

/**
 * Load the GA script (if not already loaded), set safe page context, and send
 * the current page_view. Called by:
 *   - ConsentBanner's Accept handler.
 *   - main.tsx on startup when a 'granted' choice is already saved.
 *   - main.tsx on startup when outside the EEA (geo-based decision in the hook).
 */
export function enableMeasurement(gaId: string) {
  if (!isBrowser()) return
  _measurementEnabled = true
  const gtag = getGtag()
  const dl = getDataLayer()
  if (!gtag && !dl) return

  // 1. Update consent to granted.
  const consentUpdate = {
    analytics_storage: 'granted',
    ad_storage: 'denied',
    ad_user_data: 'denied',
    ad_personalization: 'denied',
  }
  if (gtag) {
    gtag('consent', 'update', consentUpdate)
    // 2. Set safe page context BEFORE config so the first hit is clean.
    const loc = isBrowser() ? (g['location'] as Location | undefined) : undefined
    if (loc) {
      const safeLocation = sanitiseUrl(loc.href)
      const safeRef = sanitiseReferrer(String((g['document'] as Document | undefined)?.referrer ?? ''))
      gtag('set', {
        page_location: safeLocation,
        page_referrer: safeRef,
      })
    }
    // 3. Config (no page_view — we fire it ourselves below).
    gtag('js', new Date())
    gtag('config', gaId, { send_page_view: false, history_based_change: false })
    // 4. Load the script if not already present.
    if (!(g['__otpilotGaLoaded'] as boolean)) {
      g['__otpilotGaLoaded'] = true
      const s = document.createElement('script')
      s.async = true
      s.src = `https://www.googletagmanager.com/gtag/js?id=${gaId}`
      document.head.appendChild(s)
    }
    // 5. Send the page_view for the current page.
    trackPageView(isBrowser() ? (g['location'] as Location).href : 'https://otpilot.app/')
  } else if (dl) {
    dl.push({ event: 'consent', consentArg: 'update', ...consentUpdate })
  }
}

// ─── Consent ─────────────────────────────────────────────────────────────────

export type ConsentChoice = 'granted' | 'denied' | null

const CONSENT_KEY = 'otpilot_consent'
const CONSENT_TTL_MS = 365 * 24 * 60 * 60 * 1000 // 12 months

function getLocalStorage(): Storage | null {
  try { return (g['localStorage'] as Storage | undefined) ?? null } catch { return null }
}

export function getSessionStorage(): Storage | null {
  try { return (g['sessionStorage'] as Storage | undefined) ?? null } catch { return null }
}

export function readConsentChoice(): ConsentChoice {
  if (!isBrowser()) return null
  try {
    const ls = getLocalStorage()
    if (!ls) return null
    const raw = ls.getItem(CONSENT_KEY)
    if (!raw) return null
    const { value, at } = JSON.parse(raw) as { value: ConsentChoice; at: number }
    if (Date.now() - at > CONSENT_TTL_MS) { ls.removeItem(CONSENT_KEY); return null }
    return value
  } catch {
    return null
  }
}

export function saveConsentChoice(choice: 'granted' | 'denied') {
  if (!isBrowser()) return
  try {
    getLocalStorage()?.setItem(CONSENT_KEY, JSON.stringify({ value: choice, at: Date.now() }))
  } catch { /* private mode */ }
}

export function clearConsentChoice() {
  if (!isBrowser()) return
  try { getLocalStorage()?.removeItem(CONSENT_KEY) } catch { /* ignore */ }
}

export function applyConsent(choice: 'granted' | 'denied') {
  const gtag = getGtag()
  const dl = getDataLayer()
  if (!gtag && !dl) return
  const update = {
    analytics_storage: choice,
    // Ads storage is always denied (no ads).
    ad_storage: 'denied',
    ad_user_data: 'denied',
    ad_personalization: 'denied',
  }
  if (gtag) {
    gtag('consent', 'update', update)
  } else if (dl) {
    dl.push({ event: 'consent', consentArg: 'update', ...update })
  }
  saveConsentChoice(choice)
}

// ─── Page view ────────────────────────────────────────────────────────────────

export function trackPageView(url: string, referrer?: string) {
  if (!_measurementEnabled) return
  const gtag = getGtag()
  if (!gtag) return
  const safe = sanitiseUrl(url)
  const safeU = new URL(safe, 'https://otpilot.app')
  const safePath = sanitisePath2(safeU.pathname + safeU.search)
  const pageType = getPageType(safeU.pathname)
  const safeRef = sanitiseReferrer(
    referrer ?? (isBrowser() ? String((g['document'] as Document | undefined)?.referrer ?? '') : '')
  )
  // Fix page_location, page_path and page_referrer globally so all subsequent
  // events (including those fired by gtag automatically) use safe values.
  gtag('set', {
    page_location: safe,
    page_path: safePath,
    page_referrer: safeRef,
  })
  gtag('event', 'page_view', {
    page_location: safe,
    page_path: safePath,
    page_referrer: safeRef,
    page_type: pageType,
  })
}

// ─── Generic event ────────────────────────────────────────────────────────────

export function track(event: string, params?: Record<string, unknown>) {
  if (!_measurementEnabled) return
  const gtag = getGtag()
  if (!gtag) return
  gtag('event', event, params ?? {})
}

// ─── User property ────────────────────────────────────────────────────────────

export function setUserPlan(plan: string) {
  const gtag = getGtag()
  if (!gtag) return
  gtag('set', 'user_properties', { plan })
}

// ─── Auth event: sign_up / login (shared classifier) ─────────────────────────

/**
 * Shared classifier for sign_up / login analytics events.
 * Called with a successful sync-user response anywhere it runs:
 * DashboardLayout, AgentConnect, AcceptInvite.
 *
 * Deduplication: keyed on `userId + lastSignInAt` in localStorage.
 * This covers the same session across tabs and pages, without silencing
 * the next real sign-in.
 */
export function classifyAndTrackAuth(
  userId: string,
  lastSignInAt: string | null | undefined,
  isNewUser: boolean,
  trialActive: boolean,
  trialEndsAt: string | null | undefined,
) {
  const ls = getLocalStorage()
  if (!ls) return
  const dedupKey = 'otpilot_auth_sent'
  const sessionKey = `${userId}:${lastSignInAt ?? ''}`
  if (ls.getItem(dedupKey) === sessionKey) return
  ls.setItem(dedupKey, sessionKey)
  const ss = getSessionStorage()
  const method = (ss?.getItem('otpilot_signin_method') as 'google' | 'email' | null) ?? 'email'
  if (isNewUser) {
    track('sign_up', { method })
    if (trialActive && trialEndsAt) {
      track('trial_start')
    }
  } else {
    track('login', { method })
  }
}

// ─── Purchase return handler ──────────────────────────────────────────────────

/**
 * Valid Stripe Checkout session id: cs_(test|live)_<alphanum>.
 */
const CS_ID_RE = /^cs_(test|live)_[A-Za-z0-9]+$/

export type PurchasePending = {
  session_id: string   // the id the server gave us at checkout creation
  plan: string
  billing_period: string
  value: number
}

const PENDING_KEY = 'otpilot_checkout_pending'
const SENT_KEY = 'otpilot_purchase_sent'

export function savePurchasePending(pending: PurchasePending) {
  try { getLocalStorage()?.setItem(PENDING_KEY, JSON.stringify(pending)) } catch { /* ignore */ }
}

/**
 * Handle a Stripe Checkout return: validate the session_id from the URL
 * against the pending record, dedupe, fire purchase, and clean the URL.
 *
 * @param searchParams  Current URL search string (window.location.search)
 * @param navigate      Function to update the URL (router's navigate or history.replaceState wrapper)
 * @returns true if a purchase event was fired
 */
export function handlePurchaseReturn(
  searchParams: string,
  replaceUrl: (search: string) => void,
): boolean {
  const params = new URLSearchParams(searchParams)
  const sessionId = params.get('session_id') ?? ''
  const hasUpgraded = params.get('upgraded') === '1'
  if (!hasUpgraded && !sessionId) return false

  // Always clean the URL (remove session_id + upgraded), preserving the rest.
  params.delete('session_id')
  params.delete('upgraded')
  replaceUrl(params.toString())

  if (!CS_ID_RE.test(sessionId)) return false

  // Load and validate the pending record.
  let pending: PurchasePending | null = null
  try {
    const raw = getLocalStorage()?.getItem(PENDING_KEY)
    if (raw) pending = JSON.parse(raw) as PurchasePending
  } catch { /* ignore */ }

  if (!pending) return false
  // Verify this session_id matches what we initiated.
  if (pending.session_id !== sessionId) return false

  // Deduplicate by session id.
  let sentIds: string[] = []
  try { sentIds = JSON.parse(getLocalStorage()?.getItem(SENT_KEY) ?? '[]') } catch { /* ignore */ }
  if (sentIds.includes(sessionId)) return false

  track('purchase', {
    transaction_id: sessionId,
    value: pending.value,
    currency: 'USD',
    plan: pending.plan,
    billing_period: pending.billing_period,
  })

  sentIds.push(sessionId)
  try { getLocalStorage()?.setItem(SENT_KEY, JSON.stringify(sentIds.slice(-20))) } catch { /* ignore */ }
  try { getLocalStorage()?.removeItem(PENDING_KEY) } catch { /* ignore */ }
  return true
}

// ─── EEA/UK/CH detection for consent banner ──────────────────────────────────

/** Countries that require the consent banner (EEA + UK + CH). */
const CONSENT_COUNTRIES = new Set([
  // EU member states
  'AT','BE','BG','CY','CZ','DE','DK','EE','ES','FI','FR','GR','HR','HU',
  'IE','IT','LT','LU','LV','MT','NL','PL','PT','RO','SE','SI','SK',
  // EEA non-EU
  'IS','LI','NO',
  // UK and Switzerland
  'GB','CH',
])

/** Returns true if the visitor is in the EU/EEA/UK/CH based on country code. */
export function isConsentRequired(country: string | null | undefined): boolean {
  if (!country) return isConsentRequiredByTimezone()
  return CONSENT_COUNTRIES.has(country.toUpperCase())
}

/** Fallback: infer from IANA timezone (Europe/*) when no country code is available. */
export function isConsentRequiredByTimezone(): boolean {
  if (typeof Intl === 'undefined') return false
  try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone
    return tz.startsWith('Europe/')
  } catch {
    return false
  }
}
