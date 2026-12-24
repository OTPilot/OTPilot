import { afterEach, describe, expect, it, vi } from 'vitest'
import { detectMobile } from './browser'
import {
  hideOnboarding, installTarget, inviteView, onboardingHidden, onboardingNeeded, onboardingSteps, refreshDue,
} from './onboarding'

const account = (devices_count: number, saved_items?: number, accounts_count = 0) =>
  ({ devices_count, saved_items, accounts_count })
const ext = (account: 'same' | 'other' | 'signed-out') => ({ id: 'x', account })

describe('onboardingSteps', () => {
  it('starts at installing', () => {
    expect(onboardingSteps(account(0, 0), null)).toMatchObject({ installed: false, signedIn: false, saved: false, next: 1 })
  })

  it('then signing in: signed out or another account', () => {
    expect(onboardingSteps(account(0, 0), ext('signed-out'))).toMatchObject({ installed: true, next: 2, otherAccount: false })
    expect(onboardingSteps(account(0, 0), ext('other'))).toMatchObject({ installed: true, next: 2, otherAccount: true })
  })

  it('then saving, once the extension has this account or a device signed in', () => {
    expect(onboardingSteps(account(0, 0), ext('same'))).toMatchObject({ signedIn: true, next: 3 })
    expect(onboardingSteps(account(1, 0), null)).toMatchObject({ installed: true, signedIn: true, next: 3, otherAccount: false })
    // A device elsewhere: the other account here no longer matters.
    expect(onboardingSteps(account(1, 0), ext('other'))).toMatchObject({ next: 3, otherAccount: false })
  })

  it('ends with a device and something saved', () => {
    expect(onboardingSteps(account(1, 4), null).next).toBeNull()
  })

  it('counts the old accounts_count with an API that has no saved_items', () => {
    expect(onboardingSteps(account(1, undefined, 2), null).saved).toBe(true)
    expect(onboardingSteps(account(1, undefined, 0), null).saved).toBe(false)
  })
})

describe('onboardingNeeded', () => {
  const now = Date.parse('2027-03-01T00:00:00Z')
  const needed = (days: number, devices: number, saved: number) =>
    onboardingNeeded({ ...account(devices, saved), created_at: new Date(now - days * 864e5).toISOString() }, now)

  it('is for new accounts with something left, and for any without a device', () => {
    expect(needed(1, 0, 0)).toBe(true)
    expect(needed(30, 1, 0)).toBe(true)
    expect(needed(31, 1, 0)).toBe(false)
    expect(needed(400, 0, 0)).toBe(true)
    expect(needed(1, 1, 2)).toBe(false)
    // Saved from elsewhere, no device left: still nothing to fill in here.
    expect(needed(400, 0, 2)).toBe(true)
  })
})

describe('inviteView', () => {
  it('redirects only with this account in the extension here', () => {
    expect(inviteView(ext('same'), 0)).toBe('redirect')
    expect(inviteView(ext('other'), 3)).toBe('other')
    expect(inviteView(ext('signed-out'), 3)).toBe('signed-out')
    expect(inviteView(null, 0)).toBe('install')
    expect(inviteView(null, 1)).toBe('has-device')
  })
})

describe('refreshDue', () => {
  it('waits 15 s between requests', () => {
    expect(refreshDue(1_000, 15_999)).toBe(false)
    expect(refreshDue(1_000, 16_000)).toBe(true)
  })
})

describe('installTarget', () => {
  it('sends Chrome and Edge to their store', () => {
    expect(installTarget('chrome', false)).toMatchObject({ kind: 'store', name: 'Chrome', href: expect.stringContaining('chromewebstore') })
    expect(installTarget('edge', false)).toMatchObject({ kind: 'store', name: 'Edge', href: expect.stringContaining('microsoftedge') })
    expect(installTarget('other', false).kind).toBe('store')
  })

  it('has nothing to install in Firefox, Safari or on a phone', () => {
    expect(installTarget('firefox', false).kind).toBe('unsupported')
    expect(installTarget('safari', false).kind).toBe('unsupported')
    expect(installTarget('chrome', true).kind).toBe('mobile')
  })
})

describe('detectMobile', () => {
  afterEach(() => vi.unstubAllGlobals())
  const as = (userAgent: string, maxTouchPoints = 0) => {
    vi.stubGlobal('navigator', { userAgent, maxTouchPoints })
    return detectMobile()
  }

  it('knows phones and tablets, the iPad asking for the desktop site too', () => {
    expect(as('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Mobile/15E148')).toBe(true)
    expect(as('Mozilla/5.0 (Linux; Android 14; Pixel Tablet) Chrome/130.0 Safari/537.36')).toBe(true)
    expect(as('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Version/18.0 Safari/605.1.15', 5)).toBe(true)
    expect(as('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/130.0 Safari/537.36')).toBe(false)
  })
})

describe('Hide', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('is remembered per account', () => {
    const store = new Map<string, string>()
    vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => store.set(k, v) })
    hideOnboarding('user-a')
    expect(onboardingHidden('user-a')).toBe(true)
    expect(onboardingHidden('user-b')).toBe(false)
  })

  it('does nothing where storage is blocked', () => {
    vi.stubGlobal('localStorage', undefined)
    expect(() => hideOnboarding('user-a')).not.toThrow()
    expect(onboardingHidden('user-a')).toBe(false)
  })
})
