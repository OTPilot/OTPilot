import { describe, it, expect } from 'vitest'
import { sessionPolicy, type StorageState } from '../src/sessionPolicy.js'

// --- helpers ------------------------------------------------------------------

function makeCookie(domain: string, name = 'sid'): StorageState['cookies'][0] {
  return { name, value: 'x', domain, path: '/', expires: 0, httpOnly: false, secure: true, sameSite: 'Lax' }
}

function makeOrigin(origin: string): StorageState['origins'][0] {
  return { origin, localStorage: [{ name: 'k', value: 'v' }] }
}

/** Toy covers() predicate: host equals base or ends with '.base'. */
function coversBase(base: string): (h: string) => boolean {
  return (h: string) => h === base || h.endsWith(`.${base}`)
}

/** Build visitedHosts and visitedOrigins from a list of full URL strings. */
function visited(urls: string[]): { hosts: Set<string>; origins: Set<string> } {
  const hosts = new Set<string>()
  const origins = new Set<string>()
  for (const u of urls) {
    try { const p = new URL(u); hosts.add(p.hostname); origins.add(p.origin) } catch { /* skip */ }
  }
  return { hosts, origins }
}

function state(cookies: string[], origins: string[]): StorageState {
  return {
    cookies: cookies.map(d => makeCookie(d)),
    origins: origins.map(o => makeOrigin(o)),
  }
}

/** Shorthand: call sessionPolicy with visited URLs instead of explicit host/origin sets. */
function policy(
  st: StorageState,
  coveredHosts: string[],
  visitedUrls: string[],
  startHost: string,
  finalHost: string,
  covers: (h: string) => boolean,
) {
  const { hosts, origins } = visited(visitedUrls)
  return sessionPolicy(st, coveredHosts, hosts, origins, startHost, finalHost, covers)
}

// --- export_refused: no covered host visited ----------------------------------

describe('sessionPolicy — export_refused: no covered host visited', () => {
  it('returns refused=true when no covered host was visited', () => {
    const result = policy(
      state(['other.com'], ['https://other.com']),
      ['example.com'],
      ['https://other.com'],      // visited but not covered
      'example.com',
      'other.com',
      coversBase('example.com'),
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
    const result = policy(
      state(['example.com'], ['https://example.com']),
      ['example.com'],
      ['https://example.com'],
      'example.com',
      'other.example',
      coversBase('example.com'),
    )
    expect(result.refused).toBe(true)
    if (result.refused) {
      expect(result.why).toBe('export_refused')
      expect(result.note).toMatch(/other\.example/)
    }
  })

  it('allows when finalHost is covered', () => {
    const result = policy(
      state(['example.com'], ['https://example.com']),
      ['example.com'],
      ['https://app.example.com'],
      'example.com',
      'app.example.com',
      coversBase('example.com'),
    )
    expect(result.refused).toBe(false)
  })
})

// --- cookie filtering ---------------------------------------------------------

describe('sessionPolicy — cookie filtering', () => {
  it('keeps cookies that domain-match a covered visited host', () => {
    const result = policy(
      state(['.example.com', 'example.com', 'other.com'], ['https://example.com']),
      ['example.com'],
      ['https://example.com'],
      'example.com',
      'example.com',
      coversBase('example.com'),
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
    const result = policy(
      state(['app.example.com', 'example.com'], ['https://app.example.com']),
      ['example.com'],
      ['https://app.example.com'],
      'example.com',
      'app.example.com',
      coversBase('example.com'),
    )
    expect(result.refused).toBe(false)
    if (!result.refused) {
      const domains = result.state.cookies.map(c => c.domain)
      expect(domains).toContain('app.example.com')
      expect(domains).not.toContain('example.com')
    }
  })

  it('domain cookie (.example.com) matches subdomain', () => {
    const result = policy(
      state(['.example.com'], ['https://app.example.com']),
      ['example.com'],
      ['https://app.example.com'],
      'example.com',
      'app.example.com',
      coversBase('example.com'),
    )
    expect(result.refused).toBe(false)
    if (!result.refused) {
      expect(result.state.cookies.map(c => c.domain)).toContain('.example.com')
    }
  })
})

// --- origin filtering (exact URL.origin, scheme+host+port) ------------------

describe('sessionPolicy — origin filtering (exact origin match)', () => {
  it('keeps only the visited origin, not same-host different-port', () => {
    // Only https://example.com:3000 was visited; https://example.com:4000 was not.
    const result = policy(
      state(['example.com'], ['https://example.com:3000', 'https://example.com:4000']),
      ['example.com'],
      ['https://example.com:3000'],    // only port 3000 visited
      'example.com',
      'example.com',
      coversBase('example.com'),
    )
    expect(result.refused).toBe(false)
    if (!result.refused) {
      const origins = result.state.origins.map(o => o.origin)
      expect(origins).toContain('https://example.com:3000')
      expect(origins).not.toContain('https://example.com:4000')
      // Cookie for domain example.com is kept (hostname match for cookies)
      expect(result.state.cookies.map(c => c.domain)).toContain('example.com')
    }
  })

  it('both ports kept when both were visited', () => {
    const result = policy(
      state(['example.com'], ['https://example.com:3000', 'https://example.com:4000']),
      ['example.com'],
      ['https://example.com:3000', 'https://example.com:4000'],
      'example.com',
      'example.com',
      coversBase('example.com'),
    )
    expect(result.refused).toBe(false)
    if (!result.refused) {
      const origins = result.state.origins.map(o => o.origin)
      expect(origins).toContain('https://example.com:3000')
      expect(origins).toContain('https://example.com:4000')
    }
  })

  it('strips an origin that was not a main-frame navigation even if hostname matches', () => {
    // https://app.example.com was visited; https://api.example.com was not.
    const result = policy(
      state(['example.com'], ['https://app.example.com', 'https://api.example.com']),
      ['example.com'],
      ['https://app.example.com'],
      'example.com',
      'app.example.com',
      coversBase('example.com'),
    )
    expect(result.refused).toBe(false)
    if (!result.refused) {
      const origins = result.state.origins.map(o => o.origin)
      expect(origins).toContain('https://app.example.com')
      expect(origins).not.toContain('https://api.example.com')
    }
  })

  it('strips http origin even when hostname is covered (non-loopback)', () => {
    // The browser.ts covers() predicate rejects http for public hosts.
    // Simulate: covers() refuses http://example.com so it's not in visitedOrigins.
    const result = policy(
      state(['example.com'], ['http://example.com', 'https://example.com']),
      ['example.com'],
      ['https://example.com'],         // only https was visited
      'example.com',
      'example.com',
      coversBase('example.com'),
    )
    expect(result.refused).toBe(false)
    if (!result.refused) {
      const origins = result.state.origins.map(o => o.origin)
      expect(origins).toContain('https://example.com')
      expect(origins).not.toContain('http://example.com')
    }
  })
})

// --- provider filtering -------------------------------------------------------

describe('sessionPolicy — provider filtering', () => {
  it('strips Google cookies when start is not a Google host', () => {
    const result = policy(
      state(['accounts.google.com', 'example.com'], ['https://accounts.google.com', 'https://example.com']),
      ['example.com'],
      ['https://example.com', 'https://accounts.google.com'],
      'example.com',
      'example.com',
      coversBase('example.com'),
    )
    expect(result.refused).toBe(false)
    if (!result.refused) {
      const domains = result.state.cookies.map(c => c.domain)
      expect(domains).not.toContain('accounts.google.com')
      expect(domains).toContain('example.com')
    }
  })

  it('keeps Google origins when start IS a Google host (direct Google login)', () => {
    const result = policy(
      state(['accounts.google.com'], ['https://accounts.google.com']),
      ['accounts.google.com'],
      ['https://accounts.google.com'],
      'accounts.google.com',
      'accounts.google.com',
      coversBase('accounts.google.com'),
    )
    expect(result.refused).toBe(false)
    if (!result.refused) {
      expect(result.state.cookies.map(c => c.domain)).toContain('accounts.google.com')
    }
  })

  it('warns about mixed provider origins but does not refuse', () => {
    const result = policy(
      state(['accounts.google.com', 'example.com'], ['https://accounts.google.com', 'https://example.com']),
      ['example.com', 'accounts.google.com'],
      ['https://example.com', 'https://accounts.google.com'],
      'example.com',
      'example.com',
      (h: string) => h === 'example.com' || h === 'accounts.google.com',
    )
    expect(result.refused).toBe(false)
    if (!result.refused) {
      expect(result.providerWarning).toBeTruthy()
      expect(result.state.cookies.map(c => c.domain)).not.toContain('accounts.google.com')
    }
  })

  it('strips a cookie matching the google def.cookies pattern', () => {
    const result = policy(
      state(['youtube.google.com', 'example.com'], ['https://example.com']),
      ['example.com'],
      ['https://example.com'],
      'example.com',
      'example.com',
      coversBase('example.com'),
    )
    expect(result.refused).toBe(false)
    if (!result.refused) {
      expect(result.state.cookies.map(c => c.domain)).not.toContain('youtube.google.com')
    }
  })
})
