import { describe, expect, it } from 'vitest'
import { sessionPolicy, type StorageState } from '../src/sessionPolicy.js'
import { SSO_PROVIDERS } from '../src/browser.js'

function state(cookies: Partial<StorageState['cookies'][number]>[], origins: string[] = []): StorageState {
  const base = { name: 'sid', value: 'x', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' as const }
  return {
    cookies: cookies.map(c => ({ ...base, ...c })),
    origins: origins.map(o => ({ origin: o, localStorage: [] })),
  }
}

describe('sessionPolicy', () => {
  it('host-only cookie: exported for covered+visited host, not for sibling', () => {
    const s = state([
      { name: 'app', domain: 'app.example.com' },
      { name: 'sibling', domain: 'other.example.com' },
    ], ['https://app.example.com'])
    const result = sessionPolicy(s, ['app.example.com'], new Set(['app.example.com']), 'app.example.com')
    expect(result.refused).toBe(false)
    if (result.refused) return
    expect(result.state.cookies.map(c => c.name)).toEqual(['app'])
    expect(result.state.origins).toHaveLength(1)
  })

  it('domain cookie: exported when host is subdomain of domain', () => {
    const s = state([
      { name: 'cf', domain: '.example.com' },   // domain match: app.example.com ⊂ .example.com
      { name: 'other', domain: '.other.com' },   // no match
    ], ['https://app.example.com'])
    const result = sessionPolicy(s, ['app.example.com'], new Set(['app.example.com']), 'app.example.com')
    expect(result.refused).toBe(false)
    if (result.refused) return
    expect(result.state.cookies.map(c => c.name)).toEqual(['cf'])
  })

  it('SSO provider cookies never exported (google case)', () => {
    const s = state([
      { name: 'sid', domain: 'app.example.com' },
      { name: 'SAPISID', domain: '.google.com' },
      { name: 'cf_auth', domain: 'team.cloudflareaccess.com' },
    ], ['https://app.example.com'])
    const result = sessionPolicy(s, ['app.example.com'], new Set(['app.example.com']), 'app.example.com')
    expect(result.refused).toBe(false)
    if (result.refused) return
    expect(result.state.cookies.map(c => c.name)).toEqual(['sid'])
  })

  it('direct Google login: Google cookies ARE exported when start host is accounts.google.com', () => {
    const s = state([
      { name: 'SAPISID', domain: '.google.com' },
      { name: 'SID', domain: '.google.com' },
      { name: 'other', domain: 'example.com' },
    ], ['https://accounts.google.com'])
    const result = sessionPolicy(s, ['accounts.google.com'], new Set(['accounts.google.com']), 'accounts.google.com')
    expect(result.refused).toBe(false)
    if (result.refused) return
    // Google cookies are exported because we started on Google's host
    expect(result.state.cookies.map(c => c.name)).toContain('SAPISID')
    expect(result.state.cookies.map(c => c.name)).not.toContain('other')
  })

  it('no covered host visited: returns export_refused with actionable message', () => {
    const s = state([{ name: 'sid', domain: 'app.example.com' }])
    // visited some other host, not the covered one
    const result = sessionPolicy(s, ['app.example.com'], new Set(['external.example.com']), 'app.example.com')
    expect(result.refused).toBe(true)
    if (!result.refused) return
    expect(result.why).toBe('export_refused')
    expect(result.note).toMatch(/app\.example\.com/)
  })

  it('gateway synthetic: app+cloudflareaccess → CF auth cookie stripped, app cookie kept', () => {
    const s = state([
      { name: 'app_session', domain: 'app.internal.example.com' },
      { name: 'CF_Authorization', domain: 'app.cloudflareaccess.com' },
    ], ['https://app.internal.example.com'])
    // The login covers only the app host; Cloudflare Access is a gateway not in the login
    const result = sessionPolicy(s, ['app.internal.example.com'], new Set(['app.internal.example.com', 'app.cloudflareaccess.com']), 'app.internal.example.com')
    expect(result.refused).toBe(false)
    if (result.refused) return
    expect(result.state.cookies.map(c => c.name)).toEqual(['app_session'])
  })

  it('different port: same hostname with a different port is a distinct origin', () => {
    const s = state([
      { name: 'sid', domain: 'localhost' },
    ], ['http://localhost:3000', 'http://localhost:4000'])
    const result = sessionPolicy(s, ['localhost'], new Set(['localhost']), 'localhost')
    expect(result.refused).toBe(false)
    if (result.refused) return
    expect(result.state.cookies.map(c => c.name)).toContain('sid')
  })

  it('sibling host not covered: its cookie not exported, no refusal', () => {
    const s = state([
      { name: 'app', domain: 'app.example.com' },
      { name: 'api', domain: 'api.example.com' },
    ], ['https://app.example.com'])
    // 'api.example.com' visited but not covered
    const result = sessionPolicy(s, ['app.example.com'], new Set(['app.example.com', 'api.example.com']), 'app.example.com')
    expect(result.refused).toBe(false)
    if (result.refused) return
    expect(result.state.cookies.map(c => c.name)).toEqual(['app'])
  })

  it('provider mixed in login: provider cookies stripped, warning issued', () => {
    // accounts.google.com as a covered site (mixed login), not via sso scope
    const s = state([
      { name: 'app_session', domain: 'myapp.example.com' },
      { name: 'SAPISID', domain: '.google.com' },
    ], ['https://myapp.example.com', 'https://accounts.google.com'])
    const result = sessionPolicy(
      s,
      ['myapp.example.com', 'accounts.google.com'],
      new Set(['myapp.example.com', 'accounts.google.com']),
      'myapp.example.com',  // started at app, not Google
    )
    expect(result.refused).toBe(false)
    if (result.refused) return
    // Google cookie stripped
    expect(result.state.cookies.map(c => c.name)).toEqual(['app_session'])
    // Warning about mixed login
    expect(result.providerWarning).toBeTruthy()
    expect(result.providerWarning).toMatch(/Google/)
  })

  it('incident fixture: [app, accounts.google.com] item without sso + synthetic gateway', () => {
    // Reproduces the original incident pattern:
    // A login with both "app.example.com" and "accounts.google.com" as saved sites,
    // no sso scope. Sign-in visited the app and Google and a Cloudflare gateway.
    const s = state([
      { name: 'app_session', domain: 'app.example.com', secure: true },
      { name: 'SAPISID', domain: '.google.com', secure: true },
      { name: 'SID', domain: '.google.com', secure: true },
      { name: 'CF_Authorization', domain: 'team.cloudflareaccess.com', secure: true },
    ], ['https://app.example.com', 'https://accounts.google.com', 'https://team.cloudflareaccess.com'])
    const result = sessionPolicy(
      s,
      ['app.example.com', 'accounts.google.com'],  // both in the login
      new Set(['app.example.com', 'accounts.google.com', 'team.cloudflareaccess.com']),
      'app.example.com',  // started at app
    )
    expect(result.refused).toBe(false)
    if (result.refused) return
    // Google cookies stripped (mixed provider)
    expect(result.state.cookies.find(c => c.name === 'SAPISID')).toBeUndefined()
    expect(result.state.cookies.find(c => c.name === 'SID')).toBeUndefined()
    // Cloudflare Access cookie stripped (not in covered hosts)
    expect(result.state.cookies.find(c => c.name === 'CF_Authorization')).toBeUndefined()
    // App session kept
    expect(result.state.cookies.find(c => c.name === 'app_session')).toBeDefined()
    // Provider warning issued
    expect(result.providerWarning).toMatch(/Google/)
  })
})
