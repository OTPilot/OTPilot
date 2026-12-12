import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  sanitiseUrl,
  sanitisePath2,
  sanitiseReferrer,
  decodePathSafely,
  getPageType,
  isConsentRequired,
  isConsentRequiredByTimezone,
  track,
  applyConsent,
  readConsentChoice,
  saveConsentChoice,
  clearConsentChoice,
  classifyAndTrackAuth,
  handlePurchaseReturn,
  savePurchasePending,
  _setMeasurementEnabledForTest,
} from './analytics'

// ─── URL sanitisation ────────────────────────────────────────────────────────

describe('sanitiseUrl', () => {
  it('passes through a plain URL', () => {
    expect(sanitiseUrl('https://otpilot.app/')).toBe('https://otpilot.app/')
  })

  it('redacts invitation token in /teams/accept/:token', () => {
    expect(sanitiseUrl('https://otpilot.app/teams/accept/abc123xyz')).toBe(
      'https://otpilot.app/teams/accept/[token]',
    )
  })

  it('strips the pairing id from /agents/connect', () => {
    expect(sanitiseUrl('https://otpilot.app/agents/connect?p=some-pairing-id&utm_source=terminal')).toBe(
      'https://otpilot.app/agents/connect?utm_source=terminal',
    )
  })

  it('strips non-allowlisted query params', () => {
    expect(sanitiseUrl('https://otpilot.app/?upgraded=1&utm_source=email')).toBe(
      'https://otpilot.app/?utm_source=email',
    )
  })

  it('keeps allowlisted utm params', () => {
    const url = 'https://otpilot.app/?utm_source=twitter&utm_medium=social&utm_campaign=launch'
    expect(sanitiseUrl(url)).toBe(url)
  })

  it('keeps gclid', () => {
    expect(sanitiseUrl('https://otpilot.app/?gclid=abc123')).toBe(
      'https://otpilot.app/?gclid=abc123',
    )
  })

  it('strips the fragment entirely (Supabase auth tokens live there)', () => {
    expect(sanitiseUrl('https://otpilot.app/auth/callback#access_token=secret&type=recovery')).toBe(
      'https://otpilot.app/auth/callback',
    )
  })

  it('strips fragment even when there are allowed query params', () => {
    expect(sanitiseUrl('https://otpilot.app/?utm_source=x#token=abc')).toBe(
      'https://otpilot.app/?utm_source=x',
    )
  })

  it('handles paths without protocol gracefully', () => {
    const result = sanitiseUrl('/teams/accept/tok123')
    expect(result).toContain('[token]')
  })

  it('token path redaction is case-insensitive', () => {
    expect(sanitiseUrl('https://otpilot.app/Teams/Accept/abc123')).toBe(
      'https://otpilot.app/Teams/Accept/[token]',
    )
  })

  it('strips q param (removed from allowlist)', () => {
    expect(sanitiseUrl('https://otpilot.app/?q=search+term')).toBe('https://otpilot.app/')
  })
})

describe('sanitisePath2', () => {
  it('returns pathname + allowed query', () => {
    expect(sanitisePath2('/dashboard?upgraded=1&utm_medium=email')).toBe('/dashboard?utm_medium=email')
  })

  it('redacts token path', () => {
    expect(sanitisePath2('/teams/accept/abc123')).toBe('/teams/accept/[token]')
  })
})

// ─── Page type ────────────────────────────────────────────────────────────────

describe('getPageType', () => {
  it.each([
    ['/', 'landing'],
    ['/dashboard', 'dashboard'],
    ['/dashboard/billing', 'dashboard'],
    ['/auth/login', 'auth'],
    ['/auth/callback', 'auth'],
    ['/agents/connect', 'agents'],
    ['/ai-agents', 'agents'],
    ['/2fa-for-ai-agents', 'agents'],
    ['/privacy', 'legal'],
    ['/tos', 'legal'],
    ['/gdpr', 'legal'],
    ['/refunds', 'legal'],
    ['/security', 'legal'],
    ['/google-authenticator-for-chrome', 'guide'],
    ['/autofill-2fa-codes-chrome', 'guide'],
    ['/guides/github-2fa', 'guide'],
    ['/guides/stripe-2fa', 'guide'],
    ['/authy-alternative', 'comparison'],
    ['/bitwarden-vs-otpilot', 'comparison'],
    ['/goodbye', 'other'],
  ] as [string, string][])(
    'classifies %s as %s',
    (path, expected) => { expect(getPageType(path)).toBe(expected) },
  )
})

// ─── Consent country detection ────────────────────────────────────────────────

describe('isConsentRequired', () => {
  it('returns true for EU countries', () => {
    expect(isConsentRequired('DE')).toBe(true)
    expect(isConsentRequired('FR')).toBe(true)
    expect(isConsentRequired('PL')).toBe(true)
  })

  it('returns true for EEA non-EU', () => {
    expect(isConsentRequired('NO')).toBe(true)
    expect(isConsentRequired('IS')).toBe(true)
  })

  it('returns true for GB and CH', () => {
    expect(isConsentRequired('GB')).toBe(true)
    expect(isConsentRequired('CH')).toBe(true)
  })

  it('returns false for non-EEA countries', () => {
    expect(isConsentRequired('US')).toBe(false)
    expect(isConsentRequired('BR')).toBe(false)
    expect(isConsentRequired('JP')).toBe(false)
  })

  it('is case-insensitive', () => {
    expect(isConsentRequired('de')).toBe(true)
    expect(isConsentRequired('gb')).toBe(true)
  })

  it('falls back to timezone check when country is null', () => {
    // We just check it doesn't throw and returns a boolean.
    expect(typeof isConsentRequired(null)).toBe('boolean')
  })
})

describe('isConsentRequiredByTimezone', () => {
  it('returns true for Europe/* timezones', () => {
    vi.spyOn(Intl, 'DateTimeFormat').mockReturnValue({
      resolvedOptions: () => ({ timeZone: 'Europe/Berlin' } as Intl.ResolvedDateTimeFormatOptions),
      format: () => '',
      formatToParts: () => [],
      formatRange: () => '',
      formatRangeToParts: () => [],
    })
    expect(isConsentRequiredByTimezone()).toBe(true)
    vi.restoreAllMocks()
  })

  it('returns false for non-Europe timezones', () => {
    vi.spyOn(Intl, 'DateTimeFormat').mockReturnValue({
      resolvedOptions: () => ({ timeZone: 'America/New_York' } as Intl.ResolvedDateTimeFormatOptions),
      format: () => '',
      formatToParts: () => [],
      formatRange: () => '',
      formatRangeToParts: () => [],
    })
    expect(isConsentRequiredByTimezone()).toBe(false)
    vi.restoreAllMocks()
  })
})

// ─── track() with no window/gtag ─────────────────────────────────────────────

describe('track without gtag', () => {
  beforeEach(() => _setMeasurementEnabledForTest(true))
  afterEach(() => _setMeasurementEnabledForTest(false))

  it('does nothing when gtag is absent', () => {
    const g = globalThis as Record<string, unknown>
    const orig = g['gtag']
    delete g['gtag']
    expect(() => track('some_event', { foo: 'bar' })).not.toThrow()
    if (orig !== undefined) g['gtag'] = orig
  })

  it('does nothing when measurement is disabled', () => {
    _setMeasurementEnabledForTest(false)
    const g = globalThis as Record<string, unknown>
    g['window'] = g
    const calls: unknown[][] = []
    g['gtag'] = (...args: unknown[]) => calls.push(args)
    track('extension_install_click', { location: 'hero' })
    expect(calls).toHaveLength(0)
    delete g['gtag']; delete g['window']
  })

  it('calls gtag when it exists and measurement is enabled', () => {
    const g = globalThis as Record<string, unknown>
    // analytics.ts checks isBrowser() via typeof g['window']; set window = globalThis.
    g['window'] = g
    const calls: unknown[][] = []
    g['gtag'] = (...args: unknown[]) => calls.push(args)
    track('extension_install_click', { location: 'hero' })
    expect(calls).toHaveLength(1)
    expect(calls[0][0]).toBe('event')
    expect(calls[0][1]).toBe('extension_install_click')
    delete g['gtag']
    delete g['window']
  })
})

// ─── Consent localStorage ─────────────────────────────────────────────────────

describe('consent persistence', () => {
  // Set up an in-memory localStorage mock for the Node test environment.
  let store: Record<string, string> = {}
  beforeEach(() => {
    store = {}
    const g = globalThis as Record<string, unknown>
    g['localStorage'] = {
      getItem: (k: string) => store[k] ?? null,
      setItem: (k: string, v: string) => { store[k] = v },
      removeItem: (k: string) => { delete store[k] },
    }
    // Expose window = globalThis so analytics.ts's `typeof window` check passes.
    g['window'] = g
    clearConsentChoice()
  })

  it('reads null when nothing is stored', () => {
    expect(readConsentChoice()).toBeNull()
  })

  it('stores and reads back granted', () => {
    saveConsentChoice('granted')
    expect(readConsentChoice()).toBe('granted')
  })

  it('stores and reads back denied', () => {
    saveConsentChoice('denied')
    expect(readConsentChoice()).toBe('denied')
  })

  it('applyConsent calls gtag consent update', () => {
    const g = globalThis as Record<string, unknown>
    const calls: unknown[][] = []
    g['gtag'] = (...args: unknown[]) => calls.push(args)
    applyConsent('granted')
    expect(calls[0][0]).toBe('consent')
    expect(calls[0][1]).toBe('update')
    const payload = calls[0][2] as Record<string, string>
    expect(payload.analytics_storage).toBe('granted')
    expect(payload.ad_storage).toBe('denied')
    delete g['gtag']
  })

  it('applyConsent denied does not grant analytics', () => {
    const g = globalThis as Record<string, unknown>
    const calls: unknown[][] = []
    g['gtag'] = (...args: unknown[]) => calls.push(args)
    applyConsent('denied')
    const payload = calls[0][2] as Record<string, string>
    expect(payload.analytics_storage).toBe('denied')
    delete g['gtag']
  })
})

// ─── sanitiseReferrer ─────────────────────────────────────────────────────

describe('sanitiseReferrer', () => {
  beforeEach(() => {
    // Set location.origin to simulate browser environment.
    const g = globalThis as Record<string, unknown>
    g['window'] = g
    g['location'] = { origin: 'https://otpilot.app', hostname: 'otpilot.app' }
  })

  it('returns empty string for empty referrer', () => {
    expect(sanitiseReferrer('')).toBe('')
  })

  it('sanitises same-origin referrer with token path', () => {
    expect(sanitiseReferrer('https://otpilot.app/teams/accept/abc123')).toBe(
      'https://otpilot.app/teams/accept/[token]',
    )
  })

  it('returns only origin for cross-origin referrer', () => {
    expect(sanitiseReferrer('https://google.com/search?q=otpilot')).toBe('https://google.com')
  })

  it('returns empty string for data: URI', () => {
    expect(sanitiseReferrer('data:text/html,<h1>hi</h1>')).toBe('')
  })

  it('returns empty string for blob: URI', () => {
    expect(sanitiseReferrer('blob:https://otpilot.app/abc')).toBe('')
  })

  it('strips non-allowlisted query from same-origin referrer', () => {
    // upgraded=1 is not allowlisted.
    const result = sanitiseReferrer('https://otpilot.app/dashboard?upgraded=1')
    expect(result).toBe('https://otpilot.app/dashboard')
  })

  it('strips q param from same-origin referrer', () => {
    const result = sanitiseReferrer('https://otpilot.app/?q=search')
    expect(result).toBe('https://otpilot.app/')
  })
})

// ─── Consent: basic load decision ───────────────────────────────────────────────

// Tests for the inline script's load logic:
// - Denied choice → gtag must NOT be loaded (no __otpilotLoadGtag call).
// - Granted choice → gtag is loaded at page start.
// - No choice + EU timezone → gtag held back until Accept.
// We simulate this by testing that readConsentChoice() / isConsentRequiredByTimezone()
// return the right values, which the index.html script uses.
describe('consent load decision (via readConsentChoice + isConsentRequiredByTimezone)', () => {
  let store: Record<string, string> = {}
  beforeEach(() => {
    store = {}
    const g = globalThis as Record<string, unknown>
    g['window'] = g
    g['localStorage'] = {
      getItem: (k: string) => store[k] ?? null,
      setItem: (k: string, v: string) => { store[k] = v },
      removeItem: (k: string) => { delete store[k] },
    }
    clearConsentChoice()
  })

  it('readConsentChoice is null before any choice → script held back for EU', () => {
    expect(readConsentChoice()).toBeNull()
    // isConsentRequiredByTimezone should NOT throw:
    expect(typeof isConsentRequiredByTimezone()).toBe('boolean')
  })

  it('after Reject, readConsentChoice returns denied → script not loaded', () => {
    saveConsentChoice('denied')
    expect(readConsentChoice()).toBe('denied')
  })

  it('after Accept, readConsentChoice returns granted → script loads', () => {
    saveConsentChoice('granted')
    expect(readConsentChoice()).toBe('granted')
  })
})


// ─── decodePathSafely ─────────────────────────────────────────────────────────

describe('decodePathSafely', () => {
  it('decodes percent-encoded characters', () => {
    expect(decodePathSafely('/teams%2Faccept%2Fabc')).toBe('/teams/accept/abc')
  })

  it('returns the original string on invalid encoding', () => {
    expect(decodePathSafely('/bad%GGpath')).toBe('/bad%GGpath')
  })

  it('redacts encoded token after decode (via sanitiseUrl)', () => {
    const encoded = 'https://otpilot.app/teams/accept/abc%20def'
    const result = sanitiseUrl(encoded)
    expect(result).toContain('[token]')
  })
})

// ─── classifyAndTrackAuth (production function) ───────────────────────────────

describe('classifyAndTrackAuth', () => {
  let store: Record<string, string> = {}
  let session: Record<string, string> = {}
  let events: unknown[][] = []

  beforeEach(() => {
    store = {}; session = {}; events = []
    _setMeasurementEnabledForTest(true)
    const g = globalThis as Record<string, unknown>
    g['window'] = g
    g['localStorage'] = {
      getItem: (k: string) => store[k] ?? null,
      setItem: (k: string, v: string) => { store[k] = v },
      removeItem: (k: string) => { delete store[k] },
    }
    g['sessionStorage'] = {
      getItem: (k: string) => session[k] ?? null,
      setItem: (k: string, v: string) => { session[k] = v },
      removeItem: (k: string) => { delete session[k] },
    }
    g['gtag'] = (...args: unknown[]) => events.push(args)
  })

  afterEach(() => {
    _setMeasurementEnabledForTest(false)
    const g = globalThis as Record<string, unknown>
    delete g['gtag']; delete g['localStorage']; delete g['sessionStorage']; delete g['window']
  })

  it('fires sign_up for a new user', () => {
    classifyAndTrackAuth('user1', '2026-01-01T12:00:00Z', true, false, null)
    const signUp = events.find(e => e[1] === 'sign_up')
    expect(signUp).toBeTruthy()
    expect(signUp![2]).toMatchObject({ method: 'email' })
  })

  it('fires login for a returning user', () => {
    classifyAndTrackAuth('user1', '2026-01-01T12:00:00Z', false, false, null)
    const login = events.find(e => e[1] === 'login')
    expect(login).toBeTruthy()
  })

  it('fires trial_start alongside sign_up when trial is active', () => {
    classifyAndTrackAuth('user1', '2026-01-01T12:00:00Z', true, true, '2026-01-31T00:00:00Z')
    expect(events.some(e => e[1] === 'sign_up')).toBe(true)
    expect(events.some(e => e[1] === 'trial_start')).toBe(true)
  })

  it('deduplicates by user+lastSignInAt in localStorage', () => {
    classifyAndTrackAuth('user1', '2026-01-01T12:00:00Z', true, false, null)
    classifyAndTrackAuth('user1', '2026-01-01T12:00:00Z', true, false, null)
    expect(events.filter(e => e[1] === 'sign_up')).toHaveLength(1)
  })

  it('fires again for a different sign-in time (new session)', () => {
    classifyAndTrackAuth('user1', '2026-01-01T12:00:00Z', false, false, null)
    classifyAndTrackAuth('user1', '2026-01-02T12:00:00Z', false, false, null)
    expect(events.filter(e => e[1] === 'login')).toHaveLength(2)
  })

  it('reads sign-in method from sessionStorage', () => {
    session['otpilot_signin_method'] = 'google'
    classifyAndTrackAuth('user1', '2026-01-01T12:00:00Z', false, false, null)
    const login = events.find(e => e[1] === 'login')
    expect((login![2] as Record<string, unknown>).method).toBe('google')
  })
})

// ─── handlePurchaseReturn (production function) ───────────────────────────────

describe('handlePurchaseReturn', () => {
  let store: Record<string, string> = {}
  let events: unknown[][] = []
  let replaced: string | null = null

  const replaceUrl = (qs: string) => { replaced = qs }

  beforeEach(() => {
    store = {}; events = []; replaced = null
    _setMeasurementEnabledForTest(true)
    const g = globalThis as Record<string, unknown>
    g['window'] = g
    g['localStorage'] = {
      getItem: (k: string) => store[k] ?? null,
      setItem: (k: string, v: string) => { store[k] = v },
      removeItem: (k: string) => { delete store[k] },
    }
    g['gtag'] = (...args: unknown[]) => events.push(args)
  })

  afterEach(() => {
    _setMeasurementEnabledForTest(false)
    const g = globalThis as Record<string, unknown>
    delete g['gtag']; delete g['localStorage']; delete g['window']
  })

  it('fires purchase when session_id matches pending and format is valid', () => {
    savePurchasePending({ session_id: 'cs_live_abc123', plan: 'personal', billing_period: 'monthly', value: 3 })
    const fired = handlePurchaseReturn('?upgraded=1&session_id=cs_live_abc123', replaceUrl)
    expect(fired).toBe(true)
    const purchase = events.find(e => e[1] === 'purchase')
    expect(purchase).toBeTruthy()
    expect((purchase![2] as Record<string, unknown>).transaction_id).toBe('cs_live_abc123')
    expect((purchase![2] as Record<string, unknown>).value).toBe(3)
  })

  it('does not fire when session_id does not match pending', () => {
    savePurchasePending({ session_id: 'cs_live_other', plan: 'personal', billing_period: 'monthly', value: 3 })
    const fired = handlePurchaseReturn('?upgraded=1&session_id=cs_live_abc123', replaceUrl)
    expect(fired).toBe(false)
  })

  it('does not fire for an invalid session_id format', () => {
    savePurchasePending({ session_id: 'cs_live_abc123', plan: 'personal', billing_period: 'monthly', value: 3 })
    const fired = handlePurchaseReturn('?upgraded=1&session_id=bad_id', replaceUrl)
    expect(fired).toBe(false)
  })

  it('does not fire when no pending record exists', () => {
    const fired = handlePurchaseReturn('?upgraded=1&session_id=cs_live_abc123', replaceUrl)
    expect(fired).toBe(false)
  })

  it('does not fire twice for the same session_id (dedupe)', () => {
    savePurchasePending({ session_id: 'cs_live_abc123', plan: 'personal', billing_period: 'monthly', value: 3 })
    handlePurchaseReturn('?upgraded=1&session_id=cs_live_abc123', replaceUrl)
    savePurchasePending({ session_id: 'cs_live_abc123', plan: 'personal', billing_period: 'monthly', value: 3 })
    const firedAgain = handlePurchaseReturn('?upgraded=1&session_id=cs_live_abc123', replaceUrl)
    expect(firedAgain).toBe(false)
  })

  it('cleans session_id and upgraded from the URL', () => {
    savePurchasePending({ session_id: 'cs_live_abc123', plan: 'personal', billing_period: 'monthly', value: 3 })
    handlePurchaseReturn('?upgraded=1&session_id=cs_live_abc123', replaceUrl)
    expect(replaced).toBe('')
  })

  it('preserves other query params when cleaning', () => {
    savePurchasePending({ session_id: 'cs_live_abc123', plan: 'personal', billing_period: 'monthly', value: 3 })
    handlePurchaseReturn('?upgraded=1&session_id=cs_live_abc123&utm_source=email', replaceUrl)
    expect(replaced).toBe('utm_source=email')
  })

  it('handles test session ids (cs_test_...)', () => {
    savePurchasePending({ session_id: 'cs_test_xyz789', plan: 'team_lite', billing_period: 'annual', value: 80 })
    const fired = handlePurchaseReturn('?upgraded=1&session_id=cs_test_xyz789', replaceUrl)
    expect(fired).toBe(true)
  })

  it('returns false when only upgraded=1 is present (no session_id)', () => {
    savePurchasePending({ session_id: 'cs_live_abc123', plan: 'personal', billing_period: 'monthly', value: 3 })
    const fired = handlePurchaseReturn('?upgraded=1', replaceUrl)
    expect(fired).toBe(false)
  })

  it('still cleans the URL when no purchase fires', () => {
    // Even if the purchase doesn't fire, upgraded and session_id are removed.
    handlePurchaseReturn('?upgraded=1&session_id=cs_live_abc123', replaceUrl)
    expect(replaced).not.toBeNull()
  })
})
