import { describe, it, expect, beforeEach, vi } from 'vitest'
import {
  sanitiseUrl,
  sanitisePath2,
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
