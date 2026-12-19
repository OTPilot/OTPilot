import { describe, it, expect } from 'vitest'
import { sessionPolicy, type StorageState } from '../src/sessionPolicy.js'

// --- helpers ------------------------------------------------------------------

function makeCookie(domain: string, name = 'sid'): StorageState['cookies'][0] {
  return { name, value: 'x', domain, path: '/', expires: 0, httpOnly: false, secure: true, sameSite: 'Lax' }
}

function makeOrigin(origin: string): StorageState['origins'][0] {
  return { origin, localStorage: [] }
}

/** Toy covers() predicate: host equals base or ends with '.base'. */
function covers(base: string): (h: string) => boolean {
  return (h: string) => h === base || h.endsWith(`.${base}`)
}

function state(cookies: string[], origins: string[]): StorageState {
  return {
    cookies: cookies.map(d => makeCookie(d)),
    origins: origins.map(o => makeOrigin(o)),
  }
}

// --- export_refused: no covered host visited ----------------------------------

describe('sessionPolicy — export_refused: no covered host visited', () => {
  it('returns refused=true when no covered host was visited', () => {
    const result = sessionPolicy(
      state(['other.com'], ['https://other.com']),
      ['example.com'],
      new Set(['other.com']), // visited but not covered
      'example.com',
      'other.com',
      covers('example.com'),
    )
    expect(result.refused).toBe(true)
    if (result.refused) {
      expect(result.why).toBe('export_refused')
      expect(result.note).toMatch(/other\.com/)
    }
  })
})

// --- export_refused: final destination not covered ---------------------------

describe('sessionPolicy — export_refused: final destination not covered', () => {
  it('refuses when finalHost is not covered even if covered hosts were visited', () => {
    const result = sessionPolicy(
      state(['example.com'], ['https://example.com']),
      ['example.com'],
      new Set(['example.com']),    // visited
      'example.com',
      'evil.com',                  // final host: not covered
      covers('example.com'),
    )
    expect(result.refused).toBe(true)
    if (result.refused) {
      expect(result.why).toBe('export_refused')
      expect(result.note).toMatch(/evil\.com/)
    }
  })

  it('allows when finalHost is covered', () => {
    const result = sessionPolicy(
      state(['example.com'], ['https://example.com']),
      ['example.com'],
      new Set(['app.example.com']),
      'example.com',
      'app.example.com',
      covers('example.com'),
    )
    expect(result.refused).toBe(false)
  })
})

// --- cookie filtering ---------------------------------------------------------

describe('sessionPolicy — cookie filtering', () => {
  it('keeps cookies that domain-match a covered visited host', () => {
    const result = sessionPolicy(
      state(['.example.com', 'example.com', 'other.com'], ['https://example.com']),
      ['example.com'],
      new Set(['example.com']),
      'example.com',
      'example.com',
      covers('example.com'),
    )
    expect(result.refused).toBe(false)
    if (!result.refused) {
      const domains = result.state.cookies.map(c => c.domain)
      expect(domains).toContain('.example.com')
      expect(domains).toContain('example.com')
      expect(domains).not.toContain('other.com')
    }
  })

  it('host-only cookie must match exactly (no subdomain for host cookies)', () => {
    const result = sessionPolicy(
      state(['app.example.com', 'example.com'], ['https://app.example.com']),
      ['example.com'],
      new Set(['app.example.com']),
      'example.com',
      'app.example.com',
      covers('example.com'),
    )
    expect(result.refused).toBe(false)
    if (!result.refused) {
      const domains = result.state.cookies.map(c => c.domain)
      expect(domains).toContain('app.example.com')
      // 'example.com' host-only doesn't match 'app.example.com' as host
      expect(domains).not.toContain('example.com')
    }
  })
})

// --- origin filtering ---------------------------------------------------------

describe('sessionPolicy — origin filtering', () => {
  it('keeps origins of covered+visited hosts', () => {
    const result = sessionPolicy(
      state(['example.com'], ['https://example.com', 'https://example.com:8080', 'https://other.com']),
      ['example.com'],
      new Set(['example.com']),
      'example.com',
      'example.com',
      covers('example.com'),
    )
    expect(result.refused).toBe(false)
    if (!result.refused) {
      const origins = result.state.origins.map(o => o.origin)
      expect(origins).toContain('https://example.com')
      // Port 8080 — different host in the visitor set, but origins are matched by hostname
      // 'example.com' hostname matches https://example.com:8080 → kept.
      expect(origins).toContain('https://example.com:8080')
      expect(origins).not.toContain('https://other.com')
    }
  })

  it('two origins with different ports on the same host are kept or dropped separately', () => {
    // Both ports belong to 'example.com' — both included.
    const result = sessionPolicy(
      state(['example.com'], ['https://example.com:3000', 'https://example.com:4000']),
      ['example.com'],
      new Set(['example.com']),
      'example.com',
      'example.com',
      covers('example.com'),
    )
    expect(result.refused).toBe(false)
    if (!result.refused) {
      expect(result.state.origins.map(o => o.origin)).toEqual(
        expect.arrayContaining(['https://example.com:3000', 'https://example.com:4000'])
      )
    }
  })
})

// --- provider filtering -------------------------------------------------------

describe('sessionPolicy — provider filtering', () => {
  it('strips Google cookies when start is not a Google host', () => {
    const result = sessionPolicy(
      state(['accounts.google.com', 'example.com'], ['https://accounts.google.com', 'https://example.com']),
      ['example.com'],
      new Set(['example.com', 'accounts.google.com']),
      'example.com',               // start is not a Google host
      'example.com',
      covers('example.com'),
    )
    expect(result.refused).toBe(false)
    if (!result.refused) {
      const domains = result.state.cookies.map(c => c.domain)
      expect(domains).not.toContain('accounts.google.com')
      expect(domains).toContain('example.com')
    }
  })

  it('keeps Google origins when start IS a Google host (direct Google login)', () => {
    const result = sessionPolicy(
      state(['accounts.google.com'], ['https://accounts.google.com']),
      ['accounts.google.com'],
      new Set(['accounts.google.com']),
      'accounts.google.com',       // start is a Google host
      'accounts.google.com',
      covers('accounts.google.com'),
    )
    expect(result.refused).toBe(false)
    if (!result.refused) {
      const domains = result.state.cookies.map(c => c.domain)
      expect(domains).toContain('accounts.google.com')
    }
  })

  it('warns about mixed provider origins but does not refuse', () => {
    // Google added as a saved site (not via sso scope)
    const result = sessionPolicy(
      state(['accounts.google.com', 'example.com'], ['https://accounts.google.com', 'https://example.com']),
      ['example.com', 'accounts.google.com'],
      new Set(['example.com', 'accounts.google.com']),
      'example.com',
      'example.com',
      (h: string) => h === 'example.com' || h === 'accounts.google.com',
    )
    expect(result.refused).toBe(false)
    if (!result.refused) {
      expect(result.providerWarning).toBeTruthy()
      // Google cookies should not appear in filtered state.
      expect(result.state.cookies.map(c => c.domain)).not.toContain('accounts.google.com')
    }
  })
})

// --- provider filter uses def.cookies (regex), not host list ------------------

describe('sessionPolicy — provider filter via def.cookies', () => {
  it('strips a cookie matching the google def.cookies pattern (/\\.google\\./))', () => {
    const result = sessionPolicy(
      state(['youtube.google.com', 'example.com'], ['https://example.com']),
      ['example.com'],
      new Set(['example.com']),
      'example.com',
      'example.com',
      covers('example.com'),
    )
    expect(result.refused).toBe(false)
    if (!result.refused) {
      // youtube.google.com matches the google def.cookies pattern
      expect(result.state.cookies.map(c => c.domain)).not.toContain('youtube.google.com')
    }
  })
})
