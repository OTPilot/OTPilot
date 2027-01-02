// A person completes a step in the visible window: whatever is confirmed on
// main is confirmed the same, with and without a sign-out in the app, and with
// an authenticator code at hand (which makes OTPilot look for the app first).
// MAIN_BROWSER=1 with main's browser.ts at src/zz_browser_main.ts runs the
// same table against it. All pages are answered locally: no network.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chromium, type BrowserContext, type Page, type Route } from 'playwright-core'
import type { VaultItem } from '../src/extension.js'
import { browserAvailable } from './browserProbe.js'
import { loginItem } from './helpers.js'

const main = !!process.env.MAIN_BROWSER
const { browserLogin, fillHooks, humanWait } = await import(main ? '../src/zz_browser_main.js' as string : '../src/browser.js') as typeof import('../src/browser.js')
const browserOk = await browserAvailable()
const APP = 'https://app.example'
const page = (body: string) => `<!doctype html><html><head><title>Fixture</title></head><body>${body}</body></html>`
const LOGIN = '<form method="post" action="/login"><input name="email" type="email" autocomplete="username"><input name="pw" type="password" autocomplete="current-password"><button>Sign in</button></form>'
const codeForm = (label: string, name: string) => `<form method="post" action="/done"><label>${label} <input name="${name}" autocomplete="one-time-code"></label><button id="done">Verify</button></form>`
const MENU = '<a href="/methods">Try another way</a>'
/** The step the site shows after the password, by what the person has to do. */
const STEPS = {
  'a text-message code': `<h1>2-Step Verification</h1><p>We sent a text message with a code to your phone.</p>${codeForm('SMS code', 'smsCode')}${MENU}`,
  'an emailed code': `<h1>Check your email</h1><p>We sent a code to your email.</p>${codeForm('Email code', 'code')}${MENU}`,
  'a passkey': `<h1>Use your passkey</h1><form method="post" action="/done"><button id="done">Use passkey</button></form>${MENU}`,
  'an approval on the phone': `<h1>2-Step Verification</h1><p>Google sent a notification to your iPhone. Tap Yes on the notification to continue.</p><form method="post" action="/done"><input type="hidden" name="x"><button id="done" aria-label="tapped on the phone">.</button></form>${MENU}`,
  'a captcha': `<h1>One more step</h1><p>Verify that you are human</p><form method="post" action="/done"><button id="done">I am human</button></form>`,
}
/** The methods list: no authenticator app in it. */
const METHODS = (signOut: string) => `<h1>2-Step Verification</h1><a id="back" href="/step">Text me a code</a>${signOut}`

function fixture(step: string, signOut: boolean, menuSignOut: boolean, methods?: string) {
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
        if (url.pathname === '/step') return send(step)
        if (url.pathname === '/methods') return send(methods ?? METHODS(menuSignOut ? '<a href="/logout">Sign out</a>' : ''))
        if (url.pathname === '/done') return send(`<script>location.replace('/home')</script>`, 'session=ok; Path=/; Secure')
        if (url.pathname === '/home') return send(`<h1>Dashboard</h1><p>Welcome back.</p>${signOut ? '<a href="/logout">Sign out</a>' : ''}`)
        await route.abort().catch(() => {})
      })
      return context
    })
    return browser
  })
}

/** The person: from a list of methods back to their code, then they do the step (`slowMs` on the code's page first). */
function person(slowMs = 0) {
  let turns = 0, since = 0
  fillHooks.whileWaiting = async (pg: Page) => {
    if (++turns < 3) return
    if (await pg.locator('#back').count()) return void await pg.click('#back').catch(() => {})
    if (!(await pg.locator('#done').count())) return
    since ||= Date.now()
    if (Date.now() - since < slowMs) return
    const field = pg.locator('input[autocomplete="one-time-code"]')
    if (await field.count()) await field.fill('123456').catch(() => {})
    await pg.click('#done').catch(() => {})
    turns = 0
  }
}

const item = (totp: boolean): VaultItem => loginItem({ title: 'App', urls: ['app.example'], totp: totp ? { secret: 'JBSWY3DPEHPK3PXP' } : null,
  fields: [{ id: 'username', label: 'Username', value: 'me@app.example' }, { id: 'password', label: 'Password', value: 'app-pass-1' }] })

async function run(step: keyof typeof STEPS, signOut: boolean, totp: boolean, menuSignOut = false) {
  fixture(STEPS[step], signOut, menuSignOut)
  person()
  vi.stubEnv('DISPLAY', ':fixture')
  humanWait.ms = 9_000
  return (await browserLogin(item(totp), { url: `${APP}/login`, show: true })).status
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); fillHooks.whileWaiting = undefined })

// What main answers (`<sign-out in the app>/<code at hand>`), as printed by this file with MAIN_BROWSER=1 PRINT_TABLE=1.
const row = (a: boolean, b: boolean, c: boolean, d: boolean) => Object.fromEntries(Object.entries({ 'true/false': a, 'true/true': b, 'false/false': c, 'false/true': d })
  .map(([k, ok]) => [k, ok ? 'signed_in' : 'needs_user']))
const ON_MAIN: Record<keyof typeof STEPS, Record<string, string>> = {
  'a text-message code': row(true, true, false, false),
  'an emailed code': row(true, true, false, false),
  'a passkey': row(true, false, false, false),
  'an approval on the phone': row(true, false, true, false),
  'a captcha': row(true, true, false, false),
}
const TABLE = (Object.keys(STEPS) as (keyof typeof STEPS)[]).flatMap(step => [true, false].flatMap(signOut => [false, true].map(totp => [step, signOut, totp] as const)))

describe.skipIf(!browserOk)('a step a person completes in the window', () => {
  it.each(TABLE)('%s, sign-out in the app: %s, code at hand: %s', async (step, signOut, totp) => {
    const status = await run(step, signOut, totp)
    if (process.env.PRINT_TABLE) process.stdout.write(`ROW|${step}|${signOut}|${totp}|${status}\n`)
    else expect(status).toBe(ON_MAIN[step][`${signOut}/${totp}`])
  })

  it.each([true, false])('a sign-out on the list of methods (in the app: %s)', async signOut => {
    const status = await run('a text-message code', signOut, true, true)
    if (process.env.PRINT_TABLE) process.stdout.write(`ROW|menu-signout|${signOut}|true|${status}\n`)
    else expect(status).toBe(signOut ? 'signed_in' : 'needs_user')
  })
})


describe.skipIf(!browserOk)('back on the code\'s own page', () => {
  // Its delivery is only in a description nothing shows: the page reads as no step at all.
  const QUIET = `<h1>2-Step Verification</h1><form method="post" action="/done"><label>Code <input name="code" autocomplete="one-time-code" aria-describedby="h"></label><button id="done">Verify</button></form><span id="h" style="display:none">We sent a text message with a code.</span>${MENU}`

  it('a person who takes their time there is still waited for', async () => {
    fixture(QUIET, true, false)
    person(7_000)
    vi.stubEnv('DISPLAY', ':fixture')
    humanWait.ms = 20_000
    expect((await browserLogin(item(true), { url: `${APP}/login`, show: true })).status).toBe('signed_in')
  })
})

describe.skipIf(!browserOk || main)('left on a list of methods', () => {
  it('one with a sign-out and no verification heading is never taken for the account', async () => {
    fixture(STEPS['a text-message code'], true, false, '<h1>Choose a method</h1><a id="back" href="/step">Text me a code</a><a href="/logout">Sign out</a>')
    vi.stubEnv('DISPLAY', ':fixture')
    humanWait.ms = 3_000
    expect((await browserLogin(item(true), { url: `${APP}/login`, show: true })).status).toBe('needs_user')
  })
})

describe.skipIf(!browserOk || main)('what the person is told', () => {
  it('a notification to the iPhone is named as a phone approval, headless and in the window', async () => {
    fixture(STEPS['an approval on the phone'], true, false)
    const quiet = await browserLogin(item(false), { url: `${APP}/login`, show: false })
    expect(quiet).toMatchObject({ status: 'needs_user', why: '2fa_step', intervention: 'phone_approval' })
    vi.restoreAllMocks()
    fixture(STEPS['an approval on the phone'], true, false)
    vi.stubEnv('DISPLAY', ':fixture')
    humanWait.ms = 3_000
    const seen: unknown[] = []
    const r = await browserLogin(item(false), { url: `${APP}/login`, show: true, progress: (_, step) => { seen.push(step) } })
    expect(seen).toContain('phone_approval')
    expect(r).toMatchObject({ status: 'needs_user', why: '2fa_step', intervention: 'phone_approval' })
  })

  it('left on the list of methods, the person is told to choose the code there', async () => {
    fixture(STEPS['a text-message code'], true, false)
    vi.stubEnv('DISPLAY', ':fixture')
    humanWait.ms = 3_000
    const words: unknown[] = []
    const r = await browserLogin(item(true), { url: `${APP}/login`, show: true, progress: (_, __, said) => { words.push(said) } })
    expect(r.note).toContain('choose the code by text message or email there')
    expect(words.join(' ')).toContain('choose the code by text message or email there')
  })
})
