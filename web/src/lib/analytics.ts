/**
 * analytics.ts — single point of contact with gtag.
 *
 * Rules:
 * - Never accessed at module-level in SSR/prerender (no top-level `window`).
 * - Never sends PII: no email, user id, item names, team names.
 * - URLs are sanitised before being sent (tokens, pairing ids and fragments stripped).
 * - No side-effects on import.
 */

// ─── URL sanitisation ────────────────────────────────────────────────────────

const ALLOWED_QUERY_PARAMS = new Set(['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'gclid', 'ref'])

/** Redact a path that may carry a secret or id segment (case-insensitive). */
function sanitisePath(pathname: string): string {
  // /teams/accept/<token>  →  /teams/accept/[token]  (case-insensitive match)
  return pathname.replace(/^(\/teams\/accept\/)([^/]+)(.*)/i, '$1[token]$3')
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

/** Full safe URL string to send as page_location / page_path. */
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
    // Cross-origin: return only the origin (no path/query).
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

// ─── Consent ─────────────────────────────────────────────────────────────────

export type ConsentChoice = 'granted' | 'denied' | null

const CONSENT_KEY = 'otpilot_consent'
const CONSENT_TTL_MS = 365 * 24 * 60 * 60 * 1000 // 12 months

function getLocalStorage(): Storage | null {
  try { return (g['localStorage'] as Storage | undefined) ?? null } catch { return null }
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
