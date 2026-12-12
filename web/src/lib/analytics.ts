/**
 * analytics.ts — single point of contact with gtag.
 *
 * Rules:
 * - Never accessed at module-level in SSR/prerender (no top-level `window`).
 * - Never sends PII: no email, user id, item names, team names.
 * - URLs are sanitised before being sent (tokens, pairing ids and fragments stripped).
 * - utm_*, gclid and ref query param values are passed through as-is (attribution).
 * - Measurement states: 'pending' | 'enabled' | 'disabled'.
 * - track() / trackPageView() in 'pending': buffered (max 20); flushed on enable, dropped on disable.
 * - track() / trackPageView() in 'disabled': no-op.
 * - No side-effects on import.
 */

// ─── URL sanitisation ────────────────────────────────────────────────────────

const ALLOWED_QUERY_PARAMS = new Set([
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content',
  'gclid', 'ref',
])

/**
 * Decode a URL pathname safely (handles %-encoded segments; never throws).
 * React Router decodes path segments when matching, so a token like
 * %2Fabc that round-trips through the router arrives decoded; we normalise
 * before redacting so both encoded and decoded forms are caught.
 */
export function decodePathSafely(pathname: string): string {
  try { return decodeURIComponent(pathname) } catch { return pathname }
}

/**
 * Sanitise a URL pathname by splitting into segments, decoding each for
 * comparison, and redacting any segment that follows a known sentinel pair.
 *
 * /teams/accept/<token>  →  /teams/accept/[token]
 * /agents/pair/<id>      →  /agents/pair/[token]
 *
 * Returns the canonical path with the redacted segment and nothing after it.
 * This is correct: everything after the token is either empty or irrelevant.
 */
export function sanitisePathBySegments(pathname: string): string {
  if (!pathname) return '/'
  const rawParts = pathname.split('/')
  const decoded = rawParts.map(decodePathSafely)

  // Sentinel pairs: when these two consecutive segments appear, the next is a token.
  const SENTINELS: [string, string][] = [
    ['teams', 'accept'],
    ['agents', 'pair'],
  ]

  for (const [a, b] of SENTINELS) {
    const idx = decoded.findIndex(
      (seg, i) =>
        seg.toLowerCase() === a &&
        decoded[i + 1]?.toLowerCase() === b,
    )
    if (idx !== -1 && rawParts[idx + 2] !== undefined) {
      // Reconstruct the path using the original decoded segments before the
      // sentinel pair, then the two lowercase sentinel segments, then [token].
      const prefix = decoded.slice(1, idx).map(s => s)
      const result = [...prefix, a, b, '[token]']
      return '/' + result.join('/')
    }
  }

  return '/' + decoded.slice(1).join('/')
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
    return u.origin + sanitisePathBySegments(u.pathname) + sanitiseSearch(u.search)
  } catch {
    return 'https://otpilot.app/'
  }
}

/** Safe pathname + sanitised search (no origin, no fragment). */
export function sanitisePath2(raw: string): string {
  try {
    const u = new URL(raw, 'https://otpilot.app')
    return sanitisePathBySegments(u.pathname) + sanitiseSearch(u.search)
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

export type PageType =
  | 'landing'
  | 'guide'
  | 'comparison'
  | 'legal'
  | 'dashboard'
  | 'auth'
  | 'agents'
  | 'other'

export function getPageType(pathname: string): PageType {
  if (pathname === '/') return 'landing'
  if (pathname.startsWith('/dashboard')) return 'dashboard'
  if (pathname.startsWith('/auth/') || pathname === '/auth') return 'auth'
  if (
    pathname.startsWith('/agents') ||
    pathname.startsWith('/ai-agents') ||
    pathname.startsWith('/2fa-for-ai-agents')
  )
    return 'agents'
  if (['/privacy', '/tos', '/gdpr', '/refunds', '/security'].includes(pathname)) return 'legal'
  if (pathname.includes('-vs-') || pathname.includes('-alternative')) return 'comparison'
  if (
    pathname.startsWith('/guides/') ||
    pathname.startsWith('/google-') ||
    pathname.startsWith('/authy') ||
    pathname.startsWith('/1password') ||
    pathname.startsWith('/bitwarden') ||
    pathname.startsWith('/keeper') ||
    pathname.startsWith('/dashlane') ||
    pathname.startsWith('/lastpass') ||
    pathname.startsWith('/autofill') ||
    pathname.startsWith('/two-factor') ||
    pathname.startsWith('/totp') ||
    pathname.startsWith('/how-to') ||
    pathname.startsWith('/authenticator-extension') ||
    pathname.startsWith('/ai-agent-password-manager')
  )
    return 'guide'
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

// ─── Measurement state (pending | enabled | disabled) ────────────────────────

type MeasurementState = 'pending' | 'enabled' | 'disabled'

let _state: MeasurementState = 'pending'

/** Buffered calls while state is 'pending'. Max 20 entries. */
const MAX_BUFFER = 20
interface BufferedCall {
  kind: 'event' | 'page_view'
  event?: string
  params?: Record<string, unknown>
  url?: string
  referrer?: string
}
const _pendingBuffer: BufferedCall[] = []

export function isMeasurementEnabled(): boolean { return _state === 'enabled' }
export function getMeasurementState(): MeasurementState { return _state }

/** Set measurement state directly — for unit tests only. */
export function _setMeasurementStateForTest(s: MeasurementState) {
  _state = s
  _pendingBuffer.length = 0
  _lastPageLocation = '' // reset consecutive page_view dedupe
}

// ─── Last page_view dedup ─────────────────────────────────────────────────────

/** Deduplicate consecutive page_view calls for the same sanitised location. */
let _lastPageLocation = ''

// ─── enableMeasurement ───────────────────────────────────────────────────────

/**
 * Enable measurement: set safe page context, load the GA script (once), and
 * flush the pending buffer. Idempotent: calling it again only issues a consent
 * update (the script and config are skipped).
 *
 * Called by:
 *   - main.tsx on startup when outside EEA or when a 'granted' choice is saved.
 *   - ConsentBanner's Accept handler.
 *   - resolveConsent() (the shared promise).
 */
export function enableMeasurement(gaId: string) {
  if (!isBrowser()) return

  if (_state === 'enabled') {
    // Already running: just refresh the consent grant (idempotent).
    const gtag = getGtag()
    if (gtag) {
      gtag('consent', 'update', {
        analytics_storage: 'granted',
        ad_storage: 'denied',
        ad_user_data: 'denied',
        ad_personalization: 'denied',
      })
    }
    return
  }

  _state = 'enabled'

  const gtag = getGtag()
  const dl = getDataLayer()

  if (!gtag && !dl) return

  const consentUpdate = {
    analytics_storage: 'granted',
    ad_storage: 'denied',
    ad_user_data: 'denied',
    ad_personalization: 'denied',
  }

  if (gtag) {
    gtag('consent', 'update', consentUpdate)

    // Set safe page context BEFORE config so the first hit uses clean values.
    const loc = g['location'] as Location | undefined
    if (loc) {
      const safeLocation = sanitiseUrl(loc.href)
      const safeRef = sanitiseReferrer(
        String((g['document'] as Document | undefined)?.referrer ?? ''),
      )
      gtag('set', { page_location: safeLocation, page_referrer: safeRef })
    }

    // Config (no auto page_view — we fire it ourselves).
    gtag('js', new Date())
    gtag('config', gaId, { send_page_view: false, history_based_change: false })

    // Load the script once.
    if (!(g['__otpilotGaLoaded'] as boolean)) {
      g['__otpilotGaLoaded'] = true
      const s = (g['document'] as Document).createElement('script')
      s.async = true
      s.src = `https://www.googletagmanager.com/gtag/js?id=${gaId}`
      ;(g['document'] as Document).head.appendChild(s)
    }
  } else if (dl) {
    dl.push({ event: 'consent', consentArg: 'update', ...consentUpdate })
  }

  // Flush the pending buffer in order.
  const toFlush = _pendingBuffer.splice(0)
  for (const call of toFlush) {
    if (call.kind === 'page_view') {
      _trackPageViewNow(call.url ?? '', call.referrer)
    } else if (call.event) {
      _trackEventNow(call.event, call.params)
    }
  }

  // After flushing, send the current page_view if it wasn't already in the
  // buffer (e.g. the user accepted via Cookie settings on a page navigated to
  // while in 'disabled' state — the router fired trackPageView but it was
  // dropped, so nothing was buffered). The dedupe check on _lastPageLocation
  // prevents double-firing when the page_view was already flushed above.
  if (isBrowser()) {
    const loc = g['location'] as Location | undefined
    if (loc) _trackPageViewNow(loc.href)
  }
}

export function disableMeasurement() {
  _state = 'disabled'
  _pendingBuffer.length = 0
}

// ─── Internal emit helpers (bypass state check) ───────────────────────────────

function _trackEventNow(event: string, params?: Record<string, unknown>) {
  const gtag = getGtag()
  if (!gtag) return
  gtag('event', event, params ?? {})
}

function _trackPageViewNow(url: string, referrer?: string) {
  const gtag = getGtag()
  if (!gtag) return
  const safe = sanitiseUrl(url)
  if (safe === _lastPageLocation) return // consecutive dedupe
  _lastPageLocation = safe
  const safeU = new URL(safe, 'https://otpilot.app')
  const safePath = sanitisePath2(safeU.pathname + safeU.search)
  const pageType = getPageType(safeU.pathname)
  const safeRef = sanitiseReferrer(
    referrer ?? (isBrowser() ? String((g['document'] as Document | undefined)?.referrer ?? '') : ''),
  )
  gtag('set', { page_location: safe, page_path: safePath, page_referrer: safeRef })
  gtag('event', 'page_view', {
    page_location: safe,
    page_path: safePath,
    page_referrer: safeRef,
    page_type: pageType,
  })
}

// ─── Public page_view + event API ─────────────────────────────────────────────

export function trackPageView(url: string, referrer?: string): 'sent' | 'buffered' | 'dropped' {
  if (_state === 'disabled') return 'dropped'
  if (_state === 'pending') {
    if (_pendingBuffer.length < MAX_BUFFER) {
      _pendingBuffer.push({ kind: 'page_view', url, referrer })
      return 'buffered'
    }
    return 'dropped'
  }
  _trackPageViewNow(url, referrer)
  return 'sent'
}

/**
 * Track an analytics event.
 * Returns:
 *   'sent'     — delivered to gtag immediately.
 *   'buffered' — queued in the pending buffer (will be flushed on enable).
 *   'dropped'  — not sent (state disabled, or buffer full).
 */
export function track(event: string, params?: Record<string, unknown>): 'sent' | 'buffered' | 'dropped' {
  if (_state === 'disabled') return 'dropped'
  if (_state === 'pending') {
    if (_pendingBuffer.length < MAX_BUFFER) {
      _pendingBuffer.push({ kind: 'event', event, params })
      return 'buffered'
    }
    return 'dropped' // buffer full
  }
  _trackEventNow(event, params)
  return 'sent'
}

// ─── User property ────────────────────────────────────────────────────────────

export function setUserPlan(plan: string) {
  const gtag = getGtag()
  if (!gtag) return
  gtag('set', 'user_properties', { plan })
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

// ─── EEA/UK/CH detection ──────────────────────────────────────────────────────

/** Countries that require the consent banner (EEA + UK + CH). */
const CONSENT_COUNTRIES = new Set([
  // EU member states
  'AT', 'BE', 'BG', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR', 'GR',
  'HR', 'HU', 'IE', 'IT', 'LT', 'LU', 'LV', 'MT', 'NL', 'PL', 'PT', 'RO',
  'SE', 'SI', 'SK',
  // EEA non-EU
  'IS', 'LI', 'NO',
  // UK and Switzerland
  'GB', 'CH',
])

/** Country code is valid if it is exactly two uppercase ASCII letters. */
export function isValidCountryCode(code: string | null | undefined): code is string {
  return typeof code === 'string' && /^[A-Z]{2}$/.test(code)
}

/** Returns true if the visitor is in the EU/EEA/UK/CH based on country code. */
export function isConsentRequired(country: string | null | undefined): boolean {
  const upper = typeof country === 'string' ? country.toUpperCase() : ''
  if (!isValidCountryCode(upper)) return isConsentRequiredByTimezone()
  return CONSENT_COUNTRIES.has(upper)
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

// ─── Shared geo + consent decision (one promise, shared by main.tsx + banner) ─

/**
 * Resolves to 'required' | 'not-required' based on geo (1.5 s timeout,
 * includes response body read) with timezone as fallback.
 *
 * Valid country code = exactly two uppercase ASCII letters (after normalisation).
 * Any other value → timezone fallback.
 *
 * The promise is created lazily once and shared between main.tsx and
 * ConsentBanner so geo is fetched exactly once per page load.
 */
let _geoPromise: Promise<'required' | 'not-required'> | null = null

export function resolveConsent(): Promise<'required' | 'not-required'> {
  if (_geoPromise) return _geoPromise
  _geoPromise = (async () => {
    const ctrl = new AbortController()
    const tid = setTimeout(() => ctrl.abort(), 1500)
    try {
      const r = await fetch('/api/geo', { signal: ctrl.signal })
      if (r.ok) {
        // Keep the timer running through body read so it covers slow transfers.
        const j = await r.json()
        const raw: unknown = j?.country
        const country = typeof raw === 'string' ? raw.toUpperCase() : null
        if (isValidCountryCode(country)) {
          return CONSENT_COUNTRIES.has(country) ? 'required' : 'not-required'
        }
      }
    } catch {
      // Timeout (abort), network error, or JSON parse failure — fall through.
    } finally {
      clearTimeout(tid)
    }
    return isConsentRequiredByTimezone() ? 'required' : 'not-required'
  })()
  return _geoPromise
}

/** Reset the shared geo promise — for unit tests only. */
export function _resetGeoPromiseForTest() { _geoPromise = null }

// ─── Auth event: sign_up / login (shared classifier) ─────────────────────────

/**
 * Shared classifier for sign_up / login analytics events.
 *
 * Deduplication: keyed on `userId + lastSignInAt` in localStorage, max 5 keys
 * kept (pruned when over limit). All storage access is in try/catch; the
 * function never throws.
 *
 * Returns 'buffered' when measurement is pending (the event is buffered),
 * 'sent' when it was delivered (or will be on flush), 'skipped' when deduped
 * or disabled, so callers can mark the dedup key accordingly.
 */
export function classifyAndTrackAuth(
  userId: string,
  lastSignInAt: string | null | undefined,
  isNewUser: boolean,
  trialActive: boolean,
  trialEndsAt: string | null | undefined,
): 'sent' | 'buffered' | 'skipped' {
  if (_state === 'disabled') return 'skipped'

  // ── dedupe ──────────────────────────────────────────────────────────────────
  const ls = getLocalStorage()
  const SENT_PREFIX = 'otpilot_auth_sent:'
  const MAX_KEYS = 5
  const sessionKey = `${userId}:${lastSignInAt ?? ''}`
  const storageKey = `${SENT_PREFIX}${sessionKey}`

  try {
    if (ls?.getItem(storageKey) !== null) return 'skipped'
  } catch { /* storage unavailable */ }

  // ── classify + track ────────────────────────────────────────────────────────
  // Read the sign-in method from sessionStorage — isolated in try/catch so a
  // storage failure here never prevents the caller's main operation.
  let method: 'google' | 'email' = 'email'
  try {
    const ss = getSessionStorage()
    method = (ss?.getItem('otpilot_signin_method') as 'google' | 'email' | null) ?? 'email'
  } catch { /* ignore */ }

  let result: 'sent' | 'buffered' | 'dropped'
  if (isNewUser) {
    result = track('sign_up', { method })
    if (trialActive && trialEndsAt) {
      track('trial_start')
    }
  } else {
    result = track('login', { method })
  }

  // Write the dedup key only if the event actually entered the system
  // (sent or buffered). If dropped (buffer full or disabled), don't mark
  // as sent — the next call should retry.
  if (result !== 'dropped') {
    try {
      ls?.setItem(storageKey, '1')
      // Prune old keys to stay under MAX_KEYS.
      if (ls) {
        const allKeys: string[] = []
        for (let i = 0; i < ls.length; i++) {
          const k = ls.key(i)
          if (k?.startsWith(SENT_PREFIX)) allKeys.push(k)
        }
        if (allKeys.length > MAX_KEYS) {
          for (const k of allKeys.slice(0, allKeys.length - MAX_KEYS)) {
            ls.removeItem(k)
          }
        }
      }
    } catch { /* storage unavailable */ }
  }

  return result === 'dropped' ? 'skipped' : result
}

// ─── Purchase return handler ──────────────────────────────────────────────────

/** Valid Stripe Checkout session id: cs_(test|live)_<alphanum>. */
const CS_ID_RE = /^cs_(test|live)_[A-Za-z0-9]+$/

export type PurchasePending = {
  session_id: string
  plan: string
  billing_period: string
  value: number
}

const PENDING_KEY = 'otpilot_checkout_pending'
const PURCHASE_SENT_KEY = 'otpilot_purchase_sent'

export function savePurchasePending(pending: PurchasePending) {
  try { getLocalStorage()?.setItem(PENDING_KEY, JSON.stringify(pending)) } catch { /* ignore */ }
}

/**
 * Handle a Stripe Checkout return: validate the session_id from the URL
 * against the pending record, dedupe, fire purchase, and clean the URL.
 *
 * URL cleaning: session_id and upgraded are removed; all other params (including
 * utm_*) and the hash are preserved.
 *
 * @param searchParams  Current URL search string (window.location.search)
 * @param replaceUrl    Called with the cleaned query string ('' if none remain).
 *                      The caller is responsible for preserving location.hash.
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

  if (!pending || pending.session_id !== sessionId) return false

  // Deduplicate by session id.
  let sentIds: string[] = []
  try {
    sentIds = JSON.parse(getLocalStorage()?.getItem(PURCHASE_SENT_KEY) ?? '[]')
  } catch { /* ignore */ }
  if (sentIds.includes(sessionId)) return false

  const result = track('purchase', {
    transaction_id: sessionId,
    value: pending.value,
    currency: 'USD',
    plan: pending.plan,
    billing_period: pending.billing_period,
  })

  // Record as sent only when the event actually entered the system.
  // If dropped (disabled or buffer full), don't mark as sent so the next
  // page load can retry. The URL is always cleaned regardless.
  if (result !== 'dropped') {
    sentIds.push(sessionId)
    try { getLocalStorage()?.setItem(PURCHASE_SENT_KEY, JSON.stringify(sentIds.slice(-20))) } catch { /* ignore */ }
    try { getLocalStorage()?.removeItem(PENDING_KEY) } catch { /* ignore */ }
  }

  return result !== 'dropped'
}
