// With a visible window the sign-in is exactly main's: a person is acting, so
// nothing here leaves a sent code, asks for a code mid sign-in or tries
// another way. Every case gives main's status, reason and intervention, and
// takes about as long. MAIN_BROWSER=1 with main's browser.ts at
// src/zz_browser_main.ts runs the same cases against it; PRINT_TABLE=1 prints
// each one with its duration. All pages are answered locally: no network.
import { afterEach, describe, expect, it, vi } from 'vitest'
import { chromium, type BrowserContext, type Page, type Route } from 'playwright-core'
import type { VaultItem } from '../src/extension.js'
import { browserAvailable } from './browserProbe.js'
import { loginItem } from './helpers.js'

const main = !!process.env.MAIN_BROWSER
const { browserLogin, fillHooks, humanWait } = await import(main ? '../src/zz_browser_main.js' as string : '../src/browser.js') as typeof import('../src/browser.js')
const browserOk = await browserAvailable()
const APP = 'https://app.example', GOOGLE = 'https://accounts.google.com'
const page = (body: string) => `<!doctype html><html><head><title>Fixture</title></head><body>${body}</body></html>`
const LOGIN = '<form method="post" action="/login"><input name="email" type="email" autocomplete="username"><input name="pw" type="password" autocomplete="current-password"><button>Sign in</button></form>'
const codeForm = (label: string, name: string, action = '/done') => `<form method="post" action="${action}"><label>${label} <input name="${name}" autocomplete="one-time-code"></label><button id="done">Verify</button></form>`
const MENU = '<a href="/methods">Try another way</a>'
const SMS = `<h1>2-Step Verification</h1><p>We sent a text message with a code to your phone.</p>${codeForm('SMS code', 'smsCode')}`
/** The step the site shows after the password, by what the person has to do. */
const STEPS = {
  'a text-message code': `${SMS}${MENU}`,
  'an emailed code': `<h1>Check your email</h1><p>We sent a code to your email.</p>${codeForm('Email code', 'code')}${MENU}`,
  'a passkey': `<h1>Use your passkey</h1><form method="post" action="/done"><button id="done">Use passkey</button></form>${MENU}`,
  'an approval on the phone': `<h1>2-Step Verification</h1><p>Google sent a notification to your iPhone. Tap Yes on the notification to continue.</p><form method="post" action="/done"><input type="hidden" name="x"><button id="done" aria-label="tapped on the phone">.</button></form>${MENU}`,
  'a captcha': `<h1>One more step</h1><p>Verify that you are human</p><form method="post" action="/done"><button id="done">I am human</button></form>`,
}
type Step = keyof typeof STEPS
/** A list of methods with no authenticator app, and the page a site shows before it sends the text. */
const METHODS = '<h1>2-Step Verification</h1><a id="back" href="/confirm">Text me a code</a>'
const CONFIRM = '<h1>Confirm your number</h1><p>We will text the number ending 12.</p><a id="back" href="/step">Send</a>'

type Site = { step: string; signOut?: boolean; methods?: string; provider?: boolean }

function fixture({ step, signOut = true, methods = METHODS, provider }: Site) {
  const launch = chromium.launch.bind(chromium)
  vi.spyOn(chromium, 'launch').mockImplementation(async opts => {
    const browser = await launch({ ...opts, headless: true })
    const newContext = browser.newContext.bind(browser)
    vi.spyOn(browser, 'newContext').mockImplementation(async o => {
      const context: BrowserContext = await newContext(o)
      await context.route('**/*', async (route: Route) => {
        const url = new URL(route.request().url()), method = route.request().method()
        const send = (body: string, cookie?: string) => route.fulfill({ contentType: 'text/html', body: page(body), ...(cookie ? { headers: { 'set-cookie': cookie } } : {}) })
        const go = (to: string, cookie?: string) => send(`<script>location.replace('${to}')</script>`, cookie)
        const home = () => send(`<h1>Dashboard</h1><p>Welcome back.</p>${signOut ? '<a href="/logout">Sign out</a>' : ''}`, 'session=ok; Path=/; Secure')
        if (url.origin === APP) {
          if (url.pathname === '/login' && method === 'GET') return send(provider ? `<a href="${APP}/to-google">Continue with Google</a>` : LOGIN)
          if (url.pathname === '/login') return send(step, 'half=1; Path=/; Secure')
          if (url.pathname === '/to-google') return go(`${GOOGLE}/signin`)
          if (url.pathname === '/step') return send(step)
          if (url.pathname === '/methods') return send(methods)
          if (url.pathname === '/confirm') return send(CONFIRM)
          if (url.pathname === '/done') return go('/home', 'session=ok; Path=/; Secure')
          if (url.pathname === '/home') return home()
        }
        if (url.origin === GOOGLE) {
          if (url.pathname === '/signin' && method === 'GET') return send('<form method="post"><input name="identifier" type="email" autocomplete="username"><input name="Passwd" type="password"><button>Next</button></form>')
          if (url.pathname === '/signin') return send(step)
          if (url.pathname === '/step') return send(step)
          if (url.pathname === '/methods') return send(methods)
          if (url.pathname === '/confirm') return send(CONFIRM)
          if (url.pathname === '/done') return go(`${APP}/home`)
        }
        await route.abort().catch(() => {})
      })
      return context
    })
    return browser
  })
}

/** The person: through the pages on the way back to their code (`#back`), then they do the step (`slowMs` on its page first). */
function person(first?: (pg: Page) => Promise<unknown>, slowMs = 0) {
  let turns = 0, since = 0
  fillHooks.whileWaiting = async (pg: Page) => {
    if (++turns < 3) return
    if (first) { const act = first; first = undefined; turns = 0; return void await act(pg).catch(() => {}) }
    if (await pg.locator('#back').count()) { turns = 0; return void await pg.click('#back').catch(() => {}) }
    if (!(await pg.locator('#done').count())) return
    since ||= Date.now()
    if (Date.now() - since < slowMs) return
    const field = pg.locator('input[autocomplete="one-time-code"]')
    if (await field.count()) await field.fill('123456').catch(() => {})
    await pg.click('#done').catch(() => {})
    turns = 0
  }
}

const item = (totp: boolean, over: Partial<VaultItem> = {}): VaultItem => loginItem({ title: 'App', urls: ['app.example'], totp: totp ? { secret: 'JBSWY3DPEHPK3PXP' } : null,
  fields: [{ id: 'username', label: 'Username', value: 'me@app.example' }, { id: 'password', label: 'Password', value: 'app-pass-1' }], ...over })
const google = () => [{ provider: 'google' as const, item: loginItem({ title: 'Google', urls: ['accounts.google.com'], totp: null,
  fields: [{ id: 'username', label: 'Username', value: 'me@gmail.com' }, { id: 'password', label: 'Password', value: 'google-pass-1' }] }) }]

type Case = { site: Site; totp?: boolean; opts?: Parameters<typeof browserLogin>[1]; item?: VaultItem; first?: (pg: Page) => Promise<unknown>; slowMs?: number }
const CASES: Record<string, Case> = {
  ...Object.fromEntries((Object.keys(STEPS) as Step[]).flatMap(step => [true, false].flatMap(signOut => [false, true].map(totp =>
    [`${step}, sign-out in the app ${signOut}, code at hand ${totp}`, { site: { step: STEPS[step], signOut }, totp }])))),
  // The person goes through the list of methods and an interstitial page to the code.
  'through a list of methods and a "Send" page': { site: { step: STEPS['a text-message code'] }, totp: true, first: pg => pg.goto(`${APP}/methods`) },
  'through a list of methods with a sign-out on it': { site: { step: STEPS['a text-message code'], methods: `${METHODS}<a href="/logout">Sign out</a>` }, totp: true, first: pg => pg.goto(`${APP}/methods`) },
  'at the provider, a text-message code': { site: { step: STEPS['a text-message code'], provider: true }, totp: true, opts: { sso: google() }, item: item(true, { fields: [] }) },
  'at the provider, through a list and a "Send" page': { site: { step: STEPS['a text-message code'], provider: true }, totp: true, opts: { sso: google() }, item: item(true, { fields: [] }), first: pg => pg.goto(`${GOOGLE}/methods`) },
  // Never leaving the code's page, and slow to type there.
  'slow to type, code at hand': { site: { step: STEPS['a text-message code'] }, totp: true, slowMs: 7_000 },
  'at the provider, slow to type, code at hand': { site: { step: STEPS['a text-message code'], provider: true }, totp: true, opts: { sso: google() }, item: item(true, { fields: [] }), slowMs: 7_000 },
  // The same, slow to type once back on the code.
  'back from the list, slow to type': { site: { step: STEPS['a text-message code'] }, totp: true, first: pg => pg.goto(`${APP}/methods`), slowMs: 7_000 },
  'at the provider, back from the list, slow to type': { site: { step: STEPS['a text-message code'], provider: true }, totp: true, opts: { sso: google() }, item: item(true, { fields: [] }), first: pg => pg.goto(`${GOOGLE}/methods`), slowMs: 7_000 },
  // A passkey with the app's option beside it, and no code in this copy: the person uses the passkey.
  'a passkey completed, the app also offered': { site: { step: `<h1>Use your passkey</h1><form method="post" action="/done"><button id="done">Use passkey</button></form><a href="/methods">Use your authenticator app</a>` },
    opts: { needTotp: async () => null } },
  // The same, completed while a code would be waited for (were it asked).
  'a passkey completed while the code is waited for': { site: { step: `<h1>Use your passkey</h1><form method="post" action="/done"><button id="done">Use passkey</button></form><a href="/methods">Use your authenticator app</a>` },
    opts: { needTotp: async () => { await shown!.click('#done'); await shown!.waitForTimeout(1_500); return null } } },
  'a code asked for the app, no copy of it': { site: { step: `<h1>Two-factor authentication</h1>${codeForm('Authenticator app code', 'totp')}` }, opts: { needTotp: async () => null } },
}

let shown: Page | undefined
async function run(c: Case) {
  fixture(c.site)
  person(c.first, c.slowMs)
  vi.stubEnv('DISPLAY', ':fixture')
  humanWait.ms = c.slowMs ? 25_000 : 9_000
  // The page, for a person who acts while OTPilot waits for something else.
  fillHooks.beforeRead = async pg => { shown = pg }
  const started = Date.now()
  const r = await browserLogin(c.item ?? item(!!c.totp), { url: `${APP}/login`, show: true, ...c.opts })
  // The phone approval is only a name: main answers the same page under another.
  const named = r.intervention === 'phone_approval'
  return { result: [r.status, named ? 'phone' : r.why ?? '-', named ? 'phone' : r.intervention ?? '-'].join(' '), ms: Date.now() - started }
}

// How long each one took, against main's.
const took = new Map<string, number>()
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); fillHooks.whileWaiting = undefined; fillHooks.beforeRead = undefined })

// What main answers, as printed by this file with MAIN_BROWSER=1 PRINT_TABLE=1.
const ON_MAIN: Record<string, string> = {
  'a text-message code, sign-out in the app true, code at hand false': 'signed_in - -',
  'a text-message code, sign-out in the app true, code at hand true': 'signed_in - -',
  'a text-message code, sign-out in the app false, code at hand false': 'needs_user code_sent sms',
  'a text-message code, sign-out in the app false, code at hand true': 'needs_user code_sent sms',
  'an emailed code, sign-out in the app true, code at hand false': 'signed_in - -',
  'an emailed code, sign-out in the app true, code at hand true': 'signed_in - -',
  'an emailed code, sign-out in the app false, code at hand false': 'needs_user code_sent email',
  'an emailed code, sign-out in the app false, code at hand true': 'needs_user code_sent email',
  'a passkey, sign-out in the app true, code at hand false': 'signed_in - -',
  'a passkey, sign-out in the app true, code at hand true': 'needs_user 2fa_step passkey',
  'a passkey, sign-out in the app false, code at hand false': 'needs_user 2fa_step passkey',
  'a passkey, sign-out in the app false, code at hand true': 'needs_user 2fa_step passkey',
  'an approval on the phone, sign-out in the app true, code at hand false': 'signed_in - -',
  'an approval on the phone, sign-out in the app true, code at hand true': 'needs_user 2fa_step -',
  'an approval on the phone, sign-out in the app false, code at hand false': 'signed_in - -',
  'an approval on the phone, sign-out in the app false, code at hand true': 'needs_user 2fa_step -',
  'a captcha, sign-out in the app true, code at hand false': 'signed_in - -',
  'a captcha, sign-out in the app true, code at hand true': 'signed_in - -',
  'a captcha, sign-out in the app false, code at hand false': 'needs_user bot_check captcha',
  'a captcha, sign-out in the app false, code at hand true': 'needs_user bot_check captcha',
  'through a list of methods and a "Send" page': 'signed_in - -',
  'through a list of methods with a sign-out on it': 'signed_in - -',
  'at the provider, a text-message code': 'signed_in - -',
  'at the provider, through a list and a "Send" page': 'needs_user code_sent sms',
  'slow to type, code at hand': 'signed_in - -',
  'at the provider, slow to type, code at hand': 'signed_in - -',
  'back from the list, slow to type': 'needs_user code_sent sms',
  'at the provider, back from the list, slow to type': 'needs_user code_sent sms',
  'a passkey completed, the app also offered': 'signed_in - -',
  'a passkey completed while the code is waited for': 'signed_in - -',
  'a code asked for the app, no copy of it': 'signed_in - -',
}

// And how long main takes (ms).
const MS_ON_MAIN: Record<string, number> = {
  'a text-message code, sign-out in the app true, code at hand false': 3853,
  'a text-message code, sign-out in the app true, code at hand true': 3815,
  'a text-message code, sign-out in the app false, code at hand false': 8312,
  'a text-message code, sign-out in the app false, code at hand true': 8303,
  'an emailed code, sign-out in the app true, code at hand false': 3801,
  'an emailed code, sign-out in the app true, code at hand true': 3805,
  'an emailed code, sign-out in the app false, code at hand false': 8342,
  'an emailed code, sign-out in the app false, code at hand true': 8333,
  'a passkey, sign-out in the app true, code at hand false': 3779,
  'a passkey, sign-out in the app true, code at hand true': 13425,
  'a passkey, sign-out in the app false, code at hand false': 8369,
  'a passkey, sign-out in the app false, code at hand true': 13568,
  'an approval on the phone, sign-out in the app true, code at hand false': 3778,
  'an approval on the phone, sign-out in the app true, code at hand true': 16576,
  'an approval on the phone, sign-out in the app false, code at hand false': 3688,
  'an approval on the phone, sign-out in the app false, code at hand true': 16577,
  'a captcha, sign-out in the app true, code at hand false': 3811,
  'a captcha, sign-out in the app true, code at hand true': 3826,
  'a captcha, sign-out in the app false, code at hand false': 8248,
  'a captcha, sign-out in the app false, code at hand true': 8269,
  'through a list of methods and a "Send" page': 7715,
  'through a list of methods with a sign-out on it': 7804,
  'at the provider, a text-message code': 12601,
  'at the provider, through a list and a "Send" page': 12466,
  'slow to type, code at hand': 10975,
  'at the provider, slow to type, code at hand': 19754,
  'back from the list, slow to type': 8214,
  'at the provider, back from the list, slow to type': 12301,
  'a passkey completed, the app also offered': 3664,
  'a passkey completed while the code is waited for': 3665,
  'a code asked for the app, no copy of it': 3649,
}

describe.skipIf(!browserOk)('with a visible window the sign-in is main\'s', () => {
  it.each(Object.keys(CASES))('%s', async name => {
    const { result, ms } = await run(CASES[name])
    took.set(name, ms)
    if (process.env.PRINT_TABLE) process.stdout.write(`ROW|${name}|${result}|${ms}\n`)
    else expect(result).toBe(ON_MAIN[name])
  })

  // After the cases above. The machine's own speed (the median difference) is taken out.
  it.skipIf(!!process.env.PRINT_TABLE)('each takes about as long as on main (within 2 s)', () => {
    const apart = [...took].map(([name, ms]) => [name, ms - MS_ON_MAIN[name]] as const)
    const median = [...apart.map(a => a[1])].sort((a, b) => a - b)[Math.floor(apart.length / 2)]
    expect(apart.filter(([, d]) => Math.abs(d - median) > 2_000)).toEqual([])
  })
})

describe.skipIf(!browserOk || main)('with a window, nothing is asked for mid sign-in', () => {
  it('a code this copy lacks', async () => {
    const needTotp = vi.fn(async () => null)
    const { result } = await run({ site: { step: `<h1>Two-factor authentication</h1>${codeForm('Authenticator app code', 'totp')}` }, opts: { needTotp } })
    expect(needTotp).not.toHaveBeenCalled()
    expect(result.split(' ')[0]).toBe('signed_in')
  })
})
