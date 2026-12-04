import { describe, expect, it } from 'vitest'
import { generateKeyPair } from '../src/ecies.js'
import { loadGrants, openGrants } from '../src/grants.js'
import { guard } from '../src/server.js'
import { noteSecrets, safeMessage, withSecrets } from '../src/secrets.js'
import { FakeApi, grantRow, loginItem, openFrom } from './helpers.js'

// What Playwright threw on x.com: its call log spells out what was typed.
const PLAYWRIGHT = 'locator.fill: Timeout 10000ms exceeded.\nCall log:\n\u001b[2m  - waiting for locator(\'input[type="password"]\').first()\u001b[22m\n\u001b[2m    - fill("hunter2-secret")\u001b[22m\n'

describe('errors never carry a secret', () => {
  it('a tool error returned to the agent drops Playwright\'s call log and every value the call opened', async () => {
    const keys = await generateKeyPair()
    const row = await grantRow(loginItem(), keys.publicKey)
    const api = new FakeApi((m, p, b) => (p === '/agent/grants' ? { body: { grants: [row] } } : p === '/agent/grants/open' ? openFrom([row], b) : undefined))
    const out = await guard(async () => {
      const [g] = await loadGrants(api, keys.privateJwk)
      await openGrants(api, keys.privateJwk, [g], 'browser_login', '')
      throw new Error(PLAYWRIGHT)
    })
    expect(out).toMatchObject({ isError: true })
    const text = (out as { content: { text: string }[] }).content[0].text
    expect(text).toBe('locator.fill: Timeout 10000ms exceeded.')
    // Anywhere else in a message: replaced, its encodings too.
    const again = await guard(async () => {
      const [g] = await loadGrants(api, keys.privateJwk)
      await openGrants(api, keys.privateJwk, [g], 'run', '')
      throw new Error(`bad value hunter2-secret (${Buffer.from('hunter2-secret').toString('base64')}), secret JBSWY3DPEHPK3PXP`)
    })
    const t2 = (again as { content: { text: string }[] }).content[0].text
    expect(t2).not.toMatch(/hunter2|aHVudGVy|JBSWY3DP/)
    expect(t2).toContain('[REDACTED]')
  })

  it('each tool call has its own secrets, gone afterwards', async () => {
    await withSecrets(async () => { noteSecrets('one-call-secret') })
    expect(safeMessage(new Error('one-call-secret'))).toBe('one-call-secret') // outside any call: nothing held
    await withSecrets(async () => {
      noteSecrets('482913')
      expect(safeMessage(new Error('code 482913 rejected'))).toBe('code [REDACTED] rejected')
    })
  })
})

describe('sign in with a provider', () => {
  it('uses the one Google account the agent may sign in with, only when the login\'s grant allows Google', async () => {
    const { ssoGrants } = await import('../src/server.js')
    const keys = await generateKeyPair()
    const vercel = await grantRow(loginItem({ title: 'Vercel', urls: ['vercel.com'] }), keys.publicKey, { scope: { kind: 'login', sso: ['google', 'gitlab'] } })
    const plain = await grantRow(loginItem({ title: 'Plain', urls: ['plain.example'] }), keys.publicKey)
    const google = await grantRow(loginItem({ title: 'Google', urls: ['accounts.google.com'] }), keys.publicKey)
    const google2fa = await grantRow(loginItem({ title: 'Google (2FA only)', urls: ['accounts.google.com'] }), keys.publicKey, { scope: { kind: '2fa' } })
    const ctxOf = (rows: unknown[]) => ({ api: new FakeApi((m, p) => (p === '/agent/grants' ? { body: { grants: rows } } : undefined)), creds: { privateJwk: keys.privateJwk } as never })
    const grantsOf = async (rows: unknown[]) => loadGrants(ctxOf(rows).api, keys.privateJwk)
    const [v] = await grantsOf([vercel])
    // One Google account it may sign in with (a 2FA-only one doesn't count): that one. Unknown providers: ignored.
    expect((await ssoGrants(ctxOf([vercel, google, google2fa, plain]), v)).map(x => [x.provider, x.grant.title])).toEqual([['google', 'Google']])
    // Two: OTPilot doesn't guess.
    const other = await grantRow(loginItem({ title: 'Google work', urls: ['accounts.google.com'] }), keys.publicKey)
    expect(await ssoGrants(ctxOf([vercel, google, other]), v)).toEqual([])
    // A grant that doesn't allow Google: never.
    const [p] = await grantsOf([plain])
    expect(await ssoGrants(ctxOf([plain, google]), p)).toEqual([])
  })
})
