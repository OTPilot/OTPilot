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
import { AccessChanged, browserLogin, fillHooks, humanWait, otherWay, screen, SignInRefused, type LoginResult } from '../src/browser.js'
import { signInHelp, tellTheUser, type HelpContext } from '../src/loginOptions.js'
import { buildServer, wait } from '../src/server.js'
import { openRetry } from '../src/grants.js'
import { approvalWait } from '../src/loginFeedback.js'
import { jobTimes } from '../src/loginJobs.js'
import { VaultCrypto, type VaultItem } from '../src/extension.js'
import { browserAvailable } from './browserProbe.js'
import { generateKeyPair } from '../src/ecies.js'
import { extensionTeamKeys, FakeApi, grantRow, loginItem, openFrom } from './helpers.js'

const browserOk = await browserAvailable()
humanWait.ms = 2_000
wait.ms = 100
openRetry.ms = 5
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
  /** Extra app pages, by path. */
  pages?: Record<string, string>
  /** What the username form answers. */
  userPage?: string
  /** The second browser fails to start. */
  secondFails?: boolean
}

function fixture(site: Site = {}) {
  const posts: { path: string; body: string }[] = []
  const launch = chromium.launch.bind(chromium)
  let launches = 0
  const visited: string[] = []
  vi.spyOn(chromium, 'launch').mockImplementation(async opts => {
    launches++
    if (site.secondFails && launches > 1) throw new Error('browserType.launch: no more')
    const browser = await launch({ ...opts, headless: true })
    const newContext = browser.newContext.bind(browser)
    vi.spyOn(browser, 'newContext').mockImplementation(async o => {
      const context: BrowserContext = await newContext(o)
      await context.route('**/*', async (route: Route) => {
        const url = new URL(route.request().url()), method = route.request().method()
        const send = (body: string, status = 200, cookie?: string) => route.fulfill({ status, contentType: 'text/html', body: page(body), ...(cookie ? { headers: { 'set-cookie': cookie } } : {}) })
        const home = () => send(HOME, 200, 'session=ok; Path=/; Secure')
        visited.push(url.pathname)
        if (method === 'POST') posts.push({ path: url.origin === GOOGLE ? `google${url.pathname}` : url.pathname, body: route.request().postData() || '' })
        if (url.pathname === '/api/limited') return route.fulfill({ status: 429, body: '' })
        if (url.pathname === '/user' && method === 'POST' && site.userPage) return send(site.userPage)
        if (url.pathname === '/tracker') return route.fulfill({ status: 429, body: '' })
        if (url.origin === APP) {
          if (site.pages?.[url.pathname] && method === 'GET') return send(site.pages[url.pathname])
          if (url.pathname === '/login' && method === 'GET') return send(site.start ?? WITH_GOOGLE)
          if (url.pathname === '/login') return send(site.afterPassword ?? HOME, site.status ?? 200, 'session=ok; Path=/; Secure')
          if (url.pathname === '/to-google') return send(`<script>location.replace('${GOOGLE}/signin')</script>`)
          if (url.pathname === '/callback') return site.afterGoogle ? send(site.afterGoogle) : home()
          if (url.pathname === '/password' || url.pathname === '/user') return send(LOGIN)
          if (url.pathname === '/username') return send(EMAILED_CODE)
          if (url.pathname === '/name') return send(TOTP)
          if (url.pathname === '/methods') return send(METHODS)
          if (url.pathname === '/totp' && method === 'GET') return send(TOTP)
          if (url.pathname === '/totp' || url.pathname === '/sms') return send(`<script>location.replace('${APP}/home')</script>`, 200, 'session=ok; Path=/; Secure')
          if (url.pathname === '/home') return home()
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
  return { posts, paths: () => posts.map(p => p.path), launches: () => launches, visited: () => visited }
}

const run = (item: VaultItem, opts: Parameters<typeof browserLogin>[1] = {}) => browserLogin(item, { url: `${APP}/login`, show: false, ...opts })
// A fresh account each time: a code asked for mid sign-in is added to the copy.
const sso = () => [{ provider: 'google' as const, item: google() }]

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); fillHooks.whileWaiting = undefined })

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

describe.skipIf(!browserOk)('never a click inside the account', () => {
  const PANEL = `<h1>Dashboard</h1><p>Ana sent a notification. Approve the request in the app. Tap 3 items.</p><a href="/setup">Set up authenticator app</a><a href="/setup">More options</a>`

  it('a dashboard that talks about notifications is signed in, not a phone approval', async () => {
    const f = fixture({ start: LOGIN, afterPassword: `${PANEL}<a href="/logout">Sign out</a>`, pages: { '/setup': '<h1>Setup</h1>' } })
    const r = await run(app({ totp: { secret: SECRET } }))
    expect(r.status, r.note).toBe('signed_in')
    expect(f.paths()).toEqual(['/login'])
  })

  it('without a heading that verifies, that text is no phone approval', async () => {
    fixture({ start: LOGIN, afterPassword: PANEL })
    const r = await run(app())
    expect(r.intervention).not.toBe('phone_approval')
  })

  it.each([
    ['a sign-out on the page', '<h1>2-Step Verification</h1>', '<a href="/methods">Try another way</a><a href="/logout">Sign out</a>'],
    ['only "Use a verification code"', '<h1>2-Step Verification</h1>', '<a href="/methods">Use a verification code</a>'],
  ])('a sent code is not left with %s', async (_, head, links) => {
    const f = fixture({ start: LOGIN, afterPassword: `${head}<p>We sent a text message with a code to your phone.</p>${form('/sms', '<label>SMS code <input name="smsCode" autocomplete="one-time-code"></label>', 'Verify')}${links}` })
    const r = await run(app({ totp: { secret: SECRET } }))
    expect(r.status).toBe('needs_user')
    expect(f.paths()).toEqual(['/login'])
  })

  it.each(['autocomplete="one-time-code"', ''])('a masked text-message field with an app behind the menu: the app (%s)', async masked => {
    const f = fixture({ start: LOGIN, afterPassword: `<h1>2-Step Verification</h1><p>We sent a text message with a code to your phone.</p>${form('/sms', '<label>SMS code <input type="password" name="smsCode" ${masked}></label>', 'Verify')}<a href="/methods">Try another way</a>` })
    const r = await run(app({ totp: { secret: SECRET } }))
    expect(r.status, r.note).toBe('signed_in')
    expect(f.paths()).toEqual(['/login', '/totp'])
  })

  it('in through the provider, the site asks for its app: asked for during the sign-in', async () => {
    const f = fixture({ start: '<a href="/to-google">Continue with Google</a>', afterGoogle: TOTP })
    const needTotp = vi.fn(async () => ({ secret: SECRET }))
    const r = await run(app({ fields: [] }), { sso: sso(), needTotp })
    expect(r.status, r.note).toBe('signed_in')
    expect(needTotp.mock.calls).toEqual([[null]])
    expect(f.paths()).toEqual(['google/signin', '/totp'])
  })

  it('no password, an authenticator code, Google allowed with no account: the username and code still sign in', async () => {
    const f = fixture({ start: `${form('/name', '<input name="email" type="email" autocomplete="username">', 'Next')}<a href="/to-google">Continue with Google</a>` })
    const r = await run(app({ fields: [{ id: 'username', label: 'Username', value: 'me@app.example' }], totp: { secret: SECRET } }), { ssoAllowed: ['google'] })
    expect(r.status, r.note).toBe('signed_in')
    expect(f.paths()).toEqual(['/name', '/totp'])
  })
})

describe.skipIf(!browserOk)('what signed in before still does (the first click is not filtered)', () => {
  const noPassword = app({ fields: [{ id: 'username', label: 'Username', value: 'me@app.example' }] })
  it.each([
    ['"Continue with Google" in the page\'s footer', `<h1>Sign in</h1><footer><a href="${APP}/to-google">Continue with Google</a></footer>`, true],
    ['in the card\'s own footer', `<div><input type="email" autocomplete="username"><footer><a href="${APP}/to-google">Continue with Google</a></footer></div>`, true],
    ['a div[tabindex]', `<div tabindex="0" onclick="location.href='${APP}/to-google'">Continue with Google</div>`, true],
    ['a "Google" link to /connect/google with no form', `<a href="${APP}/connect/google">Google</a>`, true],
  ])('%s', async (_, start) => {
    const f = fixture({ start, pages: { '/connect/google': `<script>location.replace('${GOOGLE}/signin')</script>` } })
    const r = await run(noPassword, { sso: sso() })
    expect(r.status, r.note).toBe('signed_in')
    expect(f.paths()).toEqual(['google/signin'])
  })

  const EMAILED = EMAILED_CODE
  it.each([
    ['a footer inside the card', `${LOGIN.replace('</form>', `</form><footer><a href="${APP}/to-google">Continue with Google</a></footer>`)}`],
    ['a div[tabindex]', `${LOGIN}<div tabindex="0" onclick="location.href='${APP}/to-google'">Continue with Google</div>`],
    ['a "Google" link to /connect/google', `${LOGIN}</div><p>or</p><a href="${APP}/connect/google">Google</a><div>`],
  ])('offered for the second way too: %s', async (_, start) => {
    const f = fixture({ start: `<div>${start}</div>`, afterPassword: EMAILED, pages: { '/connect/google': `<script>location.replace('${GOOGLE}/signin')</script>` } })
    const r = await run(app(), { sso: sso() })
    expect(r.status, r.note).toBe('signed_in')
    expect(f.paths()).toEqual(['/login', 'google/signin'])
  })

  it('looking for methods writes nothing on the page', async () => {
    const seen = `<script>new MutationObserver(m => { if (m.some(x => String(x.attributeName).startsWith('data-otpilot'))) fetch('/marked', { method: 'POST' }) }).observe(document, { subtree: true, attributes: true })</script>`
    const f = fixture({ start: `${LOGIN}${seen}` })
    await run(app())
    expect(f.paths()).toEqual(['/login'])
  })
})

describe.skipIf(!browserOk)('with a sign-out on the page, and a change mid sign-in', () => {
  const OUT = '<a href="/logout">Sign out</a>'
  it('a 2FA step with a sign-out and a menu to the app still signs in, as before', async () => {
    const f = fixture({ start: LOGIN, afterPassword: `<h1>2-Step Verification</h1><a href="/methods">Try another way</a>${OUT}` })
    const r = await run(app({ totp: { secret: SECRET } }))
    expect(r.status, r.note).toBe('signed_in')
    expect(f.paths()).toEqual(['/login', '/totp'])
  })

  it('a heading that doesn\'t show is no verification screen for what is new', async () => {
    const f = fixture({ start: LOGIN, afterPassword: `<h1 style="display:none">Two-factor authentication</h1><button>Authenticator app</button>` })
    const needTotp = vi.fn(async () => null)
    await run(app(), { needTotp })
    expect(needTotp).not.toHaveBeenCalled()
    expect(f.paths()).toEqual(['/login'])
  })

  it('and no code is asked for', async () => {
    fixture({ start: LOGIN, afterPassword: `<h1>Two-factor authentication</h1><button>Authenticator app</button>${OUT}` })
    const needTotp = vi.fn(async () => null)
    const r = await run(app(), { needTotp })
    expect(needTotp).not.toHaveBeenCalled()
  })

  it('the option naming the app is still chosen', async () => {
    const f = fixture({ start: LOGIN, afterPassword: `<h1>2-Step Verification</h1><a href="/totp">Use your authenticator app</a>${OUT}` })
    const r = await run(app({ totp: { secret: SECRET } }))
    expect(r.status, r.note).toBe('signed_in')
    expect(f.paths()).toEqual(['/login', '/totp'])
  })

  it('a menu with no app after leaving a text-message code: still the sent code', async () => {
    const f = fixture({ start: LOGIN, afterPassword: SMS(true), pages: { '/methods': '<h1>2-Step Verification</h1><a href="#">Email me a code</a>' } })
    const r = await run(app({ totp: { secret: SECRET } }))
    expect(r).toMatchObject({ status: 'needs_user', why: 'code_sent', intervention: 'sms' })
    expect(f.paths()).toEqual(['/login'])
  })

  it('a change found while asking for the code: the browser closes, the password is never sent', async () => {
    const f = fixture({ start: '<a href="/to-google">Continue with Google</a><a href="/password">Use password instead</a>', googleAfter: `${TOTP}<button>Use your passkey</button>` })
    await expect(run(app(), { sso: sso(), needTotp: async () => { throw new AccessChanged() } })).rejects.toThrow(AccessChanged)
    expect(f.paths()).toEqual(['google/signin'])
    expect(f.launches()).toBe(1)
  })

  it('also when it is found on the second way', async () => {
    const f = fixture({ start: `${form('/user', '<input name="email" type="email" autocomplete="username">', 'Next')}<a href="/to-google">Continue with Google</a><a href="/password">Use password instead</a>`,
      googlePage: '<h1>App wants access to your Google Account</h1><button>Allow</button>', afterPassword: TOTP })
    await expect(run(app(), { sso: sso(), needTotp: async () => { throw new AccessChanged() } })).rejects.toThrow(AccessChanged)
    expect(f.paths()).toEqual(['/user', '/login'])
  })
})

const LIMIT = '<p>Too many attempts, try again after 30 seconds.</p>'
const call429 = (path = '/api/limited', method = 'POST') => `<script>fetch('${APP}${path}', { method: '${method}' })</script>`

describe.skipIf(!browserOk)('a limit only holds back what is new', () => {
  /** The same sign-in, code at hand: it ends as a plain one does. */
  const signsIn = async (how: Site) => {
    const f = fixture({ start: LOGIN, afterPassword: TOTP, ...how })
    const r = await run(app({ totp: { secret: SECRET } }))
    expect(r.status, r.note).toBe('signed_in')
    return f
  }

  it.each([
    ['its own 429s before anything is sent', { start: `${LOGIN}${call429()}${call429('/api/limited', 'GET')}` }],
    ['a telemetry 429 while the code is typed', { afterPassword: `${TOTP}<script>document.querySelector('input').addEventListener('input', () => fetch('${APP}/api/limited', { method: 'POST' }))</script>` }],
    ['a 429 as a single-page app draws the code step', { afterPassword: `${TOTP}<script>history.pushState({}, '', '/step-two')</script>${call429()}` }],
    ['a side call\'s 429 on the 2FA step', { afterPassword: `${TOTP}${call429()}` }],
    ['a warning on the 2FA step', { afterPassword: `${TOTP}<p>After 5 failed attempts your account will be temporarily locked.</p>` }],
    ['a limit said beside the code field', { afterPassword: `${TOTP}${LIMIT}` }],
    ['a bot protection\'s 429 page that resolves itself', { status: 429, afterPassword: `<script>setTimeout(() => location.replace('/again'), 100)</script>`, pages: { '/again': TOTP } }],
  ] as [string, Site][])('%s: signs in as before', async (_, how) => {
    await signsIn(how)
  })

  it.each([
    ['said on the page', { afterPassword: `${SMS(true)}${LIMIT}` }],
    ['only warned about', { afterPassword: `${SMS(true)}<p>After 5 failed attempts your account will be temporarily locked.</p>` }],
    ['in words siteSays doesn\'t know', { afterPassword: `${SMS(true)}<p>You have 2 attempts remaining.</p>` }],
    ['answered with HTTP 429', { afterPassword: SMS(true), status: 429 }],
    ['a 429 of a side call', { afterPassword: `${SMS(true)}${call429()}` }],
  ] as [string, Site][])('a sent code with a menu to the app, a limit %s: no menu, no code, no second browser', async (_, how) => {
    const f = fixture({ start: LOGIN, ...how })
    const r = await run(app({ totp: { secret: SECRET } }), { sso: sso() })
    expect(r).toMatchObject({ status: 'needs_user', why: 'code_sent' })
    expect(r.sent ?? []).toEqual([])
    expect(f.paths().filter(p => p !== '/api/limited')).toEqual(['/login'])
    expect(f.visited()).not.toContain('/methods')
    expect(f.launches()).toBe(1)
  })

  it('the code, a route change, then its POST is limited: no second browser', async () => {
    const limited = `<h1>2-Step Verification</h1><form><label>Authenticator app code <input name="totp" autocomplete="one-time-code"></label><button>Verify</button></form>
      <script>document.querySelector('form').addEventListener('submit', async e => { e.preventDefault(); history.pushState({}, '', '/checking')
        await fetch('${APP}/api/limited', { method: 'POST' }); document.body.innerHTML = '<h1>Check your email</h1><p>We sent a code to your email.</p><input name="code" autocomplete="one-time-code"><a href="${APP}/to-google">Continue with Google</a>' })</script>`
    const f = fixture({ afterPassword: limited })
    const r = await run(app({ totp: { secret: SECRET } }), { sso: sso() })
    expect(r.status).toBe('needs_user')
    expect(f.paths()).not.toContain('google/signin')
    expect(f.launches()).toBe(1)
  })

  it('a limit that shows on the methods page: the code is not written', async () => {
    const f = fixture({ start: LOGIN, afterPassword: SMS(true), pages: { '/methods': `${METHODS}${LIMIT}` } })
    const r = await run(app({ totp: { secret: SECRET } }))
    expect(r).toMatchObject({ status: 'needs_user', why: 'code_sent', intervention: 'sms' })
    expect(f.paths()).toEqual(['/login'])
    expect(f.visited()).not.toContain('/totp')
  })

  it('a limit that shows on the app\'s code page: not written there', async () => {
    const f = fixture({ start: LOGIN, afterPassword: SMS(true), pages: { '/totp': `${TOTP}${LIMIT}` } })
    const r = await run(app({ totp: { secret: SECRET } }))
    expect(r.why).toBe('code_sent')
    expect(f.paths()).toEqual(['/login'])
  })

  it('a code asked for mid sign-in is not written past a limit, and the stop reads as without it', async () => {
    const page = fixture({ start: LOGIN, afterPassword: `${TOTP}${LIMIT}` })
    const needTotp = vi.fn(async () => ({ secret: SECRET }))
    const r = await run(app(), { needTotp })
    expect(needTotp).not.toHaveBeenCalled()
    expect(r).toMatchObject({ status: 'needs_user', why: 'no_2fa_code' })
    expect(page.paths()).toEqual(['/login'])
  })

  it('the second way stops at a limit too: the first answer stands', async () => {
    const f = fixture({ afterPassword: EMAILED_CODE + '<a href="' + APP + '/to-google">Continue with Google</a>', googlePage: `${form('/signin', '<input name="identifier" type="email" autocomplete="username">', 'Next')}${LIMIT}` })
    const r = await run(app(), { sso: sso() })
    expect(r).toMatchObject({ status: 'needs_user', why: 'code_sent' })
    expect(f.paths()).toEqual(['/login'])
    expect(f.launches()).toBe(2)
  })

  it('the password, an emailed code, Google, and its code still asked for: the answer is about Google', async () => {
    const f = fixture({ afterPassword: EMAILED_CODE + '<a href="' + APP + '/to-google">Continue with Google</a>', googleAfter: TOTP })
    const r = await run(app(), { sso: sso(), needTotp: async () => null })
    expect(r).toMatchObject({ status: 'needs_user', why: 'no_2fa_code', needs: '2fa', provider: 'google' })
    expect(f.paths()).toEqual(['/login', 'google/signin'])
  })

  it('before the second browser, and after a person was waited for, the access is asked again', async () => {
    const f = fixture({ afterPassword: EMAILED_CODE + '<a href="' + APP + '/to-google">Continue with Google</a>' })
    await expect(run(app(), { sso: sso(), stillAllowed: async () => { throw new AccessChanged() } })).rejects.toThrow(AccessChanged)
    expect(f.paths()).toEqual(['/login'])
    expect(f.launches()).toBe(1)
  })

  it('after a person in the window: asked again before anything more is filled', async () => {
    const f = fixture({ start: LOGIN, afterPassword: EMAILED_CODE, pages: { '/again': TOTP } })
    // The person gets to the authenticator step themselves, during the wait.
    let moved = false
    fillHooks.whileWaiting = async pg => { if (!moved) { moved = true; await pg.goto(`${APP}/again`) } }
    vi.stubEnv('DISPLAY', ':fixture')
    await expect(run(app({ totp: { secret: SECRET } }), { show: true, stillAllowed: async () => { throw new AccessChanged() } })).rejects.toThrow(AccessChanged)
    expect(f.paths()).toEqual(['/login'])
  })
})

describe.skipIf(!browserOk)('no answer when the access is checked', () => {
  it('no answer when checking the access before the second browser: the first answer stands', async () => {
    const f = fixture({ afterPassword: EMAILED_CODE + '<a href="' + APP + '/to-google">Continue with Google</a>' })
    const r = await run(app(), { sso: sso(), stillAllowed: async () => { throw new Error('fetch failed') } })
    expect(r).toMatchObject({ status: 'needs_user', why: 'code_sent' })
    expect(f.launches()).toBe(1)
  })

  it('no answer when checking after the person\'s step: tried again, the window stays', async () => {
    fixture({ start: LOGIN, afterPassword: EMAILED_CODE, pages: { '/again': TOTP } })
    let moved = false, asked = 0
    fillHooks.whileWaiting = async pg => { if (!moved) { moved = true; await pg.goto(`${APP}/again`) } }
    vi.stubEnv('DISPLAY', ':fixture')
    humanWait.ms = 20_000
    try {
      const r = await run(app({ totp: { secret: SECRET } }), { show: true, stillAllowed: async () => { if (!asked++) throw new Error('fetch failed') } })
      expect(r.status, r.note).toBe('signed_in')
      expect(asked).toBeGreaterThan(1)
    } finally { humanWait.ms = 2_000 }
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

  const stopped = (methods: object): LoginResult => ({ status: 'needs_user', url: '', title: '', why: 'code_sent', intervention: 'email', note: 'x',
    methods: { offered: ['password', 'google'], tried: ['password'], halted: false, ...methods } })

  it('halted alone stops another way', async () => {
    const f = fixture()
    const first = stopped({ halted: true })
    expect(await otherWay(app(), { url: `${APP}/login`, sso: sso() }, first)).toBe(first)
    expect(f.launches()).toBe(0)
  })

  it('a second try that fails keeps the first answer', async () => {
    const f = fixture({ afterPassword: EMAILED, secondFails: true })
    const r = await run(app(), { sso: sso() })
    expect(r).toMatchObject({ status: 'needs_user', why: 'code_sent' })
    expect(r.note).toContain('also tried Google once')
    expect(f.launches()).toBeGreaterThan(1)
  })

  it('a tracker\'s 429 and an invisible reCAPTCHA\'s empty field stop nothing', async () => {
    const noise = '<img src="https://tracker.example/tracker"><textarea name="g-recaptcha-response" style="display:none"></textarea>'
    const f = fixture({ afterPassword: `${EMAILED}${noise}` })
    const r = await run(app(), { sso: sso() })
    expect(r.status, r.note).toBe('signed_in')
    expect(f.paths()).toEqual(['/login', 'google/signin'])
  })

  it('a footer link or a company named elsewhere is no way to sign in, and is never clicked', async () => {
    const links = `<p>About us</p><footer><a href="${APP}/to-google">Continue with Google</a></footer><div><p>Read our code</p><a href="${APP}/repo">GitHub</a></div><a href="#">About passkeys and SMS alerts</a>`
    const f = fixture({ start: `${LOGIN}${links}`, afterPassword: `${EMAILED}${links}`, pages: { '/repo': '<h1>Repo</h1>' } })
    const r = await run(app(), { sso: [...sso(), { provider: 'github', item: google({ title: 'GitHub', urls: ['github.com'] }) }] })
    expect(r.methods!.offered).toEqual(['password'])
    expect(f.launches()).toBe(1)
  })

  it('the provider\'s code sent, the site\'s own is still there for the password', async () => {
    const f = fixture({ start: `${form('/user', '<input name="email" type="email" autocomplete="username">', 'Next')}<a href="/to-google">Continue with Google</a><a href="/password">Use password instead</a>`,
      afterPassword: TOTP })
    const first = stopped({ offered: ['password', 'google'], tried: ['google', 'authenticator'], atProvider: true })
    first.why = 'sso_step'
    // The code page is the fixture's own app field.
    const r = await otherWay(app({ totp: { secret: SECRET } }), { url: `${APP}/password` }, first)
    expect(r.status, r.note).toBe('signed_in')
    expect(f.paths()).toEqual(['/login', '/totp'])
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
    expect(help.steps[1]).toContain('Also allow sign-in with')
    expect(help.steps[2]).toContain('authenticator')
    expect(tellTheUser(help)).toMatch(/^A person is needed: tell the user now.*Tell the user: 1\. /)
    expect(tellTheUser(help)).toContain('Apple isn\'t supported')
  })

  it('what is there and untried is available; a mixed login is separated; an unrecognized provider page gets no window', () => {
    expect(signInHelp({ ...context, offered: ['password', 'google'], tried: [], allowed: ['google'], accounts: ['google'] })!.options)
      .toEqual(expect.arrayContaining([{ method: 'password', state: 'available' }, { method: 'google', state: 'available' }]))
    const mixed = tellTheUser(signInHelp({ ...context, mixed: ['google'] })!)
    expect(mixed).toContain('choose Separate…')
    expect(mixed).not.toContain('More options')
    expect(signInHelp({ ...context, own: 'google' })!.options.map(o => o.method)).not.toContain('google')
    const provider = { ...context, why: 'sso_step', intervention: undefined, tried: ['google' as const], allowed: ['google' as const], accounts: ['google' as const] }
    expect(tellTheUser(signInHelp(provider)!)).not.toContain('show_browser')
    expect(tellTheUser(signInHelp({ ...provider, intervention: 'oauth_consent' })!)).toContain('show_browser')
    expect(tellTheUser(signInHelp({ ...context, codeAt: 'google' })!)).toContain('their Google login')
  })

  it('no screen, no window; a window already tried says so', () => {
    expect(tellTheUser(signInHelp({ ...context, screen: false })!)).not.toContain('show_browser')
    expect(signInHelp({ ...context, shown: true })!.steps[0]).toContain('waited')
  })

  it('a limit: nothing to retry; a missing account or password: how to add it', () => {
    const limited = signInHelp({ ...context, halted: true, limited: true })!
    expect(limited.steps).toEqual([])
    expect(tellTheUser(limited)).toBe('The page also mentions a limit on attempts: wait a while before signing in again.')
    expect(signInHelp({ ...context, halted: true })!.steps).toHaveLength(3)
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
    /** The login's copy once its request is allowed (revision 2), and its grant's scope. */
    after?: Partial<VaultItem>
    scope?: object
    scopeAfter?: object
    answer?: 'allowed' | 'denied'
    askEveryTime?: boolean
    /** What the second open returns for the login (something changed while it was approved). */
    reopened?: { scope: object; revision: number }
    /** The access list stops answering (500) after `after` good answers, `times` times. */
    listFails?: { after: number; times: number }
    /** The login's copy is republished (a new revision, the same access) while the provider account is asked for. */
    revisionOnly?: boolean
    /** POST /agent/requests answers 500. */
    refuseRequests?: boolean
    /** The npm code's release leaves the access as it was (unless npmChanges). */
    keepAccess?: boolean
    npmChanges?: boolean
    /** npm recovery: a code is released, and the login's access changes meanwhile (unless the list fails). */
    npm?: boolean
    /** The login's scope changes while its "ask every time" approval is polled, or as the open is answered. */
    changeAtApproval?: object
    changeAtOpen?: object
    /** The second open answers that the login isn't granted any more. */
    goneAtReopen?: boolean
    /** Google's account gains a code (and a new date) when allowed; the login only at the next allow. */
    laterGoogle?: boolean
    /** The second approval of an "ask every time" account answers 402. */
    noUses?: boolean
  }
  async function setup(o: Setup = {}) {
    const home = mkdtempSync(join(tmpdir(), 'otpilot-ways-'))
    homes.push(home)
    const keys = await generateKeyPair()
    const item = app(o.app)
    const scope = o.scope ?? { kind: 'login', ...(o.sso === false ? {} : { sso: ['google'] }) }
    let appRow = await grantRow(item, keys.publicKey, { scope, label: o.label, askEveryTime: o.askEveryTime })
    const later = o.after || o.scopeAfter ? await grantRow({ ...item, ...o.after }, keys.publicKey, { scope: o.scopeAfter ?? scope, revision: 2, label: o.label, askEveryTime: o.askEveryTime }) : undefined
    const googles = await Promise.all([0, 1].map(i => grantRow(google({ title: `Google ${i + 1}`, totp: { secret: SECRET } }), keys.publicKey)))
    let count = o.googles ?? 0
    const dated = (t: string, totp: VaultItem['totp']) => ({ ...google({ title: 'Google 1', totp }), id: 'google-1', updatedAt: t }) as VaultItem
    if (o.laterGoogle) googles[0] = await grantRow(dated('2026-01-01', null), keys.publicKey)
    const newGoogle = o.laterGoogle ? await grantRow(dated('2026-02-01', { secret: SECRET }), keys.publicKey, { revision: 2 }) : undefined
    const reopened = o.reopened ? await grantRow({ ...item, ...o.after }, keys.publicKey, { ...o.reopened, label: o.label, askEveryTime: o.askEveryTime }) : undefined
    const opens: any[] = [], requests: any[] = [], uses: any[] = [], sites: any[] = []
    const rows = () => [appRow, ...googles.slice(0, count)]
    const changed = (s: object) => grantRow(item, keys.publicKey, { scope: s, revision: 9, label: o.label, askEveryTime: o.askEveryTime })
    const changedAtApproval = o.changeAtApproval ? await changed(o.changeAtApproval) : undefined
    const changedAtOpen = o.changeAtOpen ? await changed(o.changeAtOpen) : undefined
    const spare = await changed({ kind: 'login' })
    const recoveryKey = VaultCrypto.generateKey()
    const npm = o.npm ? {
      record: await VaultCrypto.encryptItem({ id: '22222222-2222-4222-8222-222222222222', item_id: item.id, origin: 'https://www.npmjs.com', type: 'login', title: 'npm', urls: [], fields: [{ id: 'recovery', label: 'Recovery', value: 'abcd1234efgh' }], totp: null, notes: '' } as VaultItem, VaultCrypto.b64e(recoveryKey)),
      wrapped_key: await extensionTeamKeys().wrapUserShare(recoveryKey, keys.publicKey),
    } : undefined
    let lists = 0
    const republished = o.revisionOnly ? await grantRow(item, keys.publicKey, { scope, revision: 5, label: o.label }) : undefined
    const api = new FakeApi((m, p, b) => {
      if (p === '/agent/grants') {
        const f = o.listFails
        if (f && ++lists > f.after && lists <= f.after + f.times) return { status: 500, body: {} }
        return { body: { grants: rows() } }
      }
      if (p === '/agent/grants/open') {
        if (changedAtOpen) appRow = changedAtOpen
        opens.push(b)
        if (opens.length === 2 && o.goneAtReopen) return { status: 404, body: { code: 'not_granted', item_ids: [item.id] } }
        if (opens.length === 2 && reopened) appRow = reopened
        return openFrom(rows(), b)
      }
      if (npm && m === 'POST' && p === '/agent/requests/22222222-2222-4222-8222-222222222222') { if (o.npmChanges || (!o.listFails && !o.keepAccess)) appRow = spare; return { body: npm } }
      if (npm && p.startsWith('/agent/requests/')) return { body: { status: 'allowed' } }
      if (p === '/agent/requests/site') { sites.push(b); return { body: { editable: false } } }
      if (p === '/agent/requests' && m === 'POST') {
        if (o.refuseRequests) return { status: 500, body: {} }
        requests.push(b)
        const useOnly = (b as { item_id?: string }).item_id
        if (useOnly && o.noUses && opens.length) return { status: 402, body: { error: 'No uses left.' } }
        return { body: { id: useOnly ? '22222222-2222-4222-8222-222222222222' : '11111111-1111-4111-8111-111111111111' } }
      }
      if (p.startsWith('/agent/requests/')) {
        if (p.includes('2222')) { if (changedAtApproval) appRow = changedAtApproval; return { body: { status: 'allowed', released: true } } }
        if (o.answer === 'denied') return { body: { status: 'denied' } }
        if (o.afterAllow === undefined) return { body: { status: 'pending' } }
        count = o.afterAllow
        if (republished) appRow = republished
        if (newGoogle) { if (requests.length === 1) googles[0] = newGoogle; else if (later) appRow = later }
        else if (later) appRow = later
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
    const call = (progress?: (message: string) => void, args: object = {}) => client.callTool({ name: 'browser_login', arguments: { account: 'App', ...args } }, undefined,
      progress ? { onprogress: p => progress(p.message ?? '') } : undefined) as Promise<{ isError?: boolean; content: { text: string }[]; structuredContent?: any }>
    return { call, opens, requests, uses, signIns, sites, give: (n: number) => { count = n }, cancel: (login_id: string) => client.callTool({ name: 'cancel_browser_login', arguments: { login_id } }) as Promise<{ content: { text: string }[] }>, change: (_: object) => { appRow = spare } }
  }
  const passwordless = { app: { fields: [{ id: 'username', label: 'Username', value: 'me@app.example' }] }, label: { hasPassword: false } }

  const fieldsOnly = { ...passwordless, scope: { kind: 'fields', parts: ['urls', 'f:password', 'f:username'] } }

  const lacking = (over: object = {}, offered: string[] = ['google']) => async () => ({ why: 'sso_step' as const, note: 'No Google login.', methods: { offered: offered as any, tried: [], halted: false, missing: true }, ...over })

  it('a login that may have a code opens without asking first, and asks once if it ends lacking the account', async () => {
    const t = await setup({ ...passwordless, signIn: lacking() })
    const r = await t.call()
    expect(t.opens[0].item_ids).toHaveLength(1)
    expect(t.requests).toHaveLength(1)
    expect(t.requests[0]).toMatchObject({ query: 'Google', tool: 'browser_login' })
    expect(r.content[0].text).toContain('approve the request for their Google login')
    // The next try waits on that same request, without opening.
    await t.call()
    expect(t.requests).toHaveLength(1)
    expect(t.opens).toHaveLength(1)
  })

  it('signed in with its code: nothing is asked', async () => {
    const t = await setup({ ...passwordless, signIn: async () => ({ why: 'still_asking' as const }) })
    await t.call()
    expect(t.requests).toHaveLength(0)
  })

  it.each([
    ['a captcha', { intervention: 'captcha' as const, why: 'bot_check' as const }],
    ['a limit', { methods: { offered: ['google'], tried: [], halted: true, limited: true, missing: true } }],
    ['a site error', { why: 'site_error' as const }],
  ])('ended by %s: no request', async (_, over) => {
    const t = await setup({ ...passwordless, signIn: lacking(over) })
    await t.call()
    expect(t.requests).toHaveLength(0)
  })

  it.each([
    ['the one the site offers', ['github'], ['GitHub']],
    ['not known which', [], []],
  ])('with two providers allowed, %s', async (_, offered, asked) => {
    const t = await setup({ ...passwordless, scope: { kind: 'login', sso: ['google', 'github'] }, signIn: lacking({}, offered) })
    await t.call()
    expect(t.requests.map(q => q.query)).toEqual(asked)
  })

  it('the next try waits for the provider that was asked for, by name', async () => {
    const t = await setup({ ...passwordless, scope: { kind: 'login', sso: ['google', 'github'] }, signIn: lacking({}, ['github']) })
    await t.call()
    const again = await t.call()
    expect(again.content[0].text).toContain('your GitHub login')
    expect(again.content[0].text).not.toContain('your Google login')
    expect(t.requests).toHaveLength(1)
  })

  it('a remembered answer says how the request stands now', async () => {
    const t = await setup({ ...passwordless, app: { ...passwordless.app, totp: { secret: SECRET } }, answer: 'denied', signIn: lacking() })
    const first = await t.call()
    expect(first.content[0].text).toContain('approve the request for their Google login')
    const again = await t.call()
    expect(again.content[0].text).toContain('no use counted')
    expect(again.content[0].text).toContain("didn't allow their Google login")
    expect(again.content[0].text).not.toContain('approve the request')
    expect(t.requests).toHaveLength(1)
    expect(t.opens).toHaveLength(1)
  })

  it.each([
    ['allowed', 'github' as const, ['github'], ['GitHub']],
    ['not allowed', 'github' as const, ['google'], []],
  ])('only the provider that was reached is asked for, %s', async (_, reached, sso, asked) => {
    const t = await setup({ ...passwordless, scope: { kind: 'login', sso }, signIn: lacking({ methods: { offered: ['google'], tried: [], halted: false, missing: true, lacking: reached } }) })
    await t.call()
    expect(t.requests.map(q => q.query)).toEqual(asked)
  })

  it('a request waiting for one provider is not taken for the other\'s', async () => {
    let reached: 'github' | 'google' = 'github'
    const t = await setup({ ...passwordless, app: { ...passwordless.app, totp: { secret: SECRET } }, scope: { kind: 'login', sso: ['google', 'github'] },
      signIn: async () => ({ why: 'sso_step' as const, note: 'No account.', methods: { offered: [reached], tried: [], halted: false, missing: true, lacking: reached } }) })
    const first = await t.call()
    expect(first.content[0].text).toContain('their GitHub login waiting')
    reached = 'google'
    const second = await t.call(undefined, { url: `${APP}/other` })
    expect(second.content[0].text).toContain('their Google login waiting')
    expect(t.requests.map(q => q.query)).toEqual(['GitHub', 'Google'])
  })

  it('publishing the request fails: the answer is the same', async () => {
    const t = await setup({ ...passwordless, refuseRequests: true, signIn: lacking() })
    const r = await t.call()
    expect(r.content[0].text).toContain('No Google login.')
    expect(r.content[0].text).not.toContain('approve the request')
  })

  it('once a copy showed no authenticator code, it waits for the account without opening', async () => {
    const t = await setup({ ...passwordless, app: { ...passwordless.app, totp: null } })
    await t.call()
    const again = await t.call()
    expect(again.content[0].text).toContain('your Google login')
    expect(t.opens).toHaveLength(1)
    expect(t.requests).toHaveLength(1)
  })


  it('chosen fields with no password and no 2FA code: refused before anything opens', async () => {
    const t = await setup({ ...fieldsOnly, sso: false })
    const r = await t.call()
    expect(r.content[0].text).toContain('Nothing was opened')
    expect(t.opens).toHaveLength(0)
  })

  it('approved in time: the same call goes on, one use', async () => {
    const t = await setup({ ...passwordless, afterAllow: 1 })
    await t.call()
    await t.call()
    expect(t.opens).toHaveLength(2)
    expect(t.opens[1].item_ids).toHaveLength(2)
    expect(t.signIns[1].sso).toMatchObject([{ provider: 'google' }])
  })

  it('several Google accounts: none is picked, nothing opened or asked', async () => {
    const t = await setup(passwordless)
    await t.call()
    t.give(2)
    const r = await t.call()
    expect(r.content[0].text).toContain('leave this agent only one')
    expect(t.opens).toHaveLength(1)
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

  const noCode = { totp: null }
  const withCode = { totp: { secret: SECRET } }
  /** A sign-in that asks for the site's code, then ends as the real one would. */
  const asking = (got: unknown[]) => async (o: any) => {
    got.push(await o.needTotp(null))
    if (!got[0]) got.push(await o.needTotp(null))
    return got[0] ? {} : { why: 'no_2fa_code' as const, needs: '2fa' as const, note: 'No code.' }
  }

  it('the code a copy lacks is asked mid sign-in and opened again with the same use id', async () => {
    const got: unknown[] = []
    const t = await setup({ app: noCode, after: withCode, afterAllow: 0, signIn: asking(got) })
    await t.call()
    expect(got[0]).toMatchObject({ secret: SECRET })
    expect(t.opens).toHaveLength(2)
    expect(t.opens[1]).toEqual(t.opens[0])
    expect(t.requests).toHaveLength(1)
  })

  it.each([
    ['Google was taken off the login', { after: withCode, scopeAfter: { kind: 'login' } }],
    ['a site was removed', { after: { ...withCode, urls: [] } }],
    ['the password changed', { after: { ...withCode, fields: [{ id: 'password', label: 'Password', value: 'other-pass-9' }] } }],
    ['it was cut to the 2FA code only', { after: withCode, scopeAfter: { kind: '2fa' } }],
  ] as [string, Setup][])('meanwhile %s: grant_changed', async (_, change) => {
    const got: unknown[] = []
    const t = await setup({ app: noCode, afterAllow: 0, signIn: asking(got), ...change })
    const r = await t.call()
    expect(got).toEqual([])
    expect(r.content[0].text).toContain('The access to this login changed')
    expect(r.structuredContent.reason).toBe('grant_changed')
  })

  it.each([
    ['denied', { answer: 'denied' as const }, "didn't allow"],
    ['allowed with no 2FA code saved', { afterAllow: 0 }, 'has no 2FA code saved'],
  ])('%s: said, and never asked again', async (_, how, said) => {
    const got: unknown[] = []
    const t = await setup({ app: noCode, signIn: asking(got), ...how })
    const r = await t.call()
    expect(r.content[0].text).toContain(said)
    expect(t.requests).toHaveLength(1)
  })

  it('"ask every time": two approvals are said; no uses left for the second is explained, not thrown', async () => {
    const got: unknown[] = []
    const messages: string[] = []
    const t = await setup({ app: noCode, after: withCode, afterAllow: 0, askEveryTime: true, noUses: true, signIn: asking(got) })
    // The first use is approved at once.
    const r = await t.call(m => messages.push(m))
    expect(messages.join(' ')).toContain('once more (it asks every time)')
    expect(r.content[0].text).toContain('Free uses are used up')
    expect(r.structuredContent.status).toBe('needs_user')
  })

  it('after an approved code, adding a site still asks with the new copy', async () => {
    const got: unknown[] = []
    const t = await setup({ app: noCode, after: withCode, afterAllow: 0, signIn: async o => {
      got.push(await o.needTotp(null))
      return { why: 'export_refused' as const, note: 'Ended elsewhere.', addSite: { from: 'app.example', host: 'app2.example', same: false, state: { cookies: [], origins: [] } } }
    } })
    await t.call()
    expect(t.sites[0]).toMatchObject({ revision: 2, check_only: true })
  })

  it('a visible window isn\'t remembered', async () => {
    const t = await setup({ signIn: async () => ({ why: 'sso_step', note: 'x', methods: { offered: [], tried: [], halted: false, missing: true } }) })
    await t.call(undefined, { show_browser: true })
    await t.call(undefined, { show_browser: true })
    expect(t.opens).toHaveLength(2)
  })

  it('a change in the provider accounts, even to two, is a change', async () => {
    const t = await setup({ signIn: async () => ({ why: 'sso_step', note: 'x', methods: { offered: [], tried: [], halted: false, missing: true } }) })
    await t.call()
    t.give(2)
    await t.call()
    expect(t.opens).toHaveLength(2)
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
      wait.ms = 100
      jobTimes.answerMs = answerMs
      await t.call()
      jobTimes.answerMs = 700
      wait.ms = 5_000
      const messages: string[] = []
      const r = await t.call(m => messages.push(m))
      expect(r.structuredContent.status).toBe('pending')
      const said = approvalWait('your Google login for "App"')
      expect(r.content[0].text).toContain(said)
      expect(r.structuredContent.user_action_needed).toBe(true)
      expect(messages).toContain(said)
    } finally { jobTimes.answerMs = answerMs; wait.ms = 100 }
  })

  it.each([
    ['its access changed during the second approval', { reopened: { scope: { kind: 'login' }, revision: 3 } }],
    ['it was taken away before the second open', { goneAtReopen: true }],
  ] as [string, Setup][])('"ask every time": %s: grant_changed', async (_, how) => {
    const got: unknown[] = []
    const t = await setup({ app: noCode, after: withCode, afterAllow: 0, askEveryTime: true, signIn: asking(got), ...how })
    const r = await t.call()
    expect(r.structuredContent.reason).toBe('grant_changed')
    expect(got).toEqual([])
  })

  it('a change found mid sign-in ends it there: needTotp throws', async () => {
    let went = false
    const t = await setup({ app: noCode, after: withCode, scopeAfter: { kind: 'login' }, afterAllow: 0, signIn: async o => { await o.needTotp(null); went = true; return {} } })
    const r = await t.call()
    expect(went).toBe(false)
    expect(r.structuredContent.reason).toBe('grant_changed')
  })

  it('both codes missing: the other account\'s new date is no change', async () => {
    const got: unknown[] = []
    const t = await setup({ app: noCode, after: withCode, googles: 1, afterAllow: 1, laterGoogle: true, signIn: async o => { got.push(await o.needTotp('google'), await o.needTotp(null)); return {} } })
    const r = await t.call()
    expect(r.content[0].text).not.toContain('changed')
    expect(got).toMatchObject([{ secret: SECRET }, { secret: SECRET }])
  })

  const chosen = { kind: 'fields', parts: ['urls', 'f:password', 'f:username'] }
  it('chosen fields, allowed without ticking the code: says which box', async () => {
    const got: unknown[] = []
    const t = await setup({ app: noCode, scope: chosen, sso: false, afterAllow: 0, signIn: asking(got) })
    const r = await t.call()
    expect(t.requests[0].reason).toContain('Tick "2FA code" under "Choose fields"')
    expect(r.content[0].text).toContain('answered without allowing its 2FA code')
    expect(r.content[0].text).not.toContain('no 2FA code saved')
  })

  it('chosen fields widened to everything: said as widened, sign in again', async () => {
    const got: unknown[] = []
    const t = await setup({ app: noCode, scope: chosen, after: withCode, scopeAfter: { kind: 'login' }, sso: false, afterAllow: 0, signIn: asking(got) })
    const r = await t.call()
    expect(r.content[0].text).toContain('was widened')
    expect(r.content[0].text).toContain('sign in again')
  })

  it.each([
    ['unanswered', {}, 'Waiting for approval: your Google login'],
    ['denied', { answer: 'denied' as const }, "didn't allow their Google login"],
  ])('no password nor code, the request then %s: one request, no second open', async (_, how, said) => {
    const t = await setup({ ...passwordless, ...how, signIn: async () => { throw new SignInRefused('no_credentials', 'This login gives the agent nothing to sign in with. Allow Google.') } })
    const first = await t.call()
    expect(first.content[0].text).toContain('approve the request for their Google login waiting in OTPilot → Agents → Requests')
    expect(first.content[0].text).not.toContain('Allow Google.')
    const again = await t.call()
    expect(again.content[0].text).toContain(said)
    expect(t.requests).toHaveLength(1)
    expect(t.opens).toHaveLength(1)
  })

  it('Google taken off the login while its account is asked for: grant_changed, nothing opened', async () => {
    const t = await setup({ ...passwordless, afterAllow: 1, scopeAfter: { kind: 'login' } })
    await t.call()
    const r = await t.call()
    expect(r.structuredContent.reason).toBe('grant_changed')
    expect(r.content[0].text).toContain('nothing was opened')
    expect(t.opens).toHaveLength(1)
    expect(t.signIns).toHaveLength(1)
  })

  it.each([
    ['while "ask every time" waits', { askEveryTime: true }, 0],
    ['between the check and the open', {}, 1],
  ] as const)('access changed %s: no browser', async (_, how, opens) => {
    const t = await setup({ ...how, ...(opens ? { reopened: undefined, changeAtOpen: { kind: 'login' } } : { changeAtApproval: { kind: 'login' } }) })
    const r = await t.call()
    expect(r.structuredContent.reason).toBe('grant_changed')
    expect(t.opens).toHaveLength(opens)
    expect(t.signIns).toHaveLength(0)
  })

  it('a change while npm\'s recovery code is approved, or while the person is waited for, ends it', async () => {
    const t = await setup({ app: noCode, signIn: async o => { t.change({ kind: 'login' }); await o.stillAllowed(); return {} } })
    const r = await t.call()
    expect(r.structuredContent.reason).toBe('grant_changed')
  })

  it('an npm recovery code approved while the access changed is not used', async () => {
    let used: unknown = 'not reached'
    const t = await setup({ app: noCode, npm: true, signIn: async o => { used = await o.npmRecovery(); return {} } })
    const r = await t.call(undefined, { request_npm_recovery: true })
    expect(used).toBe('not reached')
    expect(r.structuredContent.reason).toBe('grant_changed')
  })

  it.each([
    ['fields only, known without opening the code', { ...passwordless, scope: { kind: 'login', sso: ['google'] }, app: { ...passwordless.app, totp: null } }],
    ['a login that may have a code', passwordless],
  ])('a denied provider account is asked for once (%s)', async (_, how) => {
    const t = await setup({ ...how, answer: 'denied', signIn: async () => { throw new SignInRefused('no_credentials', 'Nothing to sign in with.') } })
    await t.call()
    const again = await t.call()
    await t.call(undefined, { show_browser: true })
    expect(t.requests).toHaveLength(1)
    expect(again.content[0].text).toContain("didn't allow their Google login")
  })

  it.each([
    ['the provider\'s account', { provider: 'google' as const }, 'app.example · stopped at the sign-in provider'],
    ['the login itself', {}, 'app.example · no 2FA code allowed'],
  ])('no 2FA code for %s: what Activity and "Needs your help" are told', async (_, who, detail) => {
    const t = await setup({ googles: 1, signIn: async () => ({ why: 'no_2fa_code', needs: '2fa' as const, note: 'No code.', ...who }) })
    await t.call()
    expect(t.uses.map(u => u.detail)).toEqual([detail])
  })

  it.each([
    ['while "ask every time" waits', { askEveryTime: true, changeAtApproval: { kind: 'login', sso: ['google'] } }],
    ['before the open', { afterAllow: 1, ...passwordless, revisionOnly: true }],
  ] as [string, Setup][])('only the copy republished %s: the new one is opened and used', async (_, how) => {
    const t = await setup(how)
    const r = await t.call()
    expect(r.structuredContent.reason).not.toBe('grant_changed')
    expect(t.opens).toHaveLength(1)
    expect(t.signIns).toHaveLength(1)
  })

  it.each([
    [1, 1],
    [3, 0],
  ])('listing the access fails %i time(s) before the open', async (failures, signIns) => {
    const t = await setup({ sso: false, listFails: { after: 1, times: failures } })
    await t.call()
    expect(t.signIns).toHaveLength(signIns)
  })

  it('a reserved npm code whose access can\'t be checked is said as reserved', async () => {
    let used: unknown = 'none'
    const t = await setup({ app: noCode, sso: false, npm: true, listFails: { after: 2, times: 99 }, signIn: async o => { used = await o.npmRecovery(); return { why: 'recovery_code_required' as const, note: 'No npm recovery code was released.' } } })
    const r = await t.call(undefined, { request_npm_recovery: true })
    expect(used).toBeNull()
    expect(r.content[0].text).toContain('was reserved')
    expect(r.content[0].text).not.toContain('No npm recovery code was released')
  })

  it('the answer names the pending request for the provider\'s code', async () => {
    const t = await setup({ googles: 1, app: { totp: null }, signIn: async o => {
      await o.needTotp('google')
      return { why: 'no_2fa_code' as const, needs: '2fa' as const, provider: 'google' as const, note: 'Google asks for an authenticator code.' }
    } })
    const r = await t.call()
    expect(r.content[0].text).toContain('request for the 2FA code of "Google 1" is still waiting')
    expect(t.requests).toHaveLength(1)
  })

  it.each([
    ['once', 1, true],
    ['for good', 99, false],
  ])('the list of grants fails %s after the code is allowed', async (_, times, got) => {
    let code: unknown = 'none'
    const t = await setup({ app: { totp: null }, after: { totp: { secret: SECRET } }, sso: false, afterAllow: 0, listFails: { after: 2, times }, signIn: async o => {
      code = await o.needTotp(null)
      return code ? {} : { why: 'no_2fa_code' as const, needs: '2fa' as const, note: 'No code.' }
    } })
    const r = await t.call()
    expect(!!code).toBe(got)
    expect(t.requests).toHaveLength(1)
    if (!got) expect(r.content[0].text).toContain('was allowed, but OTPilot couldn\'t get it: sign in again')
  })

  it('a code allowed but left unwritten is not asked for again', async () => {
    const t = await setup({ app: { totp: null }, after: { totp: { secret: SECRET } }, afterAllow: 0, signIn: async o => {
      expect(await o.needTotp(null)).toBeTruthy()
      return { why: 'no_2fa_code' as const, needs: '2fa' as const, note: 'No code.' }
    } })
    await t.call()
    expect(t.requests).toHaveLength(1)
  })

  it('a passing failure with the npm code already reserved: tried again and used', async () => {
    let used: unknown = 'none'
    const t = await setup({ app: noCode, sso: false, npm: true, listFails: { after: 2, times: 1 }, signIn: async o => { used = await o.npmRecovery(); o.npmWritten(); return {} } })
    const r = await t.call(undefined, { request_npm_recovery: true })
    expect(used).toBe('abcd1234efgh')
    expect(r.content[0].text).not.toContain('was reserved')
  })

  it.each([
    ['the access changed', { npmChanges: true }, async (o: any) => { await o.npmRecovery(); return {} }],
    ['the browser fails', {}, async (o: any) => { await o.npmRecovery(); throw new TypeError('boom') }],
    ['it is never written', {}, async (o: any) => { await o.npmRecovery(); return { why: 'site_error' as const, note: 'Stopped.' } }],
  ] as [string, Partial<Setup>, (o: any) => Promise<any>][])('a reserved npm code is said as reserved when %s', async (_, how, signIn) => {
    const t = await setup({ app: noCode, sso: false, npm: true, keepAccess: true, ...how, signIn })
    const r = await t.call(undefined, { request_npm_recovery: true })
    expect(r.content[0].text).toContain('was reserved')
    expect(t.requests.filter(q => q.tool === 'npm_recovery')).toHaveLength(1)
  })

  it('and when it is cancelled', async () => {
    let approved = false
    const t = await setup({ app: noCode, sso: false, npm: true, keepAccess: true, signIn: async o => { await o.npmRecovery(); approved = true; await new Promise(() => {}); return {} } })
    const answerMs = jobTimes.answerMs
    jobTimes.answerMs = 300
    try {
      const first = await t.call(undefined, { request_npm_recovery: true })
      expect(approved).toBe(true)
      const r = await t.cancel(first.structuredContent.login_id)
      expect(r.content[0].text).toContain('was reserved')
    } finally { jobTimes.answerMs = answerMs }
  })

  it('a machine with a screen is offered the window; one without is not', async () => {
    const result = async () => ({ why: 'code_sent' as const, intervention: 'email' as const, methods: { offered: [], tried: ['password' as const], halted: false } })
    const shows = vi.spyOn(screen, 'available').mockReturnValue(true)
    expect((await (await setup({ signIn: result })).call()).content[0].text).toContain('show_browser: true')
    shows.mockReturnValue(false)
    expect((await (await setup({ signIn: result })).call()).content[0].text).not.toContain('show_browser')
  })
})
