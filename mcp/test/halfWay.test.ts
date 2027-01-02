// With nobody at the page, going for the authenticator app (its option or menu,
// a sent code left, a code asked for) and not sending a code is never a
// sign-in, whatever the next page looks like — unless a sign-out shows the site
// let it in by itself. MAIN_BROWSER=1 runs it against main's browser.ts at
// src/zz_browser_main.ts. All pages are answered locally: no network.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chromium, type BrowserContext, type Route } from 'playwright-core'
import type { VaultItem } from '../src/extension.js'
import { browserAvailable } from './browserProbe.js'
import { loginItem } from './helpers.js'

const main = !!process.env.MAIN_BROWSER
const { browserLogin } = await import(main ? '../src/zz_browser_main.js' as string : '../src/browser.js') as typeof import('../src/browser.js')
const browserOk = await browserAvailable()
const APP = 'https://app.example'
const page = (body: string) => `<!doctype html><html><head><title>Fixture</title></head><body>${body}</body></html>`
const LOGIN = '<form method="post" action="/login"><input name="email" type="email" autocomplete="username"><input name="pw" type="password" autocomplete="current-password"><button>Sign in</button></form>'
const SMS = (links: string) => `<h1>2-Step Verification</h1><p>We sent a text message with a code to your phone.</p><form method="post" action="/x"><label>SMS code <input name="smsCode" autocomplete="one-time-code"></label><button>Verify</button></form>${links}`
const APP_LINK = '<a href="/code">Use your authenticator app</a>'
/** The app's code page in shapes OTPilot doesn't recognize, with no words or address of a second step. */
const UNKNOWN: Record<string, string> = {
  'six unnamed boxes': `<p>Enter the 6 digits</p>${'<input maxlength="1">'.repeat(6)}`,
  'an iframe': '<p>Enter the digits</p><iframe srcdoc="<input>"></iframe>',
  'a late field': `<p>Enter the digits</p><div id="late"></div><script>setTimeout(() => document.getElementById('late').innerHTML = '<input name="code" autocomplete="one-time-code">', 20000)</script>`,
}

const visited: string[] = []
function fixture(step: string, code: string) {
  const launch = chromium.launch.bind(chromium)
  vi.spyOn(chromium, 'launch').mockImplementation(async opts => {
    const browser = await launch({ ...opts, headless: true })
    const newContext = browser.newContext.bind(browser)
    vi.spyOn(browser, 'newContext').mockImplementation(async o => {
      const context: BrowserContext = await newContext(o)
      await context.route('**/*', async (route: Route) => {
        const url = new URL(route.request().url()), method = route.request().method()
        const send = (body: string, cookie?: string) => route.fulfill({ contentType: 'text/html', body: page(body), ...(cookie ? { headers: { 'set-cookie': cookie } } : {}) })
        if (url.origin !== APP) return route.abort().catch(() => {})
        if (url.pathname === '/login') return method === 'GET' ? send(LOGIN) : send(step, 'half=1; Path=/; Secure')
        if (url.pathname === '/methods') return send(`<h1>2-Step Verification</h1>${APP_LINK}`)
        if (url.pathname === '/code') return send(code)
        if (url.pathname === '/choices') return send('<h1>2-Step Verification</h1><a href="/sent-again">Use a verification code</a>')
        if (url.pathname === '/sent-again') visited.push(url.pathname)
        await route.abort().catch(() => {})
      })
      return context
    })
    return browser
  })
}
const item = (totp: boolean): VaultItem => loginItem({ title: 'App', urls: ['app.example'], totp: totp ? { secret: 'JBSWY3DPEHPK3PXP' } : null,
  fields: [{ id: 'username', label: 'Username', value: 'me@app.example' }, { id: 'password', label: 'Password', value: 'app-pass-1' }] })
const run = (totp = true, opts: Parameters<typeof browserLogin>[1] = {}) => browserLogin(item(totp), { url: `${APP}/login`, show: false, ...opts })

afterEach(() => { vi.restoreAllMocks() })

const STEPS: Record<string, string> = {
  'a text message, the app on the same page': SMS(APP_LINK),
  'a text message, the app behind a menu': SMS('<a href="/methods">Try another way</a>'),
  'a passkey, the app offered': `<h1>Use your passkey</h1>${APP_LINK}`,
  'a verification menu with the app': `<h1>2-Step Verification</h1><a href="/methods">Try another way</a>`,
}

describe.skipIf(!browserOk)('halfway is not signed in', () => {
  it.each(Object.keys(STEPS).flatMap(step => Object.keys(UNKNOWN).map(code => [step, code] as const)))('%s, then %s', async (step, code) => {
    fixture(STEPS[step], UNKNOWN[code])
    const r = await run()
    if (process.env.PRINT_TABLE) process.stdout.write(`ROW|${step}|${code}|${r.status} ${r.why ?? '-'}\n`)
    else {
      expect(r.status, r.note).toBe('needs_user')
      expect(r.session).toBeUndefined()
    }
  })

  it.skipIf(main)('past a sent code, only an option naming the app: another code is never asked for', async () => {
    fixture(SMS('<a href="/choices">Try another way</a>'), '')
    const r = await run()
    expect(r).toMatchObject({ status: 'needs_user', why: 'code_sent' })
    expect(visited).toEqual([])
  })

  it.skipIf(main)('says a verification code is still asked for', async () => {
    fixture(STEPS['a text message, the app on the same page'], UNKNOWN['six unnamed boxes'])
    const r = await run()
    expect(r).toMatchObject({ status: 'needs_user', why: '2fa_step' })
    expect(r.note).toContain('still asks for a verification code OTPilot couldn\'t enter')
  })

  it('the site lets it in by itself after the app is chosen, with a sign-out: signed in', async () => {
    fixture(STEPS['a passkey, the app offered'], '<h1>Dashboard</h1><a href="/logout">Sign out</a>')
    expect((await run()).status).toBe('signed_in')
  })

  it.skipIf(main)('a code asked for and not sent is never a sign-in', async () => {
    fixture('<h1>Two-factor authentication</h1><form><label>Authenticator app code <input name="totp" autocomplete="one-time-code"></label></form><script>document.querySelector("input").addEventListener("focus", () => {}); setTimeout(() => document.body.innerHTML = "<p>Enter the digits</p>", 900)</script>', '')
    const r = await run(false, { needTotp: async () => { await new Promise(x => setTimeout(x, 2_000)); return { secret: 'JBSWY3DPEHPK3PXP' } } })
    expect(r.status, r.note).toBe('needs_user')
    expect(r.session).toBeUndefined()
  })

  it.skipIf(main)('a passkey that lets in while the code is asked for: the page is read again', async () => {
    fixture(`<h1>Use your passkey</h1>${APP_LINK}<script>setTimeout(() => document.body.innerHTML = '<h1>Dashboard</h1><a href="/logout">Sign out</a>', 1200)</script>`, '')
    const r = await run(false, { needTotp: async () => { await new Promise(x => setTimeout(x, 2_500)); return null } })
    expect(r.status, r.note).toBe('signed_in')
  })
})
