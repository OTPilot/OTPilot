// A visible window through the server: the permission waits (an "ask every
// time" approval, and the access checked again after the person's step) change
// nothing of the sign-in. A real browser; pages and the API answered locally.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chromium, type BrowserContext, type Route } from 'playwright-core'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { fillHooks } from '../src/browser.js'
import { generateKeyPair } from '../src/ecies.js'
import { pollEvery } from '../src/grants.js'
import { buildServer } from '../src/server.js'
import { browserAvailable } from './browserProbe.js'
import { FakeApi, grantRow, loginItem, openFrom } from './helpers.js'

const browserOk = await browserAvailable()
pollEvery.ms = 100
const APP = 'https://app.example'
const page = (body: string) => `<!doctype html><html><head><title>Fixture</title></head><body>${body}</body></html>`

const homes: string[] = []
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); fillHooks.whileWaiting = undefined; for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true }) })

describe.skipIf(!browserOk)('a visible window through the server', () => {
  it('approval, the person\'s emailed code, the access checked again, the session saved', async () => {
    const launch = chromium.launch.bind(chromium)
    vi.spyOn(chromium, 'launch').mockImplementation(async opts => {
      const browser = await launch({ ...opts, headless: true })
      const newContext = browser.newContext.bind(browser)
      vi.spyOn(browser, 'newContext').mockImplementation(async o => {
        const context: BrowserContext = await newContext(o)
        await context.route('**/*', async (route: Route) => {
          const url = new URL(route.request().url()), method = route.request().method()
          const send = (body: string, cookie?: string) => route.fulfill({ contentType: 'text/html', body: page(body), ...(cookie ? { headers: { 'set-cookie': cookie } } : {}) })
          if (url.pathname === '/login' && method === 'GET') return send('<form method="post" action="/login"><input name="email" type="email" autocomplete="username"><input name="pw" type="password" autocomplete="current-password"><button>Sign in</button></form>')
          if (url.pathname === '/login') return send('<h1>Check your email</h1><p>We sent a code to your email.</p><form method="post" action="/done"><input name="code" autocomplete="one-time-code"><button id="done">Verify</button></form>', 'half=1; Path=/; Secure')
          if (url.pathname === '/done') return send('<h1>Dashboard</h1><a href="/logout">Sign out</a>', 'session=ok; Path=/; Secure')
          await route.abort().catch(() => {})
        })
        return context
      })
      return browser
    })
    let turns = 0
    fillHooks.whileWaiting = async pg => { if (++turns !== 3) return; await pg.fill('input[name="code"]', '123456'); await pg.click('#done') }
    vi.stubEnv('DISPLAY', ':fixture')

    const home = mkdtempSync(join(tmpdir(), 'otpilot-window-'))
    homes.push(home)
    const keys = await generateKeyPair()
    const item = loginItem({ title: 'App', urls: ['app.example'], totp: null })
    const row = await grantRow(item, keys.publicKey, { askEveryTime: true })
    let polls = 0
    const api = new FakeApi((m, p, b) => {
      if (p === '/agent/grants') return { body: { grants: [row] } }
      if (p === '/agent/grants/open') return openFrom([row], b)
      if (p === '/agent/requests' && m === 'POST') return { body: { id: '11111111-1111-4111-8111-111111111111' } }
      if (p.startsWith('/agent/requests/')) return { body: { status: ++polls > 3 ? 'allowed' : 'pending' } }
      return { body: {} }
    })
    const server = buildServer({ api, creds: { apiUrl: '', agentId: 'window', name: 'Claude', token: 't', publicKey: keys.publicKey, privateJwk: keys.privateJwk }, sessionHome: home })
    const [a, b] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'test', version: '1' })
    await Promise.all([server.connect(a), client.connect(b)])
    const started = Date.now()
    const r = await client.callTool({ name: 'browser_login', arguments: { account: 'App', url: `${APP}/login`, show_browser: true } }) as { content: { text: string }[]; structuredContent?: any }
    expect(r.structuredContent, r.content[0].text).toMatchObject({ status: 'signed_in' })
    expect(Date.now() - started).toBeLessThan(25_000)
    // Listed for the sign-in, before the open, after the person's step and before saving.
    expect(api.calls.filter(c => c === 'GET /agent/grants').length).toBeGreaterThanOrEqual(3)
  })
})
