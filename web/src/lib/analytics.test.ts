import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  sanitiseUrl,
  sanitisePath2,
  sanitiseReferrer,
  getPageType,
  isConsentRequired,
  isConsentRequiredByTimezone,
  track,
  applyConsent,
  readConsentChoice,
  saveConsentChoice,
  clearConsentChoice,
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
  it('does nothing when gtag is absent', () => {
    const g = globalThis as Record<string, unknown>
    const orig = g['gtag']
    delete g['gtag']
    expect(() => track('some_event', { foo: 'bar' })).not.toThrow()
    if (orig !== undefined) g['gtag'] = orig
  })

  it('calls gtag when it exists', () => {
    const g = globalThis as Record<string, unknown>
    // analytics.ts checks typeof window === 'undefined'; set window = globalThis.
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

// ─── is_new_user sign_up vs login logic ───────────────────────────────────────────

// The DashboardLayout logic is:
//   if (!sessionStorage.getItem('otpilot_auth_event_sent')) {
//     is_new_user ? track('sign_up', {method}) : track('login', {method})
//   }
// We test the helper functions it relies on (track + sessionStorage flag).
describe('sign_up vs login tracking (via track + sessionStorage)', () => {
  let session: Record<string, string> = {}
  let events: unknown[][] = []

  beforeEach(() => {
    session = {}
    events = []
    const g = globalThis as Record<string, unknown>
    g['window'] = g
    g['sessionStorage'] = {
      getItem: (k: string) => session[k] ?? null,
      setItem: (k: string, v: string) => { session[k] = v },
      removeItem: (k: string) => { delete session[k] },
    }
    g['gtag'] = (...args: unknown[]) => events.push(args)
  })

  afterEach(() => {
    const g = globalThis as Record<string, unknown>
    delete g['gtag']; delete g['sessionStorage']; delete g['window']
  })

  it('fires sign_up for new user', () => {
    track('sign_up', { method: 'google' })
    expect(events[0][1]).toBe('sign_up')
    expect((events[0][2] as Record<string, unknown>).method).toBe('google')
  })

  it('fires login for returning user', () => {
    track('login', { method: 'email' })
    expect(events[0][1]).toBe('login')
  })

  it('track does not fire twice with the same guard pattern', () => {
    // Simulate the sessionStorage guard: only fire if flag not set.
    function fireOnce(isNew: boolean) {
      if (session['otpilot_auth_event_sent']) return
      session['otpilot_auth_event_sent'] = '1'
      track(isNew ? 'sign_up' : 'login', { method: 'email' })
    }
    fireOnce(true)
    fireOnce(true) // second call should not fire
    expect(events).toHaveLength(1)
  })
})

// ─── Purchase dedupe (session_id validation) ─────────────────────────────────────────

// Tests for the purchase event's dedupe logic (from Billing.tsx).
// We test the pure logic:
//   1. session_id must start with 'cs_'.
//   2. Already-sent ids (localStorage) prevent re-firing.
describe('purchase dedupe logic', () => {
  function simulatePurchase(
    sessionId: string,
    sentIds: string[],
    checkoutStored: boolean,
  ): { fired: boolean; newSentIds: string[] } {
    // Returns whether a purchase event would fire and the new sentIds list.
    if (!sessionId.startsWith('cs_')) return { fired: false, newSentIds: sentIds }
    if (sentIds.includes(sessionId)) return { fired: false, newSentIds: sentIds }
    if (!checkoutStored) return { fired: false, newSentIds: sentIds }
    const updated = [...sentIds, sessionId].slice(-20)
    return { fired: true, newSentIds: updated }
  }

  it('fires for a valid cs_ session_id with checkout context', () => {
    const { fired } = simulatePurchase('cs_abc123', [], true)
    expect(fired).toBe(true)
  })

  it('does not fire for a non-cs_ id', () => {
    const { fired } = simulatePurchase('some_other_id', [], true)
    expect(fired).toBe(false)
  })

  it('does not fire when session_id already sent', () => {
    const { fired } = simulatePurchase('cs_abc123', ['cs_abc123'], true)
    expect(fired).toBe(false)
  })

  it('does not fire when no checkout context is stored', () => {
    const { fired } = simulatePurchase('cs_abc123', [], false)
    expect(fired).toBe(false)
  })

  it('records the session_id after firing', () => {
    const { newSentIds } = simulatePurchase('cs_abc123', [], true)
    expect(newSentIds).toContain('cs_abc123')
  })

  it('caps the sent list at 20 entries', () => {
    const existing = Array.from({ length: 20 }, (_, i) => `cs_${i}`)
    const { newSentIds } = simulatePurchase('cs_new', existing, true)
    expect(newSentIds).toHaveLength(20)
    expect(newSentIds).toContain('cs_new')
    expect(newSentIds).not.toContain('cs_0')
  })
})
