// "Use what we have first, and only then ask a person": the authenticator app
// instead of a sent code, one change of method (password / Google), the
// missing authenticator or provider account asked for, and what the user is
// told when nothing else works. All pages are answered locally: no network.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chromium, type BrowserContext, type Route } from 'playwright-core'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { browserLogin, humanWait, screen, SignInRefused, type LoginResult } from '../src/browser.js'
import { signInHelp, tellTheUser, type HelpContext } from '../src/loginOptions.js'
import { buildServer, wait } from '../src/server.js'
import { approvalWait } from '../src/loginFeedback.js'
import { jobTimes } from '../src/loginJobs.js'
import type { VaultItem } from '../src/extension.js'
import { browserAvailable } from './browserProbe.js'
import { generateKeyPair } from '../src/ecies.js'
import { FakeApi, grantRow, loginItem, openFrom } from './helpers.js'

const browserOk = await browserAvailable()
humanWait.ms = 2_000
wait.ms = 100
const APP = 'https://app.example', GOOGLE = 'https://accounts.google.com'
const SECRET = 'JBSWY3DPEHPK3PXP'
const google = (over: Partial<VaultItem> = {}) => loginItem({ title: 'Google', urls: ['accounts.google.com'], totp: null,
  fields: [{ id: 'username', label: 'Username', value: 'me@gmail.com' }, { id: 'password', label: 'Password', value: 'google-pass-1' }], ...over })
const app = (over: Partial<VaultItem> = {}) => loginItem({ title: 'App', urls: ['app.example'], totp: null,
  fields: [{ id: 'username', label: 'Username', value: 'me@app.example' }, { id: 'password', label: 'Password', value: 'app-pass-1' }], ...over })

const page = (body: string) => `<!doctype html><html><head><title>Fixture</title></head><body>${body}</body></html>`
const form = (action: string, inner: string, button = 'Sign in') => `<form method="post" action="${action}">${inner}<button>${button}</button></form>`
const LOGIN = form('/login', '<input name="email" type="email" autocomplete="username"><input name="pw" type="password" autocomplete="current-password">')
const WITH_GOOGLE = `${LOGIN}<a href="${APP}/to-google">Continue with Google</a><a href="#">Continue with Apple</a>`
const HOME = '<h1>Dashboard</h1><a href="/logout">Sign out</a>'
const SMS = (menu: boolean) => `<h1>2-Step Verification</h1><p>We sent a text message with a code to your phone.</p>
  ${form('/sms', '<label>SMS code <input name="smsCode" autocomplete="one-time-code"></label>', 'Verify')}${menu ? '<a href="/methods">Try another way</a>' : ''}`
const PHONE = '<h1>2-Step Verification</h1><p>Check your phone. Tap Yes on the notification to sign in.</p><a href="/methods">Try another way</a>'
const METHODS = '<h1>2-Step Verification</h1><a href="/totp">Use your authenticator app</a>'
const EMAILED_CODE = `<h1>Check your email</h1><p>We sent a code to your email.</p>${form('/code', '<input name="code" autocomplete="one-time-code">', 'Verify')}`
const TOTP = `<h1>2-Step Verification</h1>${form('/totp', '<label>Authenticator app code <input name="totp" autocomplete="one-time-code"></label>', 'Verify')}`

type Site = {
  start?: string
  /** What the password POST answers. */
  afterPassword?: string
  afterGoogle?: string
  /** The page Google's button leads to (on accounts.google.com). */
  googlePage?: string
  /** What Google's password POST answers (else back to the app, signed in). */
  googleAfter?: string
  status?: number
}

function fixture(site: Site = {}) {
  const posts: { path: string; body: string }[] = []
  const launch = chromium.launch.bind(chromium)
  let launches = 0
  vi.spyOn(chromium, 'launch').mockImplementation(async opts => {
    launches++
    const browser = await launch({ ...opts, headless: true })
    const newContext = browser.newContext.bind(browser)
    vi.spyOn(browser, 'newContext').mockImplementation(async o => {
      const context: BrowserContext = await newContext(o)
      await context.route('**/*', async (route: Route) => {
        const url = new URL(route.request().url()), method = route.request().method()
        const send = (body: string, status = 200, cookie?: string) => route.fulfill({ status, contentType: 'text/html', body: page(body), ...(cookie ? { headers: { 'set-cookie': cookie } } : {}) })
        const home = () => send(HOME, 200, 'session=ok; Path=/; Secure')
        if (method === 'POST') posts.push({ path: url.origin === GOOGLE ? `google${url.pathname}` : url.pathname, body: route.request().postData() || '' })
        if (url.origin === APP) {
          if (url.pathname === '/login' && method === 'GET') return send(site.start ?? WITH_GOOGLE)
          if (url.pathname === '/login') return send(site.afterPassword ?? HOME, site.status ?? 200, 'session=ok; Path=/; Secure')
          if (url.pathname === '/to-google') return send(`<script>location.replace('${GOOGLE}/signin')</script>`)
          if (url.pathname === '/callback') return site.afterGoogle ? send(site.afterGoogle) : home()
          if (url.pathname === '/password' || url.pathname === '/user') return send(LOGIN)
          if (url.pathname === '/username') return send(EMAILED_CODE)
          if (url.pathname === '/methods') return send(METHODS)
          if (url.pathname === '/totp' && method === 'GET') return send(TOTP)
          if (url.pathname === '/totp' || url.pathname === '/sms') return home()
        }
        if (url.origin === GOOGLE) {
          if (url.pathname === '/signin' && method === 'GET') return send(site.googlePage ?? form('/signin', '<input name="identifier" type="email" autocomplete="username"><input name="Passwd" type="password">', 'Next'))
          if (url.pathname === '/signin') return send(site.googleAfter ?? `<script>location.replace('${APP}/callback')</script>`)
          if (url.pathname === '/methods') return send(METHODS)
          if (url.pathname === '/totp' && method === 'GET') return send(TOTP)
          if (url.pathname === '/totp') return send(`<script>location.replace('${APP}/callback')</script>`)
        }
        await route.abort().catch(() => {})
      })
      return context
    })
    return browser
  })
  return { posts, paths: () => posts.map(p => p.path), launches: () => launches }
}

const run = (item: VaultItem, opts: Parameters<typeof browserLogin>[1] = {}) => browserLogin(item, { url: `${APP}/login`, show: false, ...opts })
// A fresh account each time: a code asked for mid sign-in is added to the copy.
const sso = () => [{ provider: 'google' as const, item: google() }]

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })

describe.skipIf(!browserOk)('what the agent already has comes first', () => {
  it('a phone approval with an authenticator code at hand: signs in by itself', async () => {
    const f = fixture({ afterPassword: PHONE })
    const r = await run(app({ totp: { secret: SECRET } }))
    expect(r.status, r.note).toBe('signed_in')
    expect(f.paths()).toEqual(['/login', '/totp'])
  })

  it('a text-message code with an app behind the menu: signs in, and the SMS field gets nothing', async () => {
    const f = fixture({ afterPassword: SMS(true) })
    const r = await run(app({ totp: { secret: SECRET } }))
    expect(r.status, r.note).toBe('signed_in')
    expect(f.paths()).toEqual(['/login', '/totp'])
    expect(f.launches()).toBe(1)
  })

  it('a text-message code with no app option: a person, the SMS field untouched', async () => {
    const f = fixture({ start: LOGIN, afterPassword: SMS(false) })
    const r = await run(app({ totp: { secret: SECRET } }))
    expect(r).toMatchObject({ status: 'needs_user', why: 'code_sent', intervention: 'sms', sent: [] })
    expect(f.paths()).toEqual(['/login'])
  })

  it('a phone approval with nothing else: said as such', async () => {
    fixture({ start: LOGIN, afterPassword: PHONE })
    const r = await run(app())
    expect(r).toMatchObject({ status: 'needs_user', why: '2fa_step', intervention: 'phone_approval' })
  })

  it('the site asks for the app and its copy has no code: asked, and the sign-in goes on', async () => {
    const f = fixture({ start: LOGIN, afterPassword: TOTP })
    const needTotp = vi.fn(async () => ({ secret: SECRET }))
    const r = await run(app(), { needTotp })
    expect(r.status, r.note).toBe('signed_in')
    expect(needTotp.mock.calls).toEqual([[null]])
    expect(f.paths()).toEqual(['/login', '/totp'])
  })

  it('the provider asks for the app and its copy has no code: asked for that account, and the sign-in goes on', async () => {
    const f = fixture({ start: '<a href="/to-google">Continue with Google</a>', googleAfter: TOTP })
    const needTotp = vi.fn(async () => ({ secret: SECRET }))
    const r = await run(app({ fields: [] }), { sso: sso(), needTotp })
    expect(r.status, r.note).toBe('signed_in')
    expect(needTotp.mock.calls).toEqual([['google']])
    expect(f.paths()).toEqual(['google/signin', 'google/totp'])
  })

  it('not approved in time: it says which account lacks the code', async () => {
    fixture({ start: '<a href="/to-google">Continue with Google</a>', googleAfter: TOTP })
    const r = await run(app({ fields: [] }), { sso: sso(), needTotp: async () => null })
    expect(r).toMatchObject({ status: 'needs_user', why: 'no_2fa_code', needs: '2fa', provider: 'google' })
    expect(r.note).toContain('Google login')
  })
})

describe.skipIf(!browserOk)('one other method, once', () => {
  const EMAILED = EMAILED_CODE

  it('an emailed code after the password: Google, and the password is sent once', async () => {
    const f = fixture({ afterPassword: EMAILED })
    const r = await run(app(), { sso: sso() })
    expect(r.status, r.note).toBe('signed_in')
    expect(r.provider).toBe('google')
    expect(f.paths()).toEqual(['/login', 'google/signin'])
    // Only the app's cookies: never the provider's.
    expect(r.session!.cookies.map(c => c.domain)).toEqual(['app.example'])
  })

  it('a rejected password: Google once, never the password again', async () => {
    const f = fixture({ afterPassword: `<p>Wrong password.</p>${WITH_GOOGLE}` })
    const r = await run(app(), { sso: sso() })
    expect(r.status, r.note).toBe('signed_in')
    expect(f.paths()).toEqual(['/login', 'google/signin'])
  })

  it('a username-first form used Google first and stopped at its consent: then the password, once', async () => {
    const f = fixture({ start: `${form('/user', '<input name="email" type="email" autocomplete="username">', 'Next')}<a href="/to-google">Continue with Google</a><a href="/password">Use password instead</a>`,
      googlePage: '<h1>App wants access to your Google Account</h1><button>Allow</button>' })
    const r = await run(app(), { sso: sso() })
    expect(r.status, r.note).toBe('signed_in')
    expect(r.note).toContain('Signed in with the password')
    expect(f.paths()).toEqual(['/user', '/login'])
    expect(f.launches()).toBe(2)
  })

  it.each([
    ['a captcha', { afterPassword: `${EMAILED}<div style="width:300px;height:80px">Verify you are human</div>` }],
    ['a limit said on the page', { afterPassword: `${EMAILED}<p>Too many attempts, try again later.</p>` }],
    ['an HTTP 429', { afterPassword: EMAILED, status: 429 }],
  ] as [string, Site][])('nothing else is tried after %s', async (_, site) => {
    const f = fixture(site)
    const r = await run(app(), { sso: sso() })
    expect(r.status).toBe('needs_user')
    expect(f.paths()).toEqual(['/login'])
    expect(f.launches()).toBe(1)
  })

  it('a method the login does not allow is never used', async () => {
    const f = fixture({ afterPassword: EMAILED })
    const r = await run(app())
    expect(r).toMatchObject({ status: 'needs_user', why: 'code_sent' })
    expect(r.methods!.offered).toEqual(expect.arrayContaining(['password', 'google', 'apple']))
    expect(f.paths()).toEqual(['/login'])
    expect(f.launches()).toBe(1)
  })

  it('a username sent on its own (the code emailed for it) is not sent again', async () => {
    const f = fixture({ start: `${form('/username', '<input name="email" type="email" autocomplete="username">', 'Next')}<a href="/password">Use password instead</a>` })
    const r = await run(app())
    expect(r.status, r.note).toBe('signed_in')
    expect(f.paths()).toEqual(['/username', '/login'])
  })

  it('in a visible window nothing is retried: the person was waited for there', async () => {
    const f = fixture({ afterPassword: EMAILED })
    vi.stubEnv('DISPLAY', ':fixture')
    const r = await run(app(), { sso: sso(), show: true })
    expect(r.status).toBe('needs_user')
    expect(f.launches()).toBe(1)
    expect(f.paths()).toEqual(['/login'])
  })
})

const context: HelpContext = { offered: ['password', 'google', 'apple'], tried: ['password'], halted: false, why: 'code_sent', intervention: 'email',
  hasPassword: true, hasTotp: false, allowed: [], accounts: [], several: [], shown: false, screen: true }

describe('what the user is told', () => {
  it('the easiest first, three at most, closed states', () => {
    const help = signInHelp(context)!
    expect(help.options).toEqual(expect.arrayContaining([{ method: 'password', state: 'tried' }, { method: 'google', state: 'not_allowed' },
      { method: 'apple', state: 'unsupported' }, { method: 'email_code', state: 'needs_person' }]))
    expect(help.steps).toHaveLength(3)
    expect(help.steps[0]).toContain('show_browser: true')
    expect(help.steps[0]).toContain('3 minutes')
    expect(help.steps[1]).toContain('More options')
    expect(help.steps[2]).toContain('authenticator')
    expect(tellTheUser(help)).toMatch(/^A person is needed: tell the user now.*Tell the user: 1\. /)
    expect(tellTheUser(help)).toContain('Apple isn\'t supported')
  })

  it('no screen, no window; a window already tried says so', () => {
    expect(tellTheUser(signInHelp({ ...context, screen: false })!)).not.toContain('show_browser')
    expect(signInHelp({ ...context, shown: true })!.steps[0]).toContain('waited')
  })

  it('a limit: nothing to retry; a missing account or password: how to add it', () => {
    expect(signInHelp({ ...context, halted: true })!.steps).toEqual([])
    expect(signInHelp({ ...context, why: 'limited' })).toBeNull()
    expect(signInHelp({ ...context, why: 'sso_step', intervention: undefined, tried: [], missing: true, allowed: ['google'] })!.steps[0]).toContain('their Google login')
    expect(signInHelp({ ...context, why: 'password_not_allowed', intervention: undefined, tried: [], hasPassword: false, offered: ['password'] })!.steps[0]).toContain('save the site\'s password')
    expect(signInHelp({ ...context, intervention: 'phone_approval', why: '2fa_step' })!.steps[0]).toContain('approve the sign-in on their phone')
  })
})

describe('the server: asking before opening, and not repeating', () => {
  const homes: string[] = []
  afterEach(() => { for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true }) })

  type Setup = {
    app?: Partial<VaultItem>
    label?: object
    sso?: boolean
    /** Google accounts allowed from the start, and after the request is allowed. */
    googles?: number
    afterAllow?: number
    signIn?: (o: any) => Promise<Partial<LoginResult>>
  }
  async function setup(o: Setup = {}) {
    const home = mkdtempSync(join(tmpdir(), 'otpilot-ways-'))
    homes.push(home)
    const keys = await generateKeyPair()
    const item = app(o.app)
    const appRow = await grantRow(item, keys.publicKey, { scope: { kind: 'login', ...(o.sso === false ? {} : { sso: ['google'] }) }, label: o.label })
    const googles = await Promise.all([0, 1].map(i => grantRow(google({ title: `Google ${i + 1}`, totp: { secret: SECRET } }), keys.publicKey)))
    let count = o.googles ?? 0
    const opens: any[] = [], requests: any[] = [], uses: any[] = []
    const rows = () => [appRow, ...googles.slice(0, count)]
    const api = new FakeApi((m, p, b) => {
      if (p === '/agent/grants') return { body: { grants: rows() } }
      if (p === '/agent/grants/open') { opens.push(b); return openFrom(rows(), b) }
      if (p === '/agent/requests' && m === 'POST') { requests.push(b); return { body: { id: '11111111-1111-4111-8111-111111111111' } } }
      if (p.startsWith('/agent/requests/')) {
        if (o.afterAllow === undefined) return { body: { status: 'pending' } }
        count = o.afterAllow
        return { body: { status: 'allowed' } }
      }
      if (p === '/agent/uses') { uses.push(b); return { body: {} } }
      return { body: {} }
    })
    const signIns: any[] = []
    const signIn = async (_: unknown, opts: any) => { signIns.push(opts); return { status: 'needs_user', url: '', title: '', why: 'still_asking', note: 'Stopped.', ...(await o.signIn?.(opts)) } }
    const server = buildServer({ api, creds: { apiUrl: '', agentId: 'ways', name: 'Claude', token: 't', publicKey: keys.publicKey, privateJwk: keys.privateJwk }, sessionHome: home, signIn: signIn as any })
    const [a, b] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'test', version: '1' })
    await Promise.all([server.connect(a), client.connect(b)])
    const call = (progress?: (message: string) => void) => client.callTool({ name: 'browser_login', arguments: { account: 'App' } }, undefined,
      progress ? { onprogress: p => progress(p.message ?? '') } : undefined) as Promise<{ isError?: boolean; content: { text: string }[]; structuredContent?: any }>
    return { call, opens, requests, uses, signIns }
  }
  const passwordless = { app: { fields: [{ id: 'username', label: 'Username', value: 'me@app.example' }] }, label: { hasPassword: false } }

  it('a login with no password and no Google account: asked before anything opens, once', async () => {
    const t = await setup(passwordless)
    const first = await t.call()
    expect(first.content[0].text).toContain('your Google login')
    await t.call()
    expect(t.requests).toHaveLength(1)
    expect(t.requests[0]).toMatchObject({ query: 'Google', tool: 'browser_login' })
    expect(t.opens).toHaveLength(0)
  })

  it('approved in time: the same call goes on, one use', async () => {
    const t = await setup({ ...passwordless, afterAllow: 1 })
    await t.call()
    expect(t.opens).toHaveLength(1)
    expect(t.opens[0].item_ids).toHaveLength(2)
    expect(t.signIns[0].sso).toMatchObject([{ provider: 'google' }])
  })

  it('several Google accounts: none is picked, nothing opened or asked', async () => {
    const t = await setup({ ...passwordless, googles: 2 })
    const r = await t.call()
    expect(r.content[0].text).toContain('leave this agent only one')
    expect(t.opens).toHaveLength(0)
    expect(t.requests).toHaveLength(0)
  })

  it('a login with a password asks for nothing up front', async () => {
    const t = await setup()
    await t.call()
    expect(t.requests).toHaveLength(0)
    expect(t.opens).toHaveLength(1)
  })

  it('stopped for lack of an account, nothing changed: the same answer, no second open', async () => {
    const t = await setup({ signIn: async () => ({ why: 'sso_step', note: 'No Google login.', methods: { offered: ['google'], tried: [], halted: false, missing: true } }) })
    const first = await t.call()
    expect(first.structuredContent.options).toEqual([{ method: 'google', state: 'needs_account' }])
    expect(first.content[0].text).toContain('Tell the user: 1. ')
    const again = await t.call()
    expect(again.content[0].text).toContain('no use counted')
    expect(again.structuredContent.options).toEqual(first.structuredContent.options)
    expect(t.opens).toHaveLength(1)
  })

  it('any other stop is opened again', async () => {
    const t = await setup({ signIn: async () => ({ why: 'code_sent', intervention: 'email' as const, methods: { offered: [], tried: [], halted: false } }) })
    await t.call(); await t.call()
    expect(t.opens).toHaveLength(2)
  })

  it('the code a copy lacks is asked mid sign-in and opened again with the same use id', async () => {
    let got: unknown
    const t = await setup({ googles: 1, afterAllow: 1, signIn: async o => { got = await o.needTotp('google'); return {} } })
    await t.call()
    expect(got).toMatchObject({ secret: SECRET })
    expect(t.requests[0].reason).toContain('Google 1')
    expect(t.opens).toHaveLength(2)
    expect(t.opens[1]).toEqual(t.opens[0])
  })

  it('nothing to sign in with: how to add it, and the same try isn\'t opened twice', async () => {
    const t = await setup({ sso: false, signIn: async () => { throw new SignInRefused('no_credentials', 'This login gives the agent nothing to sign in with. Tell the user: 1. save the password.') } })
    const first = await t.call()
    expect(first.content[0].text).toContain('Tell the user')
    expect((await t.call()).content[0].text).toContain('no use counted')
    expect(t.opens).toHaveLength(1)
  })

  it('while a request waits, progress and the pending answer say what, in the same words', async () => {
    const answerMs = jobTimes.answerMs
    jobTimes.answerMs = 700
    wait.ms = 5_000
    try {
      const t = await setup(passwordless)
      const messages: string[] = []
      const r = await t.call(m => messages.push(m))
      expect(r.structuredContent.status).toBe('pending')
      const said = approvalWait('your Google login for "App"')
      expect(r.content[0].text).toContain(said)
      expect(r.structuredContent.user_action_needed).toBe(true)
      expect(messages).toContain(said)
    } finally { jobTimes.answerMs = answerMs; wait.ms = 100 }
  })

  it('a machine with a screen is offered the window; one without is not', async () => {
    const result = async () => ({ why: 'code_sent' as const, intervention: 'email' as const, methods: { offered: [], tried: ['password' as const], halted: false } })
    const shows = vi.spyOn(screen, 'available').mockReturnValue(true)
    expect((await (await setup({ signIn: result })).call()).content[0].text).toContain('show_browser: true')
    shows.mockReturnValue(false)
    expect((await (await setup({ signIn: result })).call()).content[0].text).not.toContain('show_browser')
  })
})
