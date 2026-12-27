// browser_login saves a session only for a call that is still wanted: a call
// cancelled while the access is checked again before saving leaves nothing in
// the store, and its sign-in stops (the client never got a login_id).
import { createServer, type Server } from 'node:http'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { createServer as httpsServer } from 'node:https'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { chromium, type Page } from 'playwright-core'
import { fillHooks, humanWait, submitWait } from '../src/browser.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Api, ApiError } from '../src/api.js'
import { buildServer, whenIdle } from '../src/server.js'
import { jobTimes } from '../src/loginJobs.js'
import { agentSessionDir } from '../src/sessionStore.js'
import { generateKeyPair } from '../src/ecies.js'
import { grantRow, loginItem, openFrom } from './helpers.js'
import { browserAvailable } from './browserProbe.js'
import { signInFixture } from './signInFixture.js'

const browserOk = process.platform !== 'win32' && await browserAvailable()

/** An Api answered by an async handler, so a call can be held open. */
class HeldApi extends Api {
  constructor(private handler: (method: string, path: string, body: any) => Promise<{ status?: number; body: unknown } | undefined>) { super('http://fake') }
  async call<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
    const r = await this.handler(method, path, body)
    if (!r) throw new ApiError(404, { error: 'not found' })
    if ((r.status ?? 200) >= 400) throw new ApiError(r.status!, r.body)
    return { status: r.status ?? 200, body: r.body as T }
  }
}

let fixture: { base: string; server: Server }
beforeAll(async () => { humanWait.ms = 35_000; if (browserOk) fixture = await signInFixture() })
afterAll(async () => { if (fixture) await new Promise<void>(r => fixture.server.close(() => r())) })

async function setup(holdExport: boolean, item = loginItem({ urls: ['127.0.0.1'], totp: undefined })) {
  const home = mkdtempSync(join(tmpdir(), 'otpilot-cancel-'))
  const agentId = 'cancel-test'
  const dir = agentSessionDir(agentId, home)
  const keys = await generateKeyPair()
  const grant = await grantRow(item, keys.publicKey)
  let arrived!: () => void
  const exportArrived = new Promise<void>(r => { arrived = r })
  let release!: () => void
  const released = new Promise<void>(r => { release = r })
  let opened = false
  const uses: any[] = []
  const api = new HeldApi(async (m, p, b) => {
    if (p === '/agent/grants') {
      if (opened) { arrived(); if (holdExport) await released }
      return { body: { grants: [grant] } }
    }
    if (m === 'POST' && p === '/agent/grants/open') { opened = true; return openFrom([grant], b) }
    if (m === 'POST' && p === '/agent/client') return { body: {} }
    if (m === 'POST' && p === '/agent/uses') { uses.push(b); return { body: {} } }
    return undefined
  })
  const server = buildServer({ api, creds: { apiUrl: '', agentId, name: 'Claude', token: 't', publicKey: keys.publicKey, privateJwk: keys.privateJwk }, sessionHome: home })
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test', version: '1' })
  await Promise.all([server.connect(a), client.connect(b)])
  const files = () => readdirSync(dir)
  return { home, server, client, files, exportArrived, release, uses, dir }
}

describe.skipIf(!browserOk)('browser_login cancellation', () => {
  it('A completed sign-in saves exactly one session file.', async () => {
    const t = await setup(false)
    try {
      const r = await t.client.callTool({ name: 'browser_login', arguments: { account: 'Staging', url: fixture.base } }) as { isError?: boolean; content: { text: string }[] }
      expect(r.isError).toBeFalsy()
      expect(r.content[0].text).toMatch(/^Signed in/)
      expect(t.files().filter(n => n.endsWith('.json'))).toHaveLength(1)
      expect(t.files().filter(n => n.endsWith('.staging'))).toHaveLength(0)
    } finally { await t.client.close(); rmSync(t.home, { recursive: true, force: true }) }
  }, 60_000)

  it('A call cancelled while the access is checked before saving saves no session.', async () => {
    const t = await setup(true)
    try {
      const cancel = new AbortController()
      const call = t.client.callTool({ name: 'browser_login', arguments: { account: 'Staging', url: fixture.base } }, undefined, { signal: cancel.signal }).catch(e => e)
      await t.exportArrived
      cancel.abort()
      await call
      t.release()
      await whenIdle(t.server) // the sign-in and its save attempt have finished
      expect(t.files().filter(n => n.endsWith('.json'))).toHaveLength(0)
      expect(t.uses).toEqual([]) // never handed a login_id: not an attempt
      expect(t.files().filter(n => n.endsWith('.staging'))).toHaveLength(0)
    } finally { t.release(); await t.client.close(); rmSync(t.home, { recursive: true, force: true }) }
  }, 60_000)

  it('A sign-in longer than the first answer comes back pending; the check saves its session once.', async () => {
    const t = await setup(false)
    const answerMs = jobTimes.answerMs
    jobTimes.answerMs = 300
    try {
      const r = await t.client.callTool({ name: 'browser_login', arguments: { account: 'Staging', url: `${fixture.base}slow` } }) as { structuredContent?: any }
      expect(r.structuredContent).toMatchObject({ status: 'pending', login_id: expect.any(String) })
      expect(t.files().filter(n => n.endsWith('.json'))).toHaveLength(0)
      jobTimes.answerMs = 30_000
      const done = await t.client.callTool({ name: 'check_browser_login', arguments: { login_id: r.structuredContent.login_id } }) as { structuredContent?: any }
      expect(done.structuredContent).toMatchObject({ status: 'signed_in', storage_state: expect.stringMatching(/\.json$/) })
      const again = await t.client.callTool({ name: 'check_browser_login', arguments: { login_id: r.structuredContent.login_id } }) as { structuredContent?: any }
      expect(again.structuredContent.storage_state).toBe(done.structuredContent.storage_state)
      expect(t.files().filter(n => n.endsWith('.json'))).toHaveLength(1)
    } finally { jobTimes.answerMs = answerMs; await t.client.close(); rmSync(t.home, { recursive: true, force: true }) }
  }, 60_000)
})

describe.skipIf(!browserOk)('the person acting in the visible window while the sign-in is pending', () => {
  // `while it looks`: the click lands after OTPilot saw the page loaded and before it reads what it asks for.
  it.each(['any time', 'while it looks'])('a click on a link in the window (%s): the sign-in goes on from the page the person reached, and a check never loses it', async when => {
    // A username step that never moves on (the site ignores the submit), and a
    // link to another sign-in page the person clicks.
    const site = createServer(async (req, res) => {
      let data = ''
      for await (const c of req) data += c
      const send = (body: string, headers: Record<string, string> = {}) => { res.writeHead(200, { 'content-type': 'text/html', ...headers }); res.end(`<!doctype html><html><body>${body}</body></html>`) }
      const path = new URL(req.url || '/', 'http://x').pathname
      if (path === '/stuck') return send('<form onsubmit="event.preventDefault()"><input name="email" type="email" autocomplete="username"><button>Next</button></form><p><a id="other" href="/real">Use your password instead</a></p>')
      // A page drawn in two parts: committed first (no form yet), its form a moment later.
      if (path === '/real' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/html' })
        res.write(`<!doctype html><html><body><p>Loading${' '.repeat(2048)}</p>`)
        await new Promise(r => setTimeout(r, 1500))
        res.end('<form method="post" action="/real"><input name="email" type="email" autocomplete="username"><input type="password" name="pw"><button>Sign in</button></form></body></html>')
        return
      }
      if (path === '/real') return new URLSearchParams(data).get('pw') === 'hunter2-secret'
        ? send('<h1>Dashboard</h1><a href="/logout">Sign out</a>', { 'set-cookie': 'session=signed-in; Path=/' })
        : send('wrong')
      res.writeHead(404); res.end()
    })
    await new Promise<void>(r => site.listen(0, '127.0.0.1', () => r()))
    const base = `http://127.0.0.1:${(site.address() as { port: number }).port}/`
    // The window OTPilot opens (headless here), and its page, for the person's click.
    let page: Page | undefined
    const launch = chromium.launch.bind(chromium)
    const stub = vi.spyOn(chromium, 'launch').mockImplementation(async opts => {
      const browser = await launch({ ...opts, headless: true })
      const newContext = browser.newContext.bind(browser)
      vi.spyOn(browser, 'newContext').mockImplementation(async o => { const c = await newContext(o); c.on('page', p => { page = p }); return c })
      return browser
    })
    vi.stubEnv('DISPLAY', ':fixture')
    const wait = submitWait.ms
    submitWait.ms = 1_000
    const answerMs = jobTimes.answerMs
    jobTimes.answerMs = 300
    const t = await setup(false)
    try {
      const first = await t.client.callTool({ name: 'browser_login', arguments: { account: 'Staging', url: `${base}stuck`, show_browser: true } }) as { structuredContent?: any }
      expect(first.structuredContent).toMatchObject({ status: 'pending' })
      const login_id = first.structuredContent.login_id
      // Until OTPilot waits for the person in the window.
      for (let i = 0; i < 100; i++) {
        const r = await t.client.callTool({ name: 'check_browser_login', arguments: { login_id } }) as { structuredContent?: any }
        expect(r.structuredContent.status).toBe('pending')
        if (r.structuredContent.stage === 'intervention') break
      }
      if (when === 'any time') await page!.click('#other')
      else {
        fillHooks.whileWaiting = async pg => {
          fillHooks.whileWaiting = undefined
          await pg.click('#other', { noWaitAfter: true })
          await pg.waitForURL('**/real', { waitUntil: 'commit' })
        }
      }
      jobTimes.answerMs = 45_000
      const done = await t.client.callTool({ name: 'check_browser_login', arguments: { login_id } }) as { structuredContent?: any; content: { text: string }[] }
      expect(done.content[0].text).not.toMatch(/restarted/)
      expect(done.structuredContent).toMatchObject({ status: 'signed_in' })
      expect(t.files().filter(n => n.endsWith('.json'))).toHaveLength(1)
    } finally {
      fillHooks.whileWaiting = undefined
      submitWait.ms = wait; jobTimes.answerMs = answerMs; stub.mockRestore(); vi.unstubAllEnvs()
      await t.client.close(); rmSync(t.home, { recursive: true, force: true }); await new Promise<void>(r => site.close(() => r()))
    }
  }, 120_000)
})

describe.skipIf(!browserOk)('a direct Google sign-in the person finishes in the visible window', () => {
  it('a verification the person completes, landing on myaccount.google.com: check_browser_login gives one session, Google\'s only', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'direct-manual-'))
    const key = join(tmp, 'key.pem'), cert = join(tmp, 'cert.pem')
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=fixture.test', '-keyout', key, '-out', cert], { stdio: 'ignore' })
    const site = httpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
      let data = ''
      for await (const c of req) data += c
      const url = new URL(req.url!, `https://${req.headers.host}`)
      const send = (body: string, headers: Record<string, string> = {}) => { res.writeHead(200, { 'content-type': 'text/html', ...headers }); res.end(`<!doctype html><html><head><title>Google</title></head><body>${body}</body></html>`) }
      if (url.pathname === '/login' && req.method === 'GET') return send('<form method="post"><input name="username" autocomplete="username"><input type="password" name="password"><button>Next</button></form>')
      // After the password: a code the site emailed, for the person.
      if (url.pathname === '/login') return send('<h1>Check your email</h1><p>We sent a code to your email.</p><form method="post" action="/verify"><input id="code" name="code" autocomplete="one-time-code"><button id="verify">Verify</button></form>')
      if (url.pathname === '/verify') {
        if (new URLSearchParams(data).get('code') !== '123456') return send('wrong code')
        res.writeHead(303, { location: `https://myaccount.google.com:${port}/home`, 'set-cookie': 'SID=1; Domain=google.com; Path=/; Secure' }); res.end(); return
      }
      if (url.pathname === '/px') return send('px', { 'set-cookie': 'track=1; Path=/; Secure; SameSite=None' })
      // Its signed-in page draws its sign-out a moment after loading (an app hydrating).
      send(`<h1>Google Account</h1><div id="menu"></div><script>setTimeout(() => { menu.innerHTML = '<a href="/logout">Sign out</a>' }, 1500)</script><iframe src="https://tracker.fixture.test:${port}/px"></iframe>`, { 'set-cookie': 'MA=1; Path=/; Secure' })
    })
    await new Promise<void>(r => site.listen(0, '127.0.0.1', r))
    const port = (site.address() as { port: number }).port
    let page: Page | undefined
    const launch = chromium.launch.bind(chromium)
    const stub = vi.spyOn(chromium, 'launch').mockImplementation(async opts => {
      const browser = await launch({ ...opts, headless: true, args: [...(opts?.args ?? []), '--no-proxy-server', '--host-resolver-rules=MAP *.fixture.test 127.0.0.1, MAP *.google.com 127.0.0.1'] })
      const newContext = browser.newContext.bind(browser)
      vi.spyOn(browser, 'newContext').mockImplementation(async o => { const c = await newContext({ ...o, ignoreHTTPSErrors: true }); c.on('page', p => { page = p }); return c })
      return browser
    })
    vi.stubEnv('DISPLAY', ':fixture')
    const answerMs = jobTimes.answerMs
    jobTimes.answerMs = 300
    const google = loginItem({ title: 'Google', urls: [`https://accounts.google.com:${port}/login`], totp: undefined,
      fields: [{ id: 'username', label: 'Username', value: 'me@gmail.com' }, { id: 'password', label: 'Password', value: 'google-pw' }] })
    const t = await setup(false, google)
    try {
      const first = await t.client.callTool({ name: 'browser_login', arguments: { account: 'Google', show_browser: true } }) as { structuredContent?: any }
      expect(first.structuredContent).toMatchObject({ status: 'pending' })
      const login_id = first.structuredContent.login_id
      for (let i = 0; i < 100; i++) {
        const r = await t.client.callTool({ name: 'check_browser_login', arguments: { login_id } }) as { structuredContent?: any }
        expect(r.structuredContent.status).toBe('pending')
        if (r.structuredContent.stage === 'intervention') break
      }
      // The person types the emailed code and verifies.
      await page!.fill('#code', '123456')
      await page!.click('#verify')
      jobTimes.answerMs = 45_000
      const done = await t.client.callTool({ name: 'check_browser_login', arguments: { login_id } }) as { structuredContent?: any }
      expect(done.structuredContent).toMatchObject({ status: 'signed_in' })
      const again = await t.client.callTool({ name: 'check_browser_login', arguments: { login_id } }) as { structuredContent?: any }
      expect(again.structuredContent.storage_state).toBe(done.structuredContent.storage_state)
      expect(t.files().filter(n => n.endsWith('.json'))).toHaveLength(1)
      const state = JSON.parse(readFileSync(done.structuredContent.storage_state, 'utf8'))
      expect(state.cookies.length).toBeGreaterThan(0)
      expect(state.cookies.every((c: { domain: string }) => /(^|\.)google\.com$/.test(c.domain))).toBe(true)
      expect(state.origins.every((o: { origin: string }) => /^https:\/\/[a-z]+\.google\.com:\d+$/.test(o.origin))).toBe(true)
    } finally {
      jobTimes.answerMs = answerMs; stub.mockRestore(); vi.unstubAllEnvs()
      await t.client.close(); rmSync(t.home, { recursive: true, force: true }); rmSync(tmp, { recursive: true, force: true })
      await new Promise<void>(r => site.close(() => r()))
    }
  }, 120_000)
})
