// `browser_login`: OTPilot signs in itself, in its own browser (the system's
// Chrome through Playwright, else Playwright's Chromium), and hands the agent
// the signed-in session (a Playwright storageState file) — never the
// username, password or 2FA code. Every fill happens only on a page the
// account's saved sites cover (Vault.loginCoversHost, as in the extension), so
// a redirect or an injected link can't send the credentials anywhere else.
import { accessSync, chmodSync, constants, mkdirSync, writeFileSync } from 'node:fs'
import { noteSecrets } from './secrets.js'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Browser, Page, Locator } from 'playwright-core'
import { Vault, generateTOTP, type VaultItem } from './extension.js'

export type LoginResult = {
  status: 'signed_in' | 'needs_user'
  url: string
  title: string
  storageState?: string
  note?: string
  /** Stopped by a bot check before anything was sent: a visible window may get through. */
  blocked?: boolean
  /** The 2FA codes it sent (for the caller to scrub from what it returns; never shown). */
  sent?: string[]
  /** The site asked for a 2FA code this account's copy doesn't hold: the caller asks the user for it. */
  needs?: '2fa'
  /** Why it didn't finish (never a value): reported with the use, so a failing site can be told apart. */
  why?: LoginWhy
}

export type LoginWhy = 'no_answer' | 'no_form' | 'bot_check' | '2fa_step' | 'no_2fa_code' | 'password_not_allowed' | 'still_asking' | 'window_closed' | 'sso_step' | 'code_sent' | 'recovery_code_required' | 'limited' | 'wrong_password' | 'site_error'


/** A page address without its query or fragment: a form sent with GET puts the password or code there. */
export const bare = (url: string) => { try { const u = new URL(url); return `${u.origin}${u.pathname}` } catch { return url } }

const USER = [
  'input[autocomplete~="username"]',
  'input[type="email"]',
  'input[name*="user" i]:not([type="hidden"]):not([type="password"])',
  'input[name*="login" i]:not([type="hidden"]):not([type="password"])',
  'input[name*="email" i]:not([type="hidden"])',
  'input[id*="user" i]:not([type="hidden"]):not([type="password"])',
  'input[id*="email" i]:not([type="hidden"])',
].join(', ')
const PASSWORD = 'input[type="password"]:not([autocomplete="new-password"])'
const OTP = [
  'input[autocomplete~="one-time-code"]',
  'input[name*="otp" i]', 'input[id*="otp" i]',
  'input[name*="totp" i]', 'input[name*="2fa" i]', 'input[name*="mfa" i]',
  'input[name*="code" i]:not([type="hidden"])', 'input[id*="code" i]:not([type="hidden"])',
  'input[inputmode="numeric"][maxlength="6"]',
].join(', ')

async function firstVisible(page: Page, selector: string): Promise<Locator | null> {
  const all = page.locator(selector)
  const n = Math.min(await all.count(), 10)
  for (let i = 0; i < n; i++) {
    const el = all.nth(i)
    // Not inside an inert subtree either (X keeps a hidden, inert password
    // field before the real one): Playwright can't type there.
    if (await el.isVisible().catch(() => false) && await el.isEditable({ timeout: 2000 }).catch(() => false)
      && !(await el.evaluate(e => !!e.closest('[inert]')).catch(() => true))) return el
  }
  return null
}

function recoveryNote(url: string): string {
  const manual = 'This site asks for a recovery code, not an authenticator code. Ask the user to enter it directly in a visible browser (show_browser: true), never in chat.'
  if (new URL(url).origin !== NPM_RECOVERY_ORIGIN) return manual
  return 'npm wants a recovery code, not a 6-digit authenticator code. In OTPilot, open the npm login in Vault → Edit → Custom fields → + Recovery code, add one unused code per field, and Save. Then, only if the user explicitly wants to use a code, call browser_login with request_npm_recovery: true and have them choose a code in Agents → Requests → Allow once. Do not retry automatically or ask for a code in chat.'
}
const SENT_CODE_NOTE = 'The site sent a one-time sign-in code by email or text message. Ask the user to enter it directly in a visible browser (show_browser: true); do not save it in the vault or ask them to paste it into chat.'

// A recovery code is not an authenticator code. Match the field itself, not
// help links such as "Use a recovery code instead" beside a normal TOTP form.
export const NPM_RECOVERY_ORIGIN = 'https://www.npmjs.com'

async function recoveryField(page: Page): Promise<Locator | null> {
  const fields = page.locator('input:not([type="hidden"])').and(
    page.getByLabel(/^(?!.*(?:\b(?:authenticator|authentication|app|2fa|totp|security)\s+code\b.*\bor\b.*\b(?:recovery|backup)\s+code\b|\b(?:recovery|backup)\s+code\b.*\bor\b.*\b(?:authenticator|authentication|app|2fa|totp|security)\s+code\b)).*\b(?:recovery|backup)\s+code\b/i)
      .or(page.getByPlaceholder(/^\s*(?:recovery|backup)\s+code\s*$/i)).or(page.locator(
      'input[name="recoveryCode" i], input[name="recovery_code" i], input[name="recovery-code" i], input[name="backup_code" i]',
    )),
  )
  for (const field of (await fields.all()).slice(0, 10)) {
    if (await field.isVisible().catch(() => false) && await field.isEditable({ timeout: 500 }).catch(() => false)
      && !(await field.evaluate(e => !!e.closest('[inert]')).catch(() => true))) return field
  }
  return null
}

async function npmSessionConfirmed(page: Page): Promise<boolean> {
  const url = new URL(page.url())
  if (url.origin !== NPM_RECOVERY_ORIGIN || /^\/(login|signup|forgot|reset|error)(?:\/|$)/i.test(url.pathname)) return false
  return (await page.locator('a[href="/logout"], form[action="/logout"]').count()) > 0
}

async function manualRecoveryConfirmed(page: Page): Promise<boolean> {
  // The field disappearing alone could be a rejection or an error page.
  const logout = /^(log[ -]?out|sign[ -]?out)$/i
  return (await page.getByRole('link', { name: logout }).first().isVisible())
    || (await page.getByRole('button', { name: logout }).first().isVisible())
}

/**
 * The 2FA code field: one that says so (autocomplete, name), or, on a page
 * that is a 2FA step (challenge()), its only numeric field showing (Google's
 * `<input type="tel" name="Pin">`). Never a lone number field elsewhere (a
 * bank's PIN on its sign-in page).
 */
async function codeField(page: Page): Promise<Locator | null> {
  const named = await firstVisible(page, OTP)
  if (named) return named
  const numeric = page.locator('input[type="tel"], input[inputmode="numeric"]')
  const shown: Locator[] = []
  for (let i = 0; i < Math.min(await numeric.count(), 5); i++) {
    const el = numeric.nth(i)
    if (await el.isVisible().catch(() => false) && await el.isEditable({ timeout: 1000 }).catch(() => false)) shown.push(el)
  }
  return shown.length === 1 && (await challenge(page)) ? shown[0] : null
}

async function launch(headless: boolean): Promise<Browser> {
  const { chromium } = await import('playwright-core')
  const tries = [
    () => chromium.launch({ channel: 'chrome', headless }),
    () => chromium.launch({ channel: 'msedge', headless }),
    () => chromium.launch({ headless }),
  ]
  let failure: 'missing system dependencies' | 'sandbox or permissions' | 'other launch failure' | undefined
  for (const t of tries) {
    try { return await t() } catch (e) {
      const message = e instanceof Error ? e.message : ''
      // Only treat explicit Playwright installation errors as absent. The
      // bundled browser being absent must not hide a failure in Chrome/Edge.
      if (/^browserType\.launch: (?:Executable doesn't exist at |Chromium distribution '(?:chrome|msedge)' is not found at )/.test(message)) continue
      const kind = /missing dependencies|error while loading shared libraries|host system is missing/i.test(message)
        ? 'missing system dependencies' : /sandbox|permission denied/i.test(message) ? 'sandbox or permissions' : 'other launch failure'
      if (!failure || failure === 'other launch failure') failure = kind
    }
  }
  if (failure) throw new Error(`browserType.launch: A browser could not start (${failure}). Try opening Chrome manually and check this machine's browser setup.`)
  throw new Error('No browser to sign in with: install Google Chrome, or run "npx playwright install chromium".')
}

const settle = (page: Page) => page.waitForLoadState('networkidle', { timeout: 10_000 }).catch(() => {})

/** How long a submit may wait for the page to move on, and how much longer while the page is still busy. */
export const submitWait = { ms: 20_000, busyMs: 60_000 }

/**
 * Whether the page is still working on a submit: a request of the page's
 * own (fetch / XHR) not answered yet, or the page saying so (`aria-busy`, a
 * submit button disabled meanwhile). A site waking up (a backend scaled to
 * zero) can take more than 20 s on its first sign-in.
 */
async function busy(page: Page, pending: () => number): Promise<boolean> {
  if (pending() > 0) return true
  // Only what shows: a hidden form's disabled button (a sign-up tab) says nothing.
  return page.evaluate(() => [...document.querySelectorAll('[aria-busy="true"], button[type="submit"][disabled], input[type="submit"][disabled], form button:not([type])[disabled]')]
    .some(el => (el as HTMLElement).getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden')).catch(() => false)
}

/**
 * After a submit, waits (up to `ms`) for the page to move on: a new document,
 * another URL, the submitted field gone or emptied, or the `next` step's field
 * showing on the same page (a password field revealed under the email). A sign-in can take a
 * while after the network goes quiet (a spinner, a slow API), and resubmitting
 * a password while it's still checking is how accounts get locked. After a
 * submit (`after` given: the page's requests still waiting), while the page is
 * still busy with it (busy()) it waits on, up to `submitWait.busyMs`; `slow`
 * is set only when it gave up with the page still busy at that limit. Without
 * `after` (typeCode's short looks before an Enter) it never waits longer.
 */
async function moveOn(page: Page, field: Locator, next: string | null, ms = submitWait.ms, after?: { pending: () => number; out: { slow?: boolean } }): Promise<boolean> {
  const url = page.url()
  await page.evaluate(() => { (window as unknown as { __otpilot?: boolean }).__otpilot = true }).catch(() => {})
  const started = Date.now()
  let deadline = started + ms
  if (after) after.out.slow = false
  for (;;) {
    if (Date.now() >= deadline) {
      // Past the usual wait: on only while the page still works on it.
      const working = !!after && (await busy(page, after.pending))
      if (working && Date.now() - started < submitWait.busyMs) deadline = Date.now() + 400
      else { if (after) after.out.slow = working; break }
    }
    await page.waitForTimeout(400)
    if (page.url() !== url) return true
    const sameDoc = await page.evaluate(() => (window as unknown as { __otpilot?: boolean }).__otpilot === true).catch(() => false)
    if (!sameDoc) {
      // A navigation under way: wait for the new page (and the cookies its
      // response sets) before anyone looks at it or saves the session.
      await page.waitForLoadState('load', { timeout: 15_000 }).catch(() => {})
      return true
    }
    if (!(await field.isVisible().catch(() => false))) return true
    if (!(await field.inputValue({ timeout: 2000 }).catch(() => ''))) return true
    if (next && (await firstVisible(page, next))) return true
  }
  return false
}

/**
 * Types a 2FA code key by key, as a person does: pages react to keystrokes
 * (moving to the next box, submitting on the last digit) and some ignore a
 * pasted value. One box per digit gets each digit in its own box, whether or
 * not the page moves the focus; Enter only goes in if nothing happened.
 */
async function typeCode(page: Page, field: Locator, code: string, navigations: () => number) {
  const before = navigations()
  // The boxes from this one on, in page order, only the ones showing (the
  // same list the digits go into).
  const boxes = await field.evaluate(el => {
    const all = [...document.querySelectorAll('input[maxlength="1"]')]
    const shown = (b: Element) => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(b).visibility !== 'hidden' }
    if ((el as HTMLInputElement).maxLength !== 1) return null
    return all.map((b, i) => [b, i] as const).filter(([b]) => shown(b)).map(([, i]) => i).filter(i => i >= all.indexOf(el))
  }).catch(() => null)
  if (boxes && boxes.length >= code.length) {
    const all = page.locator('input[maxlength="1"]')
    for (let i = 0; i < code.length; i++) {
      const box = all.nth(boxes[i])
      if (!(await box.evaluate(el => el === document.activeElement).catch(() => false))) await box.focus().catch(() => {})
      await page.keyboard.type(code[i], { delay: 60 })
    }
  } else {
    await field.fill('')
    await field.pressSequentially(code, { delay: 60 })
  }
  // Enter only if the page didn't take the code on the last digit (a field
  // gone, a new page): never a second submit.
  // Enter only if, after a moment, the page neither sent the code itself (a
  // navigation started — it may take a while to answer) nor moved on: never
  // the same code twice.
  const until = Date.now() + 2000
  while (Date.now() < until) {
    if (navigations() > before) return
    if (await moveOn(page, field, null, 200)) return
  }
  if (navigations() > before) return
  await page.keyboard.press('Enter').catch(() => {})
}

/** A bot check (Cloudflare, reCAPTCHA, hCaptcha…) standing in front of the page. */
const botCheck = (page: Page) => page.evaluate(() =>
  /just a moment|attention required|verify you are human|security (verification|check)|are you a robot/i.test(`${document.title} ${(document.body?.innerText || '').slice(0, 3000)}`)
  // Only a check that shows: a solved or invisible captcha frame left in the page isn't one.
  || [...document.querySelectorAll('iframe[src*="challenges.cloudflare.com"], iframe[src*="recaptcha"], iframe[src*="hcaptcha"], #challenge-form, #challenge-stage')]
    .filter(el => !/size=invisible/.test(el.getAttribute('src') || '')) // reCAPTCHA v3's badge
    .some(el => { const r = el.getBoundingClientRect(); return r.width > 30 && r.height > 30 && getComputedStyle(el).visibility !== 'hidden' }),
).catch(() => false)

/**
 * A Cloudflare Turnstile (or similar) check inside the sign-in form, not
 * solved: its widget may be invisible or in a closed shadow root, but its
 * response field is in the page, empty until the check passes. A submit then
 * waits forever, which isn't a site waking up.
 */
export const unsolvedCheck = (page: Page) => page.evaluate(() => {
  // Only the sign-in form's own check (the form holding the password field):
  // a sign-up form's unused captcha beside it says nothing about this sign-in.
  const pass = document.querySelector('input[type="password"]')
  const scope: ParentNode = pass?.closest('form') || document
  return [...scope.querySelectorAll('input[name="cf-turnstile-response"], input[name="cf_challenge_response"], input[name*="turnstile" i], textarea[name="g-recaptcha-response"], textarea[name="h-captcha-response"]')]
    .some(el => !(el as HTMLInputElement).value)
}).catch(() => false)

/**
 * What to suggest when a site blocks automated sign-in: its API, with a key
 * the user keeps in OTPilot (Cloudflare's dashboard never lets a browser
 * OTPilot drives through Turnstile; its API and CLI take a token).
 */
export const API_HINT = 'If this service has an API or a CLI (Cloudflare: an API token with cf or wrangler; GitHub: a token with gh), ask the user to save an API token in OTPilot and allow it to you, then use run with it (e.g. { "CLOUDFLARE_API_TOKEN": "Cloudflare API/API key" }) instead of signing in.'

/**
 * A second step after the password: the address (/two-factor, /mfa, /webauthn…)
 * or the page's title and headings say so. Never the whole text: a signed-in
 * page may mention 2FA in its settings.
 */
const CHALLENGE_PATH = /(^|[/_.-])(two[-_]?factor|2fa|mfa|otp|totp|webauthn|passkeys?|challenge|second[-_]?factor|verify|verification)([/_.-]|$)/i
const CHALLENGE_TEXT = /two[- ]factor|2-step|two[- ]step|2fa|multi[- ]factor|verify (it'?s|that it'?s|your identity)|authentication code|verification code|passkey|security key|authenticator/i
export const challenge = (page: Page) => page.evaluate(([path, text]) => {
  if (new RegExp(path, 'i').test(location.pathname)) return true
  const heads = [...document.querySelectorAll('h1, h2, legend, [role=heading]')].map(h => (h as HTMLElement).innerText || '').join(' ')
  return new RegExp(text, 'i').test(`${document.title} ${heads}`)
}, [CHALLENGE_PATH.source, CHALLENGE_TEXT.source]).catch(() => false)

/**
 * A 2FA step that shows another method first (a passkey, a security key, a
 * prompt on a phone: GitHub, Google, Microsoft) usually links to the
 * authenticator app's code: "Use your authenticator app", or under "More
 * options" / "Try another way". Never an SMS, an email or a recovery code.
 */
const APP_OPTION = /authenticator|authentication app|verification app|code from (an?|your|the) app|use (a|an|your) (verification|one-time|security) code|\btotp\b/i
const NOT_APP = /\bsms\b|text message|\btext\b|phone call|\bcall\b|e-?mail|backup|recovery|security key|passkey|push|approve|notification|prompt/i
const MORE_OPTIONS = /more options|other options|another (way|method|option)|different (way|method|option)|other ways|sign in another way|having (trouble|problems)|can.?t use|try another|use something else|switch method/i

/** Clicks the shortest visible control whose text matches `re` (and not `not`); whether it found one. */
async function clickOption(page: Page, re: RegExp, not: RegExp | null): Promise<boolean> {
  const found = await page.evaluate(([src, notSrc]) => {
    document.querySelectorAll('[data-otpilot-pick]').forEach(el => el.removeAttribute('data-otpilot-pick'))
    const want = new RegExp(src, 'i')
    const skip = notSrc ? new RegExp(notSrc, 'i') : null
    const shown = (el: Element) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden' }
    const all = [...document.querySelectorAll('a, button, summary, [role=button], [role=link], [role=menuitem], [role=option], [role=radio], [role=tab], li[tabindex], div[tabindex]')]
      .map(el => [el, ((el as HTMLElement).innerText || el.getAttribute('aria-label') || '').trim()] as const)
      .filter(([el, t]) => t && t.length <= 140 && want.test(t) && !(skip && skip.test(t)) && shown(el))
      .sort((a, b) => a[1].length - b[1].length)
    if (!all.length) return false
    all[0][0].setAttribute('data-otpilot-pick', '')
    return true
  }, [re.source, not?.source ?? null] as const).catch(() => false)
  if (!found) return false
  return page.locator('[data-otpilot-pick]').first().click({ timeout: 5000 }).then(() => true, () => false)
}

/**
 * On a 2FA step that shows no code field: switches to the authenticator
 * app's code, opening the other methods first when they're folded away.
 * Whether it clicked the app's option.
 */
async function switchToApp(page: Page): Promise<boolean> {
  if (await clickOption(page, APP_OPTION, NOT_APP)) return true
  if (!(await clickOption(page, MORE_OPTIONS, null))) return false
  await page.waitForTimeout(800)
  await settle(page)
  return clickOption(page, APP_OPTION, NOT_APP)
}

/**
 * A code field whose page says the code was sent somewhere (an email, a text
 * message): not the authenticator app's, so the 2FA code never goes in it.
 * Read from what the page shows near the field (headings, labels, the text
 * around it), the way a person reads it.
 */
const CODE_SENT = /(we('ve| have)?|just) (sent|e-?mailed|texted)|(code|link) (was |has been )?(sent|e-?mailed|texted)|check your (e-?mail|inbox|phone|messages)|sent (a|an|the|your) [^.\n]{0,40}(code|link)|enter the code (we|that was) sent|code (sent )?to (your )?(e-?mail|inbox|phone)|in your (e-?mail|inbox)/i
const APP_CODE = /authenticator|authentication app|verification app|code from (an?|your|the) app|\btotp\b/i
export const codeSentElsewhere = (page: Page) => page.evaluate(([sent, app]) => {
  const text = `${document.title}\n${(document.body?.innerText || '').slice(0, 4000)}`
  return new RegExp(sent, 'i').test(text) && !new RegExp(app, 'i').test(text)
}, [CODE_SENT.source, APP_CODE.source]).catch(() => false)

/**
 * What a sign-in page says went wrong, read from its text: sign-ins limited
 * for a while (too many attempts: retrying makes it worse), or credentials
 * the site rejected. Only when OTPilot submitted something.
 */
const LIMITED = /temporarily (limited|locked|blocked|disabled)|too many (attempts|tries|requests|sign-?in|log-?in|failed)|try again (later|in \d+)|rate.?limit|unusual activity|suspicious activity|account (is |has been )?(temporarily )?locked/i
const WRONG = /(incorrect|wrong|invalid) (password|credentials|username|email|login|e-?mail address)|(password|username|credentials|email) (is |was |are )?(incorrect|wrong|invalid)|(password|credentials) (doesn'?t|don'?t|did not|do not) match|couldn'?t find your (account|google account)|no account (found|with)/i
export const siteSays = (page: Page) => page.evaluate(([limited, wrong]) => {
  const text = `${document.title}\n${(document.body?.innerText || '').slice(0, 5000)}`
  return new RegExp(limited, 'i').test(text) ? 'limited' : new RegExp(wrong, 'i').test(text) ? 'wrong_password' : null
}, [LIMITED.source, WRONG.source]).catch(() => null)

/**
 * A sign-in page that hides its password form behind a choice: "Continue with
 * email", "Use password instead", "Sign in with password". Never a code or a
 * link sent by email or SMS, a passkey, another provider, or signing up.
 */
const PASSWORD_WAY = /(continue|sign ?in|log ?in) with (your )?(e-?mail|password|username)|use (a |your )?password|(sign ?in|log ?in) with (a )?password|password instead|e-?mail (and|&) password|^(e-?mail|password|username)$/i
const NOT_PASSWORD_WAY = /code|link|magic|passkey|security key|sms|phone|text|google|github|apple|microsoft|facebook|twitter|x|gitlab|bitbucket|sso|saml|single sign|sign ?up|register|create|join|reset|forgot/i

/** A home page's link to its sign-in ("Log in", "Sign in"): never "Sign up". */
const LOGIN_LINK = /^(log ?in|sign ?in|login|signin|log ?in to [^\n]{1,30}|sign ?in to [^\n]{1,30})$/i

/**
 * Sign-in providers a grant may allow ("Sign in with Google"), and where they sign in. A button is
 * matched by its label: "Continue with Google" and the bare name, and the labels SSO gateways use
 * for a workspace login (Cloudflare Access: "Google Workspace ・ GSuite"; "GitHub Enterprise").
 */
export const SSO_PROVIDERS = {
  google: { name: 'Google', hosts: ['accounts.google.com'], cookies: /(^|\.)google\.[a-z.]+$|(^|\.)youtube\.com$|(^|\.)gstatic\.com$/, button: /(continue|sign ?in|log ?in|sign ?up) (with|using|via) google( workspace)?\b|^google( workspace)?( ?[・·•|–—-] ?g ?suite)?$|^g ?suite$/i },
  github: { name: 'GitHub', hosts: ['github.com'], cookies: /(^|\.)github\.com$/, button: /(continue|sign ?in|log ?in|sign ?up) (with|using|via) github( enterprise)?\b|^github( enterprise)?$/i },
} as const
export type SsoProvider = keyof typeof SSO_PROVIDERS
export type SsoAccount = { provider: SsoProvider; item: VaultItem }

/** No folder the session can be saved in (reported for support: not one of OTPilot's answers). */
export class NoSessionDir extends Error {
  name = 'NoSessionDir'
}

/**
 * Where browser_login saves sessions: `.otpilot/` in the folder the agent
 * works in, else (an app that starts the MCP somewhere it can't write, like a
 * desktop app's install folder or C:\Windows\System32) `~/.otpilot/sessions`.
 * Checked before signing in, so a sign-in never ends with nowhere to put it.
 */
export function sessionDir(cwd = process.cwd(), home = homedir()): string {
  for (const dir of [join(cwd, '.otpilot'), join(home, '.otpilot', 'sessions')]) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      accessSync(dir, constants.W_OK)
      return resolve(dir)
    } catch { /* not here: the next one */ }
  }
  throw new NoSessionDir(`Nowhere to save the signed-in session: neither the working folder nor the home folder can be written.`)
}

/** Steps (never values) to stderr with OTPILOT_DEBUG=1, for a sign-in that misbehaves. */
const debug = (m: string) => { if (process.env.OTPILOT_DEBUG) process.stderr.write(`[otpilot] ${new Date().toISOString().slice(11, 23)} ${m}\n`) }

/** Whether this machine can show a window (a VPS usually can't). */
const canShow = () => process.platform !== 'linux' || !!(process.env.DISPLAY || process.env.WAYLAND_DISPLAY)

/** How long a visible window waits for the person to clear a bot check. */
const HUMAN_MS = 120_000

/**
 * Signs in to `item`'s site and saves the session under `outDir`. Headless
 * first; a site behind a bot check (which headless browsers rarely pass) is
 * retried once in a visible window — only if nothing was sent yet — where a
 * real Chrome often passes on its own and the person can clear a captcha.
 * `show`: true = visible from the start, false = never.
 */
type BrowserOptions = { url?: string; outDir: string; show?: boolean | 'auto'; sso?: SsoAccount[]; npmRecovery?: () => Promise<string | null> }

export async function browserLogin(item: VaultItem, opts: BrowserOptions): Promise<LoginResult> {
  const show = opts.show ?? 'auto'
  if (show === true) return attempt(item, opts, false)
  const r = await attempt(item, opts, true)
  if (!r.blocked || show === false) return r
  if (!canShow()) return { ...r, note: `${r.note} This machine has no display to open a window on: ask the user to sign in.` }
  return attempt(item, opts, false)
}

async function attempt(item: VaultItem, opts: BrowserOptions, headless: boolean): Promise<LoginResult> {
  let requestedRecovery = false
  const canRequestRecovery = (page: Page) => !!opts.npmRecovery && !requestedRecovery && new URL(page.url()).origin === NPM_RECOVERY_ORIGIN
  // After a submit: in a visible window a bot check showing up then is the
  // person's to clear, so it waits for them (never submitting again).
  // One deadline for all the waiting on the person, wherever it starts.
  let humanUntil = 0
  const humanLeft = () => (humanUntil ||= Date.now() + HUMAN_MS) - Date.now()
  // Main-frame navigations still waiting for their response: a submit's
  // response is what sets the session cookie, so nothing is looked at or
  // saved while one is under way.
  let navs = 0
  let navsStarted = 0
  // The page's own requests (fetch / XHR) still waiting: a sign-in answered
  // by an API, not a navigation, is under way while one is.
  const calls = new Set<import('playwright-core').Request>()
  // The last submit gave up while the site was still working on it.
  const wait: { slow?: boolean } = {}
  const settled = async (page: Page) => {
    const until = Date.now() + 20_000
    while (navs > 0 && Date.now() < until) await page.waitForTimeout(100)
    await page.waitForLoadState('load', { timeout: 10_000 }).catch(() => {})
  }
  const submitted = async (page: Page, field: Locator, next: string | null) => {
    const sub = { pending: () => calls.size, out: wait }
    const moved = (await moveOn(page, field, next, submitWait.ms, sub)) || (!headless && (await botCheck(page)) && (await moveOn(page, field, next, Math.max(0, humanLeft()), sub)))
    await settled(page)
    return moved
  }
  // Only on the account's sites, and only over HTTPS — plain HTTP just for a
  // local host (localhost, 127.x, ::1, *.localhost, *.local), as in the extension.
  const coveredBy = (acct: VaultItem, url: string) => {
    try {
      const u = new URL(url)
      const host = u.hostname.replace(/^\[|\]$/g, '')
      const local = /^(localhost|127(\.\d+){3}|::1)$/.test(host) || /\.(localhost|local)$/.test(host)
      const secure = u.protocol === 'https:' || (u.protocol === 'http:' && local)
      return secure && Vault.loginCoversHost(acct.urls, u.hostname)
    } catch { return false }
  }
  const covers = (url: string) => coveredBy(item, url)
  // "Sign in with Google / GitHub", once clicked: the provider's account fills
  // only on the provider's own sign-in host, and only if it covers it too.
  let ssoUsed: SsoAccount | null = null
  const ssoCovers = (url: string) => {
    if (!ssoUsed) return false
    try {
      const host = new URL(url).hostname
      return (SSO_PROVIDERS[ssoUsed.provider].hosts as readonly string[]).includes(host) && coveredBy(ssoUsed.item, url)
    } catch { return false }
  }
  // Whose credentials a page may get: the site's account on its sites, the
  // provider's on the provider's sign-in. Never anything elsewhere.
  const accountAt = (url: string): VaultItem | null => covers(url) ? item : ssoCovers(url) ? ssoUsed!.item : null
  const start = opts.url || (item.urls[0] ? (/^https?:\/\//.test(item.urls[0]) ? item.urls[0] : `https://${item.urls[0].replace(/^\*\./, '')}`) : '')
  if (!start) throw new Error(`"${item.title}" has no website saved, so OTPilot doesn't know where to sign in.`)
  if (!covers(start)) throw new Error(`${start} isn't one of "${item.title}"'s saved sites over HTTPS; OTPilot only signs in there.`)
  if (!Vault.getValue(item, 'password') && !item.totp?.secret && !opts.sso?.length) throw new Error(`"${item.title}" gives this agent nothing to sign in with (allow its sign-in in OTPilot).`)

  debug(`launch ${headless ? 'headless' : 'visible'}`)
  const browser = await launch(headless)
  let closed = false
  try {
    const context = await browser.newContext()
    // Playwright's locators wait without limit by default: a field the site
    // replaces mid-check (a bot check taking over the page) would hang here.
    context.setDefaultTimeout(10_000)
    const page = await context.newPage()
    page.on('close', () => { closed = true })
    const nav = (r: import('playwright-core').Request) => r.isNavigationRequest() && r.frame() === page.mainFrame()
    const call = (r: import('playwright-core').Request) => ['fetch', 'xhr'].includes(r.resourceType())
    page.on('request', r => {
      if (nav(r)) { navs++; navsStarted++; debug(`nav start ${r.method()} ${bare(r.url())} (${navs})`) }
      if (call(r)) calls.add(r)
    })
    const answered = (r: import('playwright-core').Request) => {
      calls.delete(r)
      if (nav(r)) { navs = Math.max(0, navs - 1); debug(`nav done ${bare(r.url())} (${navs})`) }
    }
    page.on('requestfinished', answered)
    page.on('requestfailed', answered)
    try {
      await page.goto(start, { waitUntil: 'domcontentloaded', timeout: 30_000 })
    } catch (e) {
      // An error status before anything was sent (x.com refuses headless
      // browsers): like a bot check, a visible window may get through.
      if (!/ERR_HTTP_RESPONSE_CODE_FAILURE|ERR_BLOCKED/.test(String(e))) throw e
      return { status: 'needs_user', url: bare(start), title: '', blocked: true, why: 'site_error', note: 'The site answered with an error page before its sign-in (it may refuse automated browsers). Ask the user to sign in, or call browser_login with show_browser: true.' }
    }
    await settle(page)
    debug(`loaded ${bare(page.url())}`)
    const formShown = async () => !!((await firstVisible(page, PASSWORD)) || (await firstVisible(page, USER)) || (item.totp?.secret && (await codeField(page))))
    if (!(await formShown()) && (await botCheck(page))) {
      const note = 'The site shows a bot check (captcha) before its sign-in form.'
      if (headless) return { status: 'needs_user', url: bare(page.url()), title: await page.title(), note: `${note} ${API_HINT}`, blocked: true, why: 'bot_check' }
      // A visible window: the check often passes by itself, or the person clears it.
      const until = Date.now() + HUMAN_MS
      while (Date.now() < until && !(await formShown())) await page.waitForTimeout(1000)
      if (!(await formShown())) return { status: 'needs_user', url: bare(page.url()), title: await page.title(), note: `${note} It wasn't cleared in the window OTPilot opened: ask the user to sign in. ${API_HINT}`, why: 'bot_check' }
    }
    const sent: string[] = []
    let filledSomething = false
    let submittedPassword = false
    let lastStep: 'username' | 'password' | 'otp' | null = null
    let note: string | undefined
    let why: LoginWhy | undefined
    // Each step is submitted at most once per account: a page still asking for
    // the same thing after it means it was rejected (or needs a person), never a retry.
    const triedBy = new Map<VaultItem, Set<'username' | 'password' | 'otp'>>()
    const triedFor = (acct: VaultItem) => { let t = triedBy.get(acct); if (!t) triedBy.set(acct, t = new Set()); return t }
    // Ways to the password form clicked ("Continue with email"), and whether a provider's button was.
    let ways = 0
    let ssoClicked = false
    let loginLink = false
    // Pages already given time for a field to show (once each).
    const waited = new Set<string>()
    const fieldsShow = async (pg: Page, acct: VaultItem) => {
      waited.add(bare(pg.url()))
      const sel = acct.totp?.secret ? `${USER}, ${PASSWORD}, ${OTP}` : `${USER}, ${PASSWORD}`
      const until = Date.now() + 8_000
      while (Date.now() < until) {
        if ((await firstVisible(pg, sel)) || (acct.totp?.secret && (await codeField(pg)))) return true
        await pg.waitForTimeout(300)
      }
      // What the page has instead (kinds and names, never a value), to tell why.
      if (process.env.OTPILOT_DEBUG) debug(`no field on ${bare(pg.url())}: ${await pg.evaluate(() => [...document.querySelectorAll('input')]
        .map(i => `${i.type}/${i.name || i.id}/${i.getAttribute('autocomplete') || ''}/${i.getBoundingClientRect().width > 0 ? 'shown' : 'hidden'}`).join(' ')).catch(() => '?')}`)
      return false
    }
    // Clicks towards the authenticator app on a 2FA step showing another method.
    let switches = 0
    // "Sign in with Google / GitHub" for a site without a password form here,
    // when this grant allows that provider and its account was given too.
    const useProvider = async (pg: Page): Promise<boolean> => {
      for (const sso of opts.sso || []) {
        const before = pg.url()
        if (!(await clickOption(pg, SSO_PROVIDERS[sso.provider].button, null))) continue
        ssoUsed = sso
        debug(`signing in with ${sso.provider}`)
        await pg.waitForURL(u => u.toString() !== before, { timeout: 15_000 }).catch(() => {})
        // The provider's page draws its form after loading (Google's email
        // field shows a moment later): wait for a field before reading it.
        const until = Date.now() + 15_000
        while (Date.now() < until && !(await firstVisible(pg, `${USER}, ${PASSWORD}`))) await pg.waitForTimeout(300)
        return true
      }
      return false
    }
    const drive = async () => { for (let step = 0; step < 12; step++) {
      const acct = accountAt(page.url())
      if (!acct) {
        if (!filledSomething && !ssoClicked) throw new Error(`The site sent the browser to ${new URL(page.url()).hostname}, which isn't one of "${item.title}"'s saved sites. Nothing was filled.`)
        break // signed in and redirected elsewhere (an app domain), or a provider page nobody allowed: done here
      }
      const recovery = await recoveryField(page)
      if (recovery) {
        why = 'recovery_code_required'
        note = recoveryNote(page.url())
        if (!submittedPassword || acct !== item || !canRequestRecovery(page)) break
        // The user approved one code for this call. Never ask for a second,
        // even if navigation or the response makes the outcome ambiguous.
        requestedRecovery = true
        const challengeUrl = page.url()
        const code = await opts.npmRecovery!()
        if (!code) { note = `No npm recovery code was released. ${recoveryNote(page.url())}`; break }
        sent.push(code)
        noteSecrets(code)
        const field = await recoveryField(page)
        const typed = field && await field.evaluate((el, { origin, challengeUrl, code }) => {
          if (!(el instanceof HTMLInputElement) || location.origin !== origin || location.href !== challengeUrl || el.disabled || el.readOnly || el.value) return false
          const form = el.form
          const safeForm = () => !!form && form.method === 'post' && new URL(form.action).origin === origin
            && ['', '_self'].includes(form.target) && !document.querySelector('base[target]')
          if (!safeForm()) return false
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(el, code)
          el.dispatchEvent(new Event('input', { bubbles: true }))
          el.dispatchEvent(new Event('change', { bubbles: true }))
          if (el.value !== code || !safeForm() || el.form !== form || !el.isConnected) return false
          HTMLFormElement.prototype.requestSubmit.call(form)
          return true
        }, { origin: NPM_RECOVERY_ORIGIN, challengeUrl, code }, { timeout: 1000 }).catch(() => false)
        note = 'An npm recovery code was reserved, but sign-in was not confirmed. Check the sign-in before trying another code.'
        if (!typed || !(await submitted(page, field!, null)) || wait.slow) break
        lastStep = 'otp'
        await settle(page)
        if (await recoveryField(page) || (await firstVisible(page, PASSWORD)) || (await siteSays(page)) || !(await npmSessionConfirmed(page))) break
        why = undefined
        note = undefined
        break
      }
      const tried = triedFor(acct)
      const username = Vault.getValue(acct, 'username')
      const password = Vault.getValue(acct, 'password')
      const pass = await firstVisible(page, PASSWORD)
      const codeInput = !pass || tried.has('password') ? await codeField(page) : null
      if (codeInput && (await codeSentElsewhere(page))) {
        why = 'code_sent'
        note = SENT_CODE_NOTE
        break
      }
      const otp = acct.totp?.secret ? codeInput : null
      debug(`step ${step} on ${bare(page.url())}: ${otp ? 'code field' : ''} ${pass ? 'password field' : ''} tried ${[...tried].join(',')}`)
      // The code once the password went in, even if the password field
      // lingers on the page beside it.
      if (otp && (!pass || tried.has('password'))) {
        if (tried.has('otp')) break
        const code = await generateTOTP(acct.totp!.secret, acct.totp!.period || 30, acct.totp!.digits || 6)
        sent.push(code)
        noteSecrets(code)
        await typeCode(page, otp, code, () => navsStarted)
        filledSomething = true
        tried.add('otp')
        lastStep = 'otp'
        if (!(await submitted(page, otp, null))) break
      } else if (pass) {
        if (tried.has('password')) break
        if (!password) {
          // No password for this site, but a provider it may sign in with.
          if (acct === item && !ssoClicked && (await useProvider(page))) { ssoClicked = true; await settled(page); await settle(page); continue }
          note = 'This agent may only use the 2FA code: sign in with the password yourself first.'; why = 'password_not_allowed'; break
        }
        const user = await firstVisible(page, USER)
        if (user && username && (await user.inputValue()) !== username) await user.fill(username)
        await pass.fill(password)
        await pass.press('Enter')
        filledSomething = true
        submittedPassword = true
        tried.add('password')
        lastStep = 'password'
        if (!(await submitted(page, pass, acct.totp?.secret ? OTP : null))) break
      } else {
        const user = await firstVisible(page, USER)
        // A site this login signs in to with a provider (no password saved for
        // it) gets the provider first, not its username (an emailed code next).
        // The user allowed a provider for this login: with no password field
        // here, that first (a username-first form often leads to an emailed code).
        const viaProvider = acct === item && !!opts.sso?.length && !ssoClicked
        if (!user && (!filledSomething || lastStep === 'username' || acct !== item) && !waited.has(bare(page.url())) && (await fieldsShow(page, acct))) {
          // A step that draws its field a moment after loading (Google's
          // password and code pages): look again once it shows, before
          // anything else (switching methods, giving up).
          debug('a field showed up late')
        } else if (viaProvider && !filledSomething && (await useProvider(page))) {
          ssoClicked = true
          await settled(page)
          await settle(page)
        } else if (user && username && (await user.inputValue()) !== username && !tried.has('username')) {
          // A username-first sign-in: the password page comes next.
          await user.fill(username)
          await user.press('Enter')
          filledSomething = true
          tried.add('username')
          lastStep = 'username'
          if (!(await submitted(page, user, PASSWORD))) break
        } else if (acct.totp?.secret && lastStep !== 'otp' && lastStep !== null && switches < 2 && (await challenge(page)) && (await switchToApp(page))) {
          // A 2FA step defaulting to a passkey or a phone prompt: its
          // authenticator-app option, then the code field on the next step.
          switches++
          debug('switched the 2FA step to the authenticator app')
          await settled(page)
        } else if (acct === item && !filledSomething && !loginLink && (loginLink = true) && (await clickOption(page, LOGIN_LINK, NOT_PASSWORD_WAY))) {
          // A home page: its "Log in" link, on the same site (the next step
          // checks the page it leads to is one of the account's).
          debug('followed the log in link')
          await settled(page)
          await settle(page)
        } else if (acct === item && !filledSomething && ways < 2 && password && (await clickOption(page, PASSWORD_WAY, NOT_PASSWORD_WAY))) {
          // The password form behind a choice ("Continue with email").
          ways++
          debug('opened the password sign-in')
          await settled(page)
          await settle(page)
        } else if (acct === item && !filledSomething && !ssoClicked && (await useProvider(page))) {
          ssoClicked = true
          await settled(page)
          await settle(page)
        } else break
      }
      await settle(page)
    } }
    const asking = async () => { const a = accountAt(page.url()); return !!a && !!((await recoveryField(page)) || (await firstVisible(page, PASSWORD)) || ((a.totp?.secret || why === 'code_sent') && (await codeField(page)))) }
    // The step a page shows once the last one went through (a site's 2FA
    // after signing in with a provider), for the same rules: each step once.
    const nextField = async () => {
      const at = accountAt(page.url())
      if (!at || requestedRecovery || why === 'recovery_code_required' || (why === 'code_sent' && (await codeField(page)))) return false
      const tried = triedFor(at)
      return !!((at === item && submittedPassword && canRequestRecovery(page) && (await recoveryField(page)))
        || (lastStep === 'username' && !tried.has('password') && (await firstVisible(page, PASSWORD)))
        || (at.totp?.secret && (tried.has('password') || (at === item && ssoClicked)) && !tried.has('otp')
          // Its code field, or a 2FA step showing another method first (drive switches it to the app).
          && (!!(await codeField(page)) || (switches < 2 && (await challenge(page))))))
    }
    await drive()
    for (let again = 0; again < 3 && (await settled(page), await nextField()); again++) await drive()
    // In a visible window, a submit the site turned down (a bot check on the
    // button, a captcha under the form) is the person's to finish: OTPilot
    // never submits again, it waits for the page to move on, and fills a 2FA
    // code that shows up then.
    // Not done while a field still asks, a submitted username hasn't led to
    // the password yet, or a bot check is up (its fields hidden is no success).
    // A 2FA step after the password that OTPilot couldn't fill: no code in
    // this copy, or no way to the authenticator app.
    const secondStep = async () => lastStep === 'password' && !!accountAt(page.url())
      && ((await challenge(page)) || !!(await codeField(page)))
    const pending = async () => (await asking()) || (!!accountAt(page.url())
      && ((lastStep === 'username' && !!(await firstVisible(page, USER))) || (await botCheck(page)) || (await secondStep())))
    if (!headless && !requestedRecovery && filledSomething && (await pending())) {
      while (humanLeft() > 0 && (await pending())) {
        // The next step showed up once the person got through: OTPilot fills
        // it (each step still submitted once).
        if (await nextField()) {
          // The person entered the emailed code; the following step is supported.
          if (why === 'code_sent') { why = undefined; note = undefined }
          await drive()
          continue
        }
        // The site limited sign-ins: nothing for the person to finish here.
        if ((await siteSays(page)) === 'limited') break
        await page.waitForTimeout(1000)
      }
      await settle(page)
    }
    await settled(page)
    const stillAsking = await pending()
    if (stillAsking && why !== 'recovery_code_required' && !!accountAt(page.url()) && (await recoveryField(page))) {
      why = 'recovery_code_required'
      note = recoveryNote(page.url())
    }
    const stuckAt2fa = stillAsking && why !== 'recovery_code_required' && (await secondStep())
    debug(`done: still asking ${stillAsking}, last step ${lastStep}${stuckAt2fa ? ', at a 2FA step' : ''}`)
    if (stuckAt2fa && !note) {
      why = item.totp?.secret ? '2fa_step' : 'no_2fa_code'
      note = item.totp?.secret
        ? 'After the password the site asks for a second step (a passkey, a security key or a prompt on a phone) and OTPilot found no option to use the authenticator app\'s code instead. Ask the user to sign in, or to choose the authenticator app as that site\'s default 2FA method.'
        : 'This agent has no 2FA code for this login. If the site supports authenticator apps, open its security settings and get the setup QR or secret. In OTPilot, open the login in Vault → Edit, save it in 2FA secret, and make sure the agent is allowed Everything to sign in. Do not save an emailed code or the current six-digit code as the secret.'
    }
    // A sign-in that never got past the username (rejected, or a step OTPilot
    // can't see) isn't one: only a submitted password or code counts.
    // In a visible window the person may enter an emailed or recovery code
    // themselves. The npm-only success check is for automated recovery, not
    // a recovery the user finished themselves on another saved site.
    const personFinished = !headless && !stillAsking && !!accountAt(page.url()) && (why === 'code_sent'
      || (why === 'recovery_code_required' && !requestedRecovery && submittedPassword
        && !(await siteSays(page)) && (await manualRecoveryConfirmed(page))))
    if (!personFinished && !headless && !stillAsking && why === 'recovery_code_required' && !requestedRecovery) {
      note = 'OTPilot could not confirm the recovery sign-in. Check the site before trying another code.'
    }
    if (personFinished) { why = undefined; note = undefined }
    const unfinished = !personFinished && (lastStep === 'username' || (!submittedPassword && lastStep !== 'otp'))
    // Signing in with a provider that stopped on the provider's pages (a
    // consent to give, its own check): the site was never reached.
    // (Set inside useProvider: TypeScript can't see it from here.)
    const used = ssoUsed as SsoAccount | null
    const providerHost = (() => { try { return !!used && (SSO_PROVIDERS[used.provider].hosts as readonly string[]).includes(new URL(page.url()).hostname) } catch { return false } })()
    if (used && ssoClicked && (providerHost || !filledSomething)) {
      const name = SSO_PROVIDERS[used.provider].name
      return {
        status: 'needs_user', sent, url: bare(page.url()), title: await page.title(), why: 'sso_step',
        note: `Signing in to "${item.title}" with ${name} stopped on ${name}'s pages (a permission to give, a check, or a step OTPilot doesn't handle). Ask the user to sign in with ${name} there once.`,
      }
    }
    if (!filledSomething || stillAsking || unfinished || (why === 'recovery_code_required' && !personFinished)) {
      // The site never answered the last submit (still working on it after
      // the longest wait): it may well have signed in meanwhile.
      const slow = filledSomething && !note && wait.slow
      // A bot check that showed up once something was sent (a captcha under the form).
      const checked = filledSomething && !note && covers(page.url()) && (await botCheck(page))
      if (process.env.OTPILOT_DEBUG) debug(`not finished on ${bare(page.url())}: ${await page.evaluate(() => [...document.querySelectorAll('input, textarea')]
        .map(i => `${(i as HTMLInputElement).type}/${(i as HTMLInputElement).name || i.id}/${(i as HTMLInputElement).value ? 'filled' : 'empty'}`).join(' ')).catch(() => '?')}`)
      // A check in the form that never passed (Cloudflare's Turnstile): what kept the submit waiting.
      const unsolved = filledSomething && !note && !checked && !!accountAt(page.url()) && (await unsolvedCheck(page))
      if (unsolved) {
        why = 'bot_check'
        note = headless
          ? `The sign-in form has a bot check (Cloudflare Turnstile or a captcha) that a browser no one sees can't pass. Call browser_login with show_browser: true so the user can clear it, or ask the user to sign in. ${API_HINT}`
          : `The sign-in form has a bot check (Cloudflare Turnstile or a captcha) that nobody cleared in time in the window OTPilot opened (now closed); some sites (Cloudflare's dashboard) never let an automated browser through. Call browser_login with show_browser: true again when the user is ready to clear it, or ask the user to sign in. ${API_HINT}`
      }
      // What the page itself says (limited, wrong password), when nothing more specific is known.
      const said = filledSomething && !note && !checked && !unsolved && !!accountAt(page.url()) ? await siteSays(page) : null
      if (said === 'limited') {
        why = 'limited'
        note = 'The site says it has temporarily limited sign-ins (too many attempts). Don\'t call browser_login again for now: retrying makes it last longer. Tell the user to try later.'
      } else if (said === 'wrong_password') {
        why = 'wrong_password'
        note = 'The site says the username or password is wrong. Ask the user to check that login in OTPilot (Edit), then try again.'
      }
      return {
        status: 'needs_user',
        sent,
        ...(stuckAt2fa && !item.totp?.secret ? { needs: '2fa' as const } : {}),
        url: bare(page.url()),
        title: await page.title(),
        why: why ?? (!filledSomething ? 'no_form' : checked ? 'bot_check' : slow ? 'no_answer' : 'still_asking'),
        note: note || (checked
          ? `The site showed a bot check (captcha) once the sign-in was sent. Ask the user to sign in, or call browser_login with show_browser: true so they can clear it. ${API_HINT}`
          : slow
          ? `The site didn't answer the sign-in within ${Math.round(submitWait.busyMs / 1000)} s (it may be waking up). Call browser_login again once: nothing is resubmitted meanwhile.`
          : filledSomething
          ? (headless
            ? 'The site is still asking for credentials or a code (wrong password, a captcha, or a step OTPilot doesn\'t handle). Ask the user to sign in.'
            : 'The site is still asking for credentials or a code after the window OTPilot opened waited for the user (wrong password, or a check nobody cleared). Ask the user to sign in.')
          : `No sign-in form found on ${bare(page.url())}. If the sign-in is on another page of the site, pass its address as url.`),
      }
    }
    mkdirSync(opts.outDir, { recursive: true, mode: 0o700 })
    const slug = item.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'session'
    // One file per sign-in: two accounts (or two sign-ins) never share one.
    const file = resolve(join(opts.outDir, `${slug}-${item.id.slice(0, 8)}-${Date.now()}.json`))
    const state = await context.storageState()
    // Signed in with a provider: the session handed over is the site's only,
    // never the provider's (a Google session opens far more than this site).
    const usedSso = ssoUsed as SsoAccount | null
    if (usedSso) {
      const theirs = SSO_PROVIDERS[usedSso.provider].cookies
      state.cookies = state.cookies.filter(c => !theirs.test(c.domain.replace(/^\./, '')))
      state.origins = state.origins.filter(o => { try { return !theirs.test(new URL(o.origin).hostname) } catch { return false } })
    }
    writeFileSync(file, JSON.stringify(state), { mode: 0o600 })
    chmodSync(file, 0o600)
    return { status: 'signed_in', url: bare(page.url()), title: await page.title(), storageState: file, sent }
  } catch (e) {
    // The person closed the window OTPilot opened: nothing more to do there.
    if (closed || !browser.isConnected()) return { status: 'needs_user', url: start, title: '', why: 'window_closed', note: 'The sign-in window was closed before the sign-in finished. Ask the user to sign in, or call browser_login again when they\'re ready to clear the site\'s check.' }
    throw e
  } finally {
    // A close Chrome never answers mustn't hold up the result.
    await Promise.race([browser.close().catch(() => {}), new Promise(r => setTimeout(r, 5000).unref())])
  }
}
