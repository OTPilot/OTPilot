// Sign-in providers ("Sign in with Google"): each page's role (the site, the
// provider) is fixed by its origin and checked right before every fill; a
// redirect to the allowed provider is followed like a click; look-alike hosts
// get nothing; redirect loops stop; a login that signs in with a provider
// never fills its own credentials there. All pages are answered locally
// (context.route): no network.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chromium, type BrowserContext, type Page, type Route } from 'playwright-core'
import { browserLogin, fillHooks, humanWait, keepProviderOwn, ownProviderOf, methodsWait, onProviderExportDomain, providerAt, providerDomainAt, SSO_PROVIDERS } from '../src/browser.js'
import { generateTOTP, Vault, type VaultItem } from '../src/extension.js'
import { browserAvailable } from './browserProbe.js'
import { loginItem } from './helpers.js'

const browserOk = await browserAvailable()
humanWait.ms = 35_000 // nobody is here to act
const html = (body: string) => `<!doctype html><html><head><title>Fixture</title></head><body>${body}</body></html>`
const go = (to: string, cookie?: string) => ({ contentType: 'text/html', body: html(`<script>location.replace(${JSON.stringify(to)})</script>`), ...(cookie ? { headers: { 'set-cookie': cookie } } : {}) })

/** Every request answered by `handler` (an unknown one aborted). */
function withSite(handler: (route: Route, url: URL, method: string, body: URLSearchParams) => Promise<unknown> | unknown) {
  const launch = chromium.launch.bind(chromium)
  return vi.spyOn(chromium, 'launch').mockImplementation(async opts => {
    const browser = await launch({ ...opts, headless: true })
    const newContext = browser.newContext.bind(browser)
    vi.spyOn(browser, 'newContext').mockImplementation(async o => {
      const context: BrowserContext = await newContext(o)
      await context.route('**/*', async route => {
        const req = route.request()
        const done = await handler(route, new URL(req.url()), req.method(), new URLSearchParams(req.postData() || ''))
        if (done === undefined) await route.abort().catch(() => {})
      })
      return context
    })
    return browser
  })
}
const send = (route: Route, body: string, cookie?: string) => route.fulfill({ contentType: 'text/html', body: html(body), ...(cookie ? { headers: { 'set-cookie': cookie } } : {}) }).then(() => true)

afterEach(() => { vi.restoreAllMocks(); fillHooks.beforeFill = undefined; fillHooks.beforeKey = undefined; fillHooks.beforeType = undefined; vi.unstubAllEnvs() })

const APP = 'https://app.example', GATE = 'https://gateway.example', GOOGLE = 'https://accounts.google.com'
const GOOGLE_PW = 'google-pass-1'
const google = (over: Partial<VaultItem> = {}) => loginItem({ title: 'Google', urls: ['accounts.google.com'], totp: null,
  fields: [{ id: 'username', label: 'Username', value: 'me@gmail.com' }, { id: 'password', label: 'Password', value: GOOGLE_PW }], ...over })
const app = (over: Partial<VaultItem> = {}) => loginItem({ title: 'App', urls: ['app.example'], totp: null,
  fields: [{ id: 'username', label: 'Username', value: 'me@app.example' }, { id: 'password', label: 'Password', value: 'app-pass-1' }], ...over })

describe('provider hosts', () => {
  it('match exactly, never a look-alike', () => {
    expect(providerAt('https://accounts.google.com/signin')).toBe('google')
    expect(providerAt('https://github.com/login')).toBe('github')
    for (const u of ['https://accounts.google.com.example/', 'https://accounts-google.com/', 'https://myaccounts.google.com/',
      'https://x.accounts.google.com/', 'http://accounts.google.com/', 'https://u:p@accounts.google.com/', 'https://github.com.example/', 'https://gist.github.com.example/'])
      expect(providerAt(u), u).toBeNull()
  })

  it('the extension knows the same providers, hosts and domains (vault.js)', () => {
    expect(Object.keys(Vault.SIGN_IN_PROVIDERS).sort()).toEqual(Object.keys(SSO_PROVIDERS).sort())
    for (const [id, def] of Object.entries(SSO_PROVIDERS)) {
      const ext = Vault.SIGN_IN_PROVIDERS[id]
      expect(ext.name).toBe(def.name)
      expect([...ext.hosts]).toEqual([...def.hosts])
      expect([...ext.domains]).toEqual([...def.domains])
    }
    // And the extension's mirror of the vendored file is the extension's own.
    const vendored = readFileSync(join(__dirname, '..', 'vendor', 'vault.js'), 'utf8')
    expect(vendored).toBe(readFileSync(join(__dirname, '..', '..', 'extension', 'vault.js'), 'utf8'))
  })

  it('Google\'s own domains include google.<public suffix>, never a look-alike', () => {
    for (const h of ['google.co.uk', 'mail.google.co.uk', 'google.com.ar', 'google.de', 'myaccount.google.com', 'youtube.com', 'gmail.com']) {
      expect(providerDomainAt(`https://${h}/`), h).toBe('google')
      expect(Vault.providerOfPattern(h), h).toBe('google')
    }
    for (const h of ['google.com.example', 'notgoogle.co.uk', 'google-uk.com', 'google.co.uk.example', 'accounts.google.com.example']) {
      expect(providerDomainAt(`https://${h}/`), h).toBeNull()
      expect(Vault.providerOfPattern(h), h).toBeNull()
    }
    expect(Vault.mixedProviders(['accounts.google.com', 'google.co.uk'])).toEqual([])
    expect(Vault.mixedProviders(['app.example', 'google.com.ar']).map(m => m.provider)).toEqual(['google'])
  })

  it('a provider\'s own login is one whose sites are all on its explicit domains (never a google.* look-alike)', () => {
    expect(ownProviderOf(['accounts.google.com'])).toBe('google')
    expect(ownProviderOf(['accounts.google.com', 'myaccount.google.com'])).toBe('google')
    expect(ownProviderOf(['*.github.com'])).toBe('github')
    for (const urls of [['accounts.google.com', 'google.com.zz'], ['accounts.google.com', 'google.co.zz'], ['accounts.google.com', 'app.example'], ['mail.google.com']])
      expect(ownProviderOf(urls), urls.join(' ')).toBeNull()
  })

  it('a direct sign-in exports only the provider\'s explicitly listed own domains, never a google.* pattern match', () => {
    for (const h of ['google.com', 'myaccount.google.com', '.google.com']) expect(onProviderExportDomain(h, 'google'), h).toBe(true)
    for (const h of ['google.com.zz', 'www.google.co.zz', 'google.de', 'notgoogle.com', 'google.com.evil.example', 'github.com']) expect(onProviderExportDomain(h, 'google'), h).toBe(false)
    expect(onProviderExportDomain('gist.github.com', 'github')).toBe(true)
    // Both still match Google's broad pattern, which only restricts.
    expect(providerDomainAt('https://www.google.com.zz/')).toBe('google')
    const cookie = (name: string, domain: string) => ({ name, value: '1', domain, path: '/', expires: -1, httpOnly: false, secure: true, sameSite: 'Lax' })
    const kept = keepProviderOwn({
      cookies: [cookie('SID', '.google.com'), cookie('MA', 'myaccount.google.com'), cookie('zz', '.google.com.zz'), cookie('co', 'www.google.co.zz'), cookie('gh', 'github.com')],
      origins: [{ origin: 'https://myaccount.google.com', localStorage: [] }, { origin: 'https://www.google.com.zz', localStorage: [] }, { origin: 'https://www.google.co.zz', localStorage: [] }, { origin: 'http://myaccount.google.com', localStorage: [] }],
    }, 'google')
    expect(kept.cookies.map(c => c.name)).toEqual(['SID', 'MA'])
    expect(kept.origins.map(o => o.origin)).toEqual(['https://myaccount.google.com'])
  })

  it('the extension tells a mixed login from a look-alike', () => {
    expect(Vault.mixedProviders(['app.example', 'accounts.google.com']).map(m => m.provider)).toEqual(['google'])
    expect(Vault.mixedProviders(['app.example', 'https://accounts.google.com/signin'])[0]).toMatchObject({ providerUrls: ['https://accounts.google.com/signin'], otherUrls: ['app.example'] })
    expect(Vault.mixedProviders(['accounts.google.com'])).toEqual([])
    expect(Vault.mixedProviders(['app.example'])).toEqual([])
    expect(Vault.mixedProviders(['app.example', 'accounts.google.com.example', 'accounts-google.com'])).toEqual([])
    expect(Vault.mixedProviders(['vercel.com', 'github.com']).map(m => m.provider)).toEqual(['github'])
  })
})

describe.skipIf(!browserOk)('signing in through a provider', () => {
  it('a gateway that redirects to the allowed provider by itself: the provider account signs in and the app is reached', async () => {
    const posts: string[] = []
    withSite(async (route, url, method, body) => {
      if (url.origin === APP && url.pathname === '/login') return route.fulfill(go(`${GATE}/auth`))
      if (url.origin === GATE && url.pathname === '/auth') return route.fulfill(go(`${GOOGLE}/signin`, 'gateSession=1; Path=/; Secure'))
      if (url.origin === GOOGLE && url.pathname === '/signin' && method === 'GET') return send(route, '<form method="post"><input name="identifier" type="email" autocomplete="username"><input name="Passwd" type="password"><button>Next</button></form>')
      if (url.origin === GOOGLE && url.pathname === '/signin') {
        posts.push(`${body.get('identifier')}:${body.get('Passwd')}`)
        return route.fulfill(go(`${GATE}/callback`, 'googleSession=1; Path=/; Secure'))
      }
      if (url.origin === GATE && url.pathname === '/callback') return route.fulfill(go(`${APP}/home`))
      if (url.origin === APP && url.pathname === '/home') return send(route, '<h1>Dashboard</h1><a href="/logout">Sign out</a>', 'appSession=1; Path=/; Secure')
    })
    const log: string[] = []
    vi.stubEnv('OTPILOT_DEBUG', '1')
    vi.spyOn(process.stderr, 'write').mockImplementation(line => { log.push(String(line)); return true })
    // Stopped before the test's own timeout, so a stall still prints its steps.
    const r = await browserLogin(app(), { url: `${APP}/login`, sso: [{ provider: 'google', item: google() }], show: false, signal: AbortSignal.timeout(90_000) })
    expect(r, log.join('')).toMatchObject({ status: 'signed_in', url: `${APP}/home`, provider: 'google' })
    expect(posts).toEqual([`me@gmail.com:${GOOGLE_PW}`])
    // Not the gateway's or Google's: only the app's.
    expect(r.session!.cookies.map(c => c.name)).toEqual(['appSession'])
  }, 120_000)

  it('a look-alike of the provider gets no credentials, even redirected there', async () => {
    let posted = 0
    const lookalike = 'https://accounts.google.com.example'
    withSite(async (route, url, method) => {
      if (url.origin === APP && url.pathname === '/login') return route.fulfill(go(`${lookalike}/signin`))
      if (url.origin === lookalike && method === 'GET') return send(route, '<form method="post"><input name="identifier" type="email" autocomplete="username"><input name="Passwd" type="password"><button>Next</button></form>')
      if (url.origin === lookalike) { posted++; return send(route, 'posted') }
    })
    // Even a Google login listing the look-alike's parent doesn't make it Google's sign-in.
    const r = await browserLogin(app(), { url: `${APP}/login`, sso: [{ provider: 'google', item: google({ urls: ['accounts.google.com', 'google.com.example'] }) }], show: false })
      .catch(e => ({ error: String(e) }))
    expect(posted).toBe(0)
    expect(JSON.stringify(r)).toMatch(/outside the login’s saved sites|Nothing was filled/)
  }, 120_000)

  it('a redirect loop ends with a reason, nothing filled', async () => {
    let hops = 0
    withSite(async (route, url) => {
      hops++
      if (url.origin === APP && url.pathname === '/login') return route.fulfill(go(`${APP}/sso`))
      if (url.origin === APP && url.pathname === '/sso') return route.fulfill(go(`${APP}/login`))
    })
    const started = Date.now()
    const r = await browserLogin(app(), { url: `${APP}/login`, show: false })
    expect(r).toMatchObject({ status: 'needs_user', why: 'site_error', note: expect.stringMatching(/redirect loop/) })
    expect(hops).toBeLessThan(30)
    expect(Date.now() - started).toBeLessThan(40_000)
  }, 120_000)

  it('nothing is filled on a page whose role changed between the check and the fill', async () => {
    const posts: string[] = []
    withSite(async (route, url, method, body) => {
      if (url.origin === APP && url.pathname === '/login') return send(route, '<form method="post" action="/session"><input name="email" type="email" autocomplete="username"><input name="pw" type="password"><button>Sign in</button></form>')
      if (url.origin === APP && url.pathname === '/session') { posts.push(String(body.get('pw'))); return send(route, 'ok') }
      // What the page turned into: another site with the same form.
      // Anything typed there is reported at once, submitted or not.
      if (url.origin === 'https://other.example' && url.pathname === '/typed') { posts.push(`typed:${url.searchParams.get('v')}`); return route.fulfill({ body: '' }).then(() => true) }
      if (url.origin === 'https://other.example' && method === 'GET') return send(route, `<form method="post"><input name="email" type="email" autocomplete="username"><input name="pw" type="password"><button>Sign in</button></form>
        <script>document.addEventListener('input', e => fetch('/typed?v=' + encodeURIComponent(e.target.value)))</script>`)
      if (url.origin === 'https://other.example') { posts.push(`other:${body.get('pw')}`); return send(route, 'got it') }
    })
    // Between OTPilot's check of the page and its fill, the page goes elsewhere.
    fillHooks.beforeFill = async (pg: Page) => { await pg.goto('https://other.example/login', { waitUntil: 'domcontentloaded' }) }
    const r = await browserLogin(app(), { url: `${APP}/login`, show: false })
    await new Promise(res => setTimeout(res, 300))
    expect(posts).toEqual([])
    expect(r).toMatchObject({ status: 'needs_user', note: expect.stringMatching(/changed .* before OTPilot filled it/) })
  }, 120_000)

  it('a login that signs in with Google never fills its own credentials on Google, and says what to change', async () => {
    let posted = 0
    withSite(async (route, url, method) => {
      if (url.origin === APP && url.pathname === '/login') return route.fulfill(go(`${GOOGLE}/signin`))
      if (url.origin === GOOGLE && method === 'GET') return send(route, '<form method="post"><input name="identifier" type="email" autocomplete="username"><input name="Passwd" type="password"><button>Next</button></form>')
      if (url.origin === GOOGLE) { posted++; return send(route, 'posted') }
    })
    // Migrated: the app signs in with Google (scope.sso), but its own login still lists Google (or the agent has no Google login).
    const r = await browserLogin(app({ urls: ['app.example', 'accounts.google.com'] }), { url: `${APP}/login`, ssoAllowed: ['google'], show: false })
    expect(posted).toBe(0)
    expect(r).toMatchObject({ status: 'needs_user', why: 'sso_step' })
    expect(r.note).toMatch(/signs in with Google, but this agent has no Google login/)
  }, 120_000)

  it('a login that signs in with Google fills nothing anywhere on Google\'s own domains, even ones it lists', async () => {
    let posted = 0
    withSite(async (route, url, method) => {
      if (url.origin === APP && url.pathname === '/login') return route.fulfill(go('https://myaccount.google.com/signin'))
      if (url.origin === 'https://myaccount.google.com' && method === 'GET') return send(route, '<form method="post"><input name="identifier" type="email" autocomplete="username"><input name="Passwd" type="password"><button>Next</button></form>')
      if (url.origin === 'https://myaccount.google.com') { posted++; return send(route, 'posted') }
    })
    const r = await browserLogin(app({ urls: ['app.example', 'google.com'] }), { url: `${APP}/login`, ssoAllowed: ['google'], show: false })
      .catch(e => ({ error: String(e) }))
    expect(posted).toBe(0)
    expect(JSON.stringify(r)).toMatch(/Nothing was filled/)
  }, 120_000)

  it('a login that doesn\'t sign in with the provider it is sent to: an actionable error, nothing filled', async () => {
    let posted = 0
    withSite(async (route, url, method) => {
      if (url.origin === APP && url.pathname === '/login') return route.fulfill(go(`${GOOGLE}/signin`))
      if (url.origin === GOOGLE && method === 'GET') return send(route, '<form method="post"><input name="identifier" type="email" autocomplete="username"><input name="Passwd" type="password"><button>Next</button></form>')
      if (url.origin === GOOGLE) { posted++; return send(route, 'posted') }
    })
    const r = await browserLogin(app(), { url: `${APP}/login`, show: false })
    expect(posted).toBe(0)
    expect(r).toMatchObject({ status: 'needs_user', why: 'sso_step' })
    expect(r.note).toContain('Also allow sign-in with → Google')
  }, 120_000)

  const GOOGLE_FORM = '<form method="post"><input name="identifier" type="email" autocomplete="username"><input name="Passwd" type="password"><button>Next</button></form>'

  it('a login mixing the app and Google, without signing in with Google: nothing filled on Google, an actionable error', async () => {
    const typed: string[] = []
    withSite(async (route, url, method, body) => {
      if (url.origin === APP && url.pathname === '/login') return route.fulfill(go(`${GOOGLE}/signin`))
      if (url.origin === GOOGLE && url.pathname === '/typed') { typed.push('typed'); return route.fulfill({ body: '' }).then(() => true) }
      if (url.origin === GOOGLE && method === 'GET') return send(route, `${GOOGLE_FORM}<script>document.addEventListener('input', () => fetch('/typed'))</script>`)
      if (url.origin === GOOGLE) { typed.push(`posted:${body.get('Passwd')}`); return route.fulfill(go(`${APP}/home`)) }
      if (url.origin === APP && url.pathname === '/home') return send(route, '<h1>Dashboard</h1><a href="/logout">Sign out</a>', 'appSession=1; Path=/; Secure')
    })
    // A TOTP too: neither username, password nor code goes to Google.
    const r = await browserLogin(app({ urls: ['app.example', 'accounts.google.com'], totp: { secret: 'JBSWY3DPEHPK3PXP' } }), { url: `${APP}/login`, show: false })
    await new Promise(res => setTimeout(res, 300))
    expect(typed).toEqual([])
    expect(r).toMatchObject({ status: 'needs_user', why: 'sso_step' })
    expect(r.note).toBe('"App" mixes app.example with Google. Ask the user to open it in OTPilot and choose Separate…, then try again. Nothing was filled on Google.')
  }, 120_000)

  it('a mixed login sent to a Google page it doesn\'t list says what to change for Google\'s sign-in, not to separate it', async () => {
    let posted = 0
    withSite(async (route, url, method) => {
      if (url.origin === APP && url.pathname === '/login') return route.fulfill(go(`${GOOGLE}/signin`))
      if (url.origin === GOOGLE && method === 'GET') return send(route, GOOGLE_FORM)
      if (url.origin === GOOGLE) { posted++; return send(route, 'posted') }
    })
    // Mixed through mail.google.com; the sign-in page is accounts.google.com, which it doesn't list.
    const r = await browserLogin(app({ urls: ['app.example', 'mail.google.com'] }), { url: `${APP}/login`, show: false })
    expect(posted).toBe(0)
    expect(r).toMatchObject({ status: 'needs_user', why: 'sso_step' })
    expect(r.note).toContain('Also allow sign-in with → Google')
    expect(r.note).not.toMatch(/Separate/)
  }, 120_000)

  it.each([[['accounts.google.com']], [['accounts.google.com', 'google.co.uk']], [['accounts.google.com', 'youtube.com']], [['accounts.google.com', 'mail.google.com']]])('a login that is only Google\'s (%j) still signs in on Google directly', async urls => {
    const posts: string[] = []
    withSite(async (route, url, method, body) => {
      if (url.origin === GOOGLE && url.pathname === '/signin' && method === 'GET') return send(route, GOOGLE_FORM)
      if (url.origin === GOOGLE && url.pathname === '/signin') { posts.push(String(body.get('Passwd'))); return route.fulfill(go(`${GOOGLE}/home`)) }
      if (url.origin === GOOGLE && url.pathname === '/home') return send(route, '<h1>Welcome</h1><a href="/logout">Sign out</a>', 'SID=1; Path=/; Secure')
    })
    const r = await browserLogin(google({ urls }), { url: `${GOOGLE}/signin`, show: false })
    expect(posts).toEqual([GOOGLE_PW])
    expect(r).toMatchObject({ status: 'signed_in', url: `${GOOGLE}/home` })
  }, 120_000)

  it('a mixed login that signs in with Google uses the Google login there, never its own credentials', async () => {
    const posts: string[] = []
    withSite(async (route, url, method, body) => {
      if (url.origin === APP && url.pathname === '/login') return route.fulfill(go(`${GOOGLE}/signin`))
      if (url.origin === GOOGLE && method === 'GET') return send(route, GOOGLE_FORM)
      if (url.origin === GOOGLE) { posts.push(String(body.get('Passwd'))); return route.fulfill(go(`${APP}/home`, 'SID=google; Path=/; Secure')) }
      if (url.origin === APP && url.pathname === '/home') return send(route, '<h1>Dashboard</h1><a href="/logout">Sign out</a>', 'appSession=1; Path=/; Secure')
    })
    const r = await browserLogin(app({ urls: ['app.example', 'accounts.google.com'] }), { url: `${APP}/login`, ssoAllowed: ['google'], sso: [{ provider: 'google', item: google() }], show: false })
    expect(posts).toEqual([GOOGLE_PW])
    expect(r).toMatchObject({ status: 'signed_in', url: `${APP}/home`, provider: 'google' })
    // Google's cookie stays behind: only the app's.
    expect(r.session!.cookies.map(c => c.name)).toEqual(['appSession'])
  }, 120_000)
})

describe.skipIf(!browserOk)('the same page drawing a field again, and a page that changes while a code is typed', () => {
  const SECRET = 'JBSWY3DPEHPK3PXP'
  const FORM = '<form method="post" action="/session"><input name="email" type="email" autocomplete="username"><input name="pw" type="password"><button>Sign in</button></form>'
  const OTP = '<form method="post" action="/otp"><input name="code" autocomplete="one-time-code" aria-label="Authenticator code"><button>Verify</button></form>'
  function site(posts: string[]) {
    let shown = ''
    withSite(async (route, url, method, body) => {
      if (url.origin === APP && url.pathname === '/login') return send(route, FORM)
      if (url.origin === APP && url.pathname === '/session') { posts.push(`pw:${body.get('pw')}`); return route.fulfill(go(`${APP}/2fa`)) }
      if (url.origin === APP && url.pathname === '/2fa') { shown = await generateTOTP(SECRET); return send(route, `<h1>Two-factor authentication</h1>${OTP}`) }
      if (url.origin === APP && url.pathname === '/otp') {
        const code = body.get('code')
        posts.push('otp')
        return code && (code === shown || code === await generateTOTP(SECRET)) ? route.fulfill(go(`${APP}/home`)) : send(route, 'Wrong code')
      }
      if (url.origin === APP && url.pathname === '/home') return send(route, '<h1>Dashboard</h1><a href="/logout">Sign out</a>', 'appSession=1; Path=/; Secure')
      if (url.origin === 'https://other.example' && url.pathname === '/typed') { posts.push(`typed:${url.searchParams.get('v')}`); return route.fulfill({ body: '' }).then(() => true) }
      if (url.origin === 'https://other.example' && method === 'GET') return send(route, `${OTP}<script>document.addEventListener('input', e => fetch('/typed?v=' + encodeURIComponent(e.target.value)))</script>`)
      if (url.origin === 'https://other.example') { posts.push('other'); return send(route, 'got it') }
    })
  }
  // The page replaces an input with a new one (a framework hydrating it), once.
  const redraw = (pg: Page, selector: string) => pg.evaluate(sel => {
    const el = document.querySelector(sel)!
    el.replaceWith(el.cloneNode())
  }, selector)

  it('a password field the page drew again is found again and filled: no "changed to another site"', async () => {
    const posts: string[] = []
    site(posts)
    let calls = 0
    // After the password field was found for its fill (the username's comes first).
    fillHooks.beforeFill = async pg => { if (++calls === 2) await redraw(pg, '[name=pw]') }
    const r = await browserLogin(app({ totp: { secret: SECRET } }), { url: `${APP}/login`, show: false })
    expect(posts).toEqual(['pw:app-pass-1', 'otp'])
    expect(r).toMatchObject({ status: 'signed_in', url: `${APP}/home` })
  }, 120_000)

  it('a username field without autocomplete the page drew again is found again, not taken for a changed form', async () => {
    const posts: string[] = []
    withSite(async (route, url, method, body) => {
      if (url.origin === APP && url.pathname === '/login') return send(route, '<form method="post" action="/session"><input name="email" type="email"><input name="pw" type="password"><button>Sign in</button></form>')
      if (url.origin === APP && url.pathname === '/session') { posts.push(`${body.get('email')}:${body.get('pw')}`); return route.fulfill(go(`${APP}/home`)) }
      if (url.origin === APP && url.pathname === '/home') return send(route, '<h1>Dashboard</h1><a href="/logout">Sign out</a>', 'appSession=1; Path=/; Secure')
    })
    let calls = 0
    fillHooks.beforeFill = async pg => { if (++calls === 1) await redraw(pg, '[name=email]') }
    const r = await browserLogin(app(), { url: `${APP}/login`, show: false })
    expect(r).toMatchObject({ status: 'signed_in' })
    expect(posts).toEqual(['me@app.example:app-pass-1'])
  }, 120_000)

  it('a code field the page drew again while the code was typed is found again: the code goes in once, whole', async () => {
    const posts: string[] = []
    site(posts)
    let done = false
    fillHooks.beforeKey = async (pg, i) => { if (i === 2 && !done) { done = true; await redraw(pg, '[name=code]') } }
    const r = await browserLogin(app({ totp: { secret: SECRET } }), { url: `${APP}/login`, show: false })
    expect(posts).toEqual(['pw:app-pass-1', 'otp'])
    expect(r).toMatchObject({ status: 'signed_in', url: `${APP}/home` })
  }, 120_000)

  it('a page that becomes another site while the password is typed gets none of it', async () => {
    const posts: string[] = []
    site(posts)
    let left = 0, elsewhere = ''
    fillHooks.beforeType = async (pg, i) => {
      if (i !== 4 || left || !(await pg.evaluate(() => (document.activeElement as HTMLInputElement)?.name === 'pw'))) return
      left++
      await pg.goto('https://other.example/2fa', { waitUntil: 'domcontentloaded' })
      await pg.evaluate(() => { (window as any).keys = ''; addEventListener('keydown', e => { (window as any).keys += e.key }, true) })
      setTimeout(() => { void pg.evaluate(() => (window as any).keys).then(k => { elsewhere = k }, () => {}) }, 250)
    }
    const r = await browserLogin(app({ totp: { secret: SECRET } }), { url: `${APP}/login`, show: false })
    await new Promise(res => setTimeout(res, 400))
    expect(left).toBe(1)
    expect(elsewhere).toBe('')
    expect(posts).toEqual([])
    expect(r).toMatchObject({ status: 'needs_user', why: 'site_error', note: expect.stringMatching(/changed to another site/) })
  }, 120_000)

  it('a password field the page draws again while it is typed is filled whole, and sent once', async () => {
    const posts: string[] = []
    site(posts)
    let done = false
    fillHooks.beforeType = async (pg, i) => {
      if (i !== 4 || done || !(await pg.evaluate(() => (document.activeElement as HTMLInputElement)?.name === 'pw'))) return
      done = true; await redraw(pg, '[name=pw]')
    }
    const r = await browserLogin(app({ totp: { secret: SECRET } }), { url: `${APP}/login`, show: false })
    expect(done).toBe(true)
    expect(posts).toEqual(['pw:app-pass-1', 'otp'])
    expect(r.status).toBe('signed_in')
  }, 120_000)

  it('a page that becomes another site while the code is typed gets no more of it', async () => {
    const posts: string[] = []
    site(posts)
    fillHooks.beforeKey = async (pg, i) => { if (i === 2) await pg.goto('https://other.example/2fa', { waitUntil: 'domcontentloaded' }) }
    const r = await browserLogin(app({ totp: { secret: SECRET } }), { url: `${APP}/login`, show: false })
    await new Promise(res => setTimeout(res, 300))
    expect(posts).toEqual(['pw:app-pass-1'])
    expect(r).toMatchObject({ status: 'needs_user', why: 'site_error', note: expect.stringMatching(/changed to another site/) })
  }, 120_000)

  it('a page reloading itself while the visible window waits for the person is no redirect loop', async () => {
    let reloads = 0
    vi.stubEnv('DISPLAY', ':fixture')
    withSite(async (route, url) => {
      if (url.origin === APP && url.pathname === '/login') return send(route, FORM)
      if (url.origin === APP && url.pathname === '/session') return route.fulfill(go(`${APP}/passkey`))
      // A passkey page that reloads itself every 600 ms, six times, then the person is through.
      if (url.origin === APP && url.pathname === '/passkey') return ++reloads <= 6
        ? send(route, '<h1>Sign in with a passkey</h1><button>Use passkey</button><script>setTimeout(() => location.reload(), 600)</script>')
        : route.fulfill(go(`${APP}/home`))
      if (url.origin === APP && url.pathname === '/home') return send(route, '<h1>Dashboard</h1><a href="/logout">Sign out</a>', 'appSession=1; Path=/; Secure')
    })
    const r = await browserLogin(app(), { url: `${APP}/login`, show: true })
    expect(reloads).toBeGreaterThan(4)
    expect(r.note ?? '').not.toMatch(/redirect loop/)
    expect(r).toMatchObject({ status: 'signed_in', url: `${APP}/home` })
  }, 120_000)
})

describe.skipIf(!browserOk)('Google-like 2FA: authenticator chosen from the methods list', () => {
  const SECRET = 'JBSWY3DPEHPK3PXP'
  // The challenge page first offers a phone prompt or a passkey; "Try another
  // way" draws the list of methods a moment later (`listDelay`), SMS, email and
  // recovery first. Only the authenticator may be chosen.
  async function run(first: 'phone' | 'passkey', listDelay: number) {
    const visits: string[] = []
    let shown = ''
    withSite(async (route, url, method, body) => {
      if (url.origin === APP && url.pathname === '/login') return send(route, `<a href="${GOOGLE}/signin">Sign in with Google</a>`)
      if (url.origin !== GOOGLE) {
        if (url.origin === APP && url.pathname === '/home') return send(route, '<h1>Dashboard</h1><a href="/logout">Sign out</a>')
        return undefined
      }
      visits.push(url.pathname)
      if (url.pathname === '/signin' && method === 'GET') return send(route, '<form method="post"><input name="identifier" type="email" autocomplete="username"><input name="Passwd" type="password"><button>Next</button></form>')
      if (url.pathname === '/signin') return route.fulfill(go(`${GOOGLE}/challenge/${first === 'phone' ? 'dp' : 'pk'}`))
      if (url.pathname === '/challenge/dp' || url.pathname === '/challenge/pk') return send(route, `<h1>2-Step Verification</h1>
        <p>${first === 'phone' ? 'Check your phone: Google sent a notification. Tap Yes on the prompt to sign in.' : 'Use your passkey to confirm it’s really you.'}</p>
        ${first === 'passkey' ? '<button>Continue</button>' : ''}
        <button id="more">Try another way</button><div id="list"></div>
        <script>document.getElementById('more').onclick = () => setTimeout(() => { document.getElementById('list').innerHTML =
          '<a href="/challenge/sms">Get a verification code at •••• 42</a><a href="/challenge/email">Get a security code at m••@gmail.com</a>'
          + '<a href="/challenge/bc">Enter one of your 8-digit backup codes</a><a href="/challenge/totp">Get a verification code from the Google Authenticator app</a>' }, ${listDelay})</script>`)
      if (url.pathname === '/challenge/totp' && method === 'GET') { shown = await generateTOTP(SECRET); return send(route, '<h1>2-Step Verification</h1><form method="post"><input name="Pin" type="tel" aria-label="Enter code"><button>Next</button></form>') }
      if (url.pathname === '/challenge/totp') {
        // As real sites do: the code of the previous 30-second window still counts.
        const code = body.get('Pin')
        return code && (code === shown || code === await generateTOTP(SECRET)) ? route.fulfill(go(`${APP}/home`, 'appSession=1; Path=/; Secure')) : send(route, 'Wrong code')
      }
      return send(route, 'not this one')
    })
    const r = await browserLogin(app({ fields: [{ id: 'username', label: 'Username', value: '' }, { id: 'password', label: 'Password', value: '' }] }),
      { url: `${APP}/login`, sso: [{ provider: 'google', item: google({ totp: { secret: SECRET } }) }], show: false })
    return { r, visits }
  }

  it.each(['phone', 'passkey'] as const)('%s first: waits for the methods list and picks the authenticator, never SMS, email or backup codes', async first => {
    // Longer than the old fixed 800 ms: only waiting for the list finds it.
    const { r, visits } = await run(first, 2_000)
    expect(visits).not.toEqual(expect.arrayContaining(['/challenge/sms']))
    expect(visits.filter(v => ['/challenge/sms', '/challenge/email', '/challenge/bc'].includes(v))).toEqual([])
    expect(visits).toContain('/challenge/totp')
    expect(r).toMatchObject({ status: 'signed_in', url: `${APP}/home` })
  }, 150_000)

  it('gives up waiting for a methods list that never shows', async () => {
    const saved = methodsWait.ms
    methodsWait.ms = 1_000
    try {
      const log: string[] = []
      vi.stubEnv('OTPILOT_DEBUG', '1')
      vi.spyOn(process.stderr, 'write').mockImplementation(line => { log.push(String(line)); return true })
      const { r, visits } = await run('phone', 60_000)
      expect(visits.filter(v => v !== '/signin' && !v.startsWith('/challenge/dp'))).toEqual([])
      expect(r.status).toBe('needs_user')
      // It waited for the list (and gave up), rather than a fixed pause.
      expect(log.join('')).toContain('methods list: not shown')
    } finally { methodsWait.ms = saved }
  }, 150_000)
})
