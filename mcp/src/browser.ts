// `browser_login`: OTPilot signs in itself, in its own browser (the system's
// Chrome through Playwright, else Playwright's Chromium), and hands the agent
// the signed-in session (a Playwright storageState file) — never the
// username, password or 2FA code. Every fill happens only on a page the
// account's saved sites cover (Vault.loginCoversHost, as in the extension), so
// a redirect or an injected link can't send the credentials anywhere else.
import { noteSecrets } from './secrets.js'
import { allowPath, UI, type Method, type SignInMethods } from './loginOptions.js'
import { humanStepName, humanSuggestion, netFailure, stillNote, unreachableNote, type HumanStep, type LoginProgress, type LoginWhy, type StillShowing } from './loginFeedback.js'
export type { LoginWhy } from './loginFeedback.js'
export { NoSessionDir, sessionDir } from './sessionFiles.js'
import { sessionPolicy, type StorageState } from './sessionPolicy.js'
import type { Browser, ElementHandle, Page, Locator } from 'playwright-core'
import { SiteRelation, Vault, generateTOTP, type VaultItem } from './extension.js'

export type LoginResult = {
  status: 'signed_in' | 'needs_user'
  url: string
  title: string
  /** The signed-in session, filtered to the login's sites, in memory only: the caller decides whether to save it. */
  session?: StorageState
  /** A filtered candidate, not an exportable session. */
  addSite?: { from: string; host: string; state: StorageState; same: boolean }
  note?: string
  /** The call was cancelled (client gone, shutdown or the safety cap): nothing to report as a sign-in reason. */
  cancelled?: boolean
  /** Stopped by a bot check before anything was sent: a visible window may get through. */
  blocked?: boolean
  /** The 2FA codes it sent (for the caller to scrub from what it returns; never shown). */
  sent?: string[]
  /** The site asked for a 2FA code this account's copy doesn't hold: the caller asks the user for it. */
  needs?: '2fa'
  /** Why it didn't finish (never a value): reported with the use, so a failing site can be told apart. */
  why?: LoginWhy
  intervention?: HumanStep
  appVisible?: boolean
  /** What the page still showed when it stopped without a known human step (closed vocabulary). */
  still?: StillShowing
  /** Signed in through this provider ("Sign in with Google"): its grant is checked again before the session is saved. */
  provider?: SsoProvider
  /** The sign-in methods the pages offered and the ones used (closed vocabulary). */
  methods?: SignInMethods
}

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
].map(s => `${s}:is(:not([type]), [type="text" i], [type="email" i], [type="tel" i], [type="search" i])`).join(', ')
const OTP_AUTOCOMPLETE = '[autocomplete~="one-time-code" i]'
const MASKED_OTP = `input[type="password"]${OTP_AUTOCOMPLETE}`
// Masking controls presentation, not what the field is allowed to receive.
const PASSWORD = `input[type="password"]:not([autocomplete="new-password"], ${OTP_AUTOCOMPLETE})`
const OTP = [
  `input${OTP_AUTOCOMPLETE}`,
  'input[name*="otp" i]', 'input[id*="otp" i]',
  'input[name*="totp" i]', 'input[name*="2fa" i]', 'input[name*="mfa" i]',
  'input[name*="code" i]:not([type="hidden"])', 'input[id*="code" i]:not([type="hidden"])',
  'input[inputmode="numeric"][maxlength="6"]',
].join(', ')

const firstVisible = (page: Page, selector: string) => firstEditable(page.locator(selector))

async function firstEditable(all: Locator): Promise<Locator | null> {
  const n = Math.min(await all.count(), 10)
  for (let i = 0; i < n; i++) {
    const el = all.nth(i)
    // Not inside an inert subtree either (X keeps a hidden, inert password
    // field before the real one): Playwright can't type there.
    if (await el.isVisible().catch(() => false) && await el.isEditable({ timeout: 2000 }).catch(() => false)
      && !(await el.evaluate(e => !!e.closest('[inert]')).catch(() => true))
      && (await mayFill(el))) return el
  }
  return null
}

/**
 * Whether a field may get anything of the login: OTPilot asks for positive
 * evidence that it signs in, tied to the control that will send it, and
 * fills nothing when in doubt. In this order:
 * - explicit sign-up signals refuse it, whatever any button says (and even
 *   for a field that looks like a code: a password named "pin" under
 *   action=/register gets nothing): a new-password field, the form's own
 *   `action` (only one it has), id or name naming sign up / register / join /
 *   newsletter / subscribe…, a new-password field beside it, a sign-up page;
 * - the controls that count leave out a provider's ("… with Google"), a mode
 *   switch ("Already have an account? Sign in") and helpers (Show password,
 *   Clear, Copy, an eye icon). Without a form, the block searched is the
 *   nearest one holding such a control, never one holding only a helper;
 * - in a form with native submits (a submit button, a `<button>` without a
 *   type, the form's own `elements`), those decide: one that signs up (by its
 *   label, or its `formaction`) refuses the field, alone or beside one that
 *   signs in (two submits of different kinds: which one Enter would send is
 *   not OTPilot's guess); the one that signs in, else one that moves on
 *   ("Next"), else the first is the control OTPilot sends with;
 * - otherwise (a form sent by script, no form) the controls around it: one
 *   that signs in or moves on is the action (a "Create account" beside it is
 *   the switch to signing up, as on Google); only sign-up controls refuse it;
 * - then evidence: that control signs in or moves on, or the field is a
 *   password (not a new one), or it / a field beside it is marked
 *   username / current-password; a code field (autocomplete one-time-code, or
 *   whole words of its name / id such as otp, code, pin — never an email or
 *   username field) needs none (a password is evidence anyway). A lone email box sent by "Submit"
 *   or "Go" gets nothing (a newsletter looks just like it).
 * Fails closed: a field that can't be read (gone, another document) is skipped.
 */
export const SIGN_UP_LABEL = /\b(?:sign\s*up|register|registr\w*|join|create\s+(?:an?\s+|your\s+|new\s+)?account|get\s+started|subscribe|suscri\w*|abonn\w*|newsletter|start\s+(?:your\s+|a\s+)?free\s+trial)\b/i
// Sign-in words (the extension's, and more languages); the non-Latin ones
// without \b (JavaScript's \b only knows ASCII word characters).
export const SIGN_IN_LABEL = /\b(?:sign\s*in|log\s*in|login|signin|log\s*on|logon|inicia(?:r)?\s+sesi|inicio\s+de\s+sesi|ingresa(?:r)?|accede(?:r)?|entra(?:r)?|connexion|se\s+connecter|connecte[rz]?|anmelden|einloggen|accedi|inloggen|aanmelden|logga\s+in|log\s+ind|logg\s+inn|kirjaudu|zaloguj|p[řr]ihl[aá]sit|entrar)\b|войти|вход|ログイン|登录|登入|로그인/i
// A control that moves a sign-in on to its next step.
const MOVES_ON_LABEL = /^\s*(?:next|continue|continuar|siguiente|weiter|suivant|continuer|avanti|verder|nästa|neste|verify|verificar|confirm|proceed)\b/i
// A button that signs in with a provider, or switches between signing in and up: never the form's own action.
const PROVIDER_BUTTON = /\b(?:with|using|via|con|mit|avec|met|med)\s+(?:google|github|apple|microsoft|facebook|twitter|x|linkedin|gitlab|bitbucket|slack|okta|azure|amazon|discord|sso|saml|single\s+sign|a\s+passkey|passkey)\b/i
const MODE_SWITCH = /already\s+have\s+an\s+account|have\s+an\s+account\?|don.?t\s+have\s+an\s+account|no\s+account|new\s+here|not\s+a\s+member|^\s*or\s+/i
// A helper beside a field (show / hide the password, clear, copy, paste): never the form's action.
const HELPER_BUTTON = /^\s*(?:show|hide|reveal|toggle|clear|reset|copy|paste|eye|view)\b|\b(?:show|hide)\s+password\b|password\s+visibility|^\s*[×✕✖⨯x]\s*$/i
// The words of a form's action / id / name, or a field's name / id (camelCase, `_`, `-`, `/`, `.` split).
const SIGN_UP_WORDS = /(?:^| )(?:sign up|signup|register|registration|registrieren|join|create account|createaccount|newsletter|subscribe|waitlist|wait list|enroll)(?: |$)/
const CODE_WORDS = /(?:^| )(?:otp|totp|2fa|mfa|code|pin|passcode|onetimecode|one time code)(?: |$)/
const SIGN_UP_PATH = /(?:^|\/)(?:sign[-_]?up|register|registration|join|create[-_]?account)(?:[/.]|$)/i
const DECIDE_ARGS = [SIGN_UP_LABEL.source, SIGN_IN_LABEL.source, MOVES_ON_LABEL.source, PROVIDER_BUTTON.source, MODE_SWITCH.source, HELPER_BUTTON.source, SIGN_UP_WORDS.source, CODE_WORDS.source, SIGN_UP_PATH.source] as const
/**
 * The decision, in the page: `fill` (may get the login's values), `click`
 * (a control sends it), and with `handle` that control itself (`send`).
 * `explicit`: only the explicit sign-up signals (one box of a code split in
 * boxes: the group's first box decides the rest).
 */
type DecideMode = 'check' | 'handle' | 'explicit'
function decideInPage(el: Element, [args, mode]: readonly [typeof DECIDE_ARGS, DecideMode]): { fill: boolean; click: boolean; send?: Element } {
  const [upSrc, inSrc, onSrc, providerSrc, switchSrc, helperSrc, wordsSrc, codeSrc, pathSrc] = args
  const up = new RegExp(upSrc, 'i'), signIn = new RegExp(inSrc, 'i'), movesOn = new RegExp(onSrc, 'i')
  const provider = new RegExp(providerSrc, 'i'), modeSwitch = new RegExp(switchSrc, 'i'), helper = new RegExp(helperSrc, 'i')
  const signUpWords = new RegExp(wordsSrc), codeWords = new RegExp(codeSrc)
  const words = (t: string) => ` ${t.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).join(' ')} `
  const no = { fill: false, click: false }
  if (!(el instanceof HTMLInputElement)) return { fill: true, click: false }
  const shown = (x: Element) => (x as HTMLElement).getClientRects().length > 0 && getComputedStyle(x).visibility !== 'hidden'
  const ac = (el.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/)
  const acOf = (x: Element) => (x.getAttribute('autocomplete') || '').toLowerCase().split(/\s+/)
  const NATIVE = 'button:not([type]), button[type="submit" i], input[type="submit" i], input[type="image" i]'
  const CONTROLS = 'button, input[type="submit" i], input[type="button" i], input[type="image" i], [role="button"]'
  // Every match under `root`, open shadow roots included (a web component's own controls).
  const deep = (root: ParentNode, sel: string): Element[] => {
    const out: Element[] = [...root.querySelectorAll(sel)]
    for (const host of root.querySelectorAll('*')) if (host.shadowRoot) out.push(...deep(host.shadowRoot, sel))
    return out
  }
  const label = (b: Element) => `${(b as HTMLElement).innerText || ''} ${b.getAttribute('value') || ''} ${b.getAttribute('aria-label') || ''} ${b.getAttribute('title') || ''} ${b.getAttribute('alt') || ''}`.replace(/\s+/g, ' ').trim()
  const pathOf = (raw: string | null) => { if (!raw) return ''; try { return new URL(raw, location.href).pathname } catch { return '' } }
  // Where a control sends the form: its formaction says sign up, whatever (or however little) it reads.
  const sendsToSignUp = (b: Element) => signUpWords.test(words(pathOf(b.getAttribute('formaction'))))
  // A control that counts: not a provider's, a mode switch or a helper (an icon without a name is a helper), unless it sends to a sign-up.
  const counts = (b: Element) => { if (sendsToSignUp(b)) return true; const l = label(b); return !!l && !provider.test(l) && !modeSwitch.test(l) && !helper.test(l) }
  const kind = (b: Element): 'up' | 'in' | 'on' | 'other' => {
    const l = label(b)
    if (up.test(l) || sendsToSignUp(b)) return 'up'
    if (signIn.test(l)) return 'in'
    return movesOn.test(l) ? 'on' : 'other'
  }
  const form = el.form
  // Explicit sign-up signals refuse it, whatever it looks like.
  if (ac.includes('new-password')) return no
  if (form && signUpWords.test(words(`${pathOf(form.getAttribute('action'))} ${form.id} ${form.getAttribute('name') || ''}`))) return no
  // The block holding the controls that count: its form, else the nearest one holding one (never one with helpers only).
  let scope: Element | null = form
  if (!scope) for (let n = el.parentElement, i = 0; n && i < 10; n = n.parentElement, i++) if (deep(n, CONTROLS).some(b => shown(b) && counts(b))) { scope = n; break }
  const area = scope ?? el.parentElement ?? document.body
  // The fields that go with it: its form's (form.elements: inside it, or anywhere with form=), else the block's.
  const fields = (form ? [...form.elements, ...deep(form, 'input')] : deep(area, 'input')).filter((x): x is HTMLInputElement => x instanceof HTMLInputElement)
  if (fields.some(x => shown(x) && acOf(x).includes('new-password'))) return no
  if (new RegExp(pathSrc, 'i').test(location.pathname)) return no
  if (mode === 'explicit') return { fill: true, click: false }
  // The control that sends it: every submit of its form (form.elements leaves out input type=image).
  const natives = form ? [...new Set([...form.elements, ...(form.getRootNode() as Document | ShadowRoot).querySelectorAll('input[type="image" i]')])]
    .filter(b => b.matches(NATIVE) && (b as HTMLButtonElement).form === form && shown(b)) : []
  const relevant = natives.filter(counts)
  let send: Element | undefined
  if (relevant.length) {
    const kinds = relevant.map(kind)
    if (kinds.includes('up')) return no
    send = relevant[kinds.indexOf('in')] ?? relevant[kinds.indexOf('on')] ?? relevant[0]
  }
  if (!send) {
    const around = scope ? deep(scope, CONTROLS).filter(b => shown(b) && counts(b)).slice(0, 30) : []
    const kinds = around.map(kind)
    send = around[kinds.indexOf('in')] ?? around[kinds.indexOf('on')]
    if (!send && kinds.includes('up')) return no
  }
  // The flow's action: a submit of its form, or a control that signs in or moves on. None: a login sent by Enter only (its form).
  const sendKind = send ? kind(send) : undefined
  // Evidence that it signs in.
  const identity = el.type === 'email' || ac.includes('email') || ac.includes('username')
  const code = ac.includes('one-time-code') || (!identity && codeWords.test(words(`${el.name} ${el.id}`)))
  const password = (x: Element) => x instanceof HTMLInputElement && x.type === 'password' && shown(x) && !acOf(x).includes('new-password') && !acOf(x).includes('one-time-code')
  const marked = ac.includes('username') || ac.includes('current-password') || fields.some(x => shown(x) && (acOf(x).includes('username') || acOf(x).includes('current-password')))
  // A password beside it is evidence only once the flow's action is known: a
  // control, or its form itself (a form with no control is sent by Enter).
  const known = !!send || !!form
  const evidence = code || sendKind === 'in' || sendKind === 'on' || marked || (known && (password(el) || fields.some(password)))
  if (!evidence) return no
  // The control OTPilot activates itself (a click on it); none: Enter.
  return { fill: true, click: !!send, ...(mode === 'handle' && send ? { send } : {}) }
}
/** Whether the field may get anything of the login (decideInPage). */
async function mayFill(field: Locator): Promise<boolean> {
  return field.evaluate(decideInPage, [DECIDE_ARGS, 'check'] as const, { timeout: 2000 }).then(d => d.fill, () => false)
}

function recoveryNote(url: string): string {
  const manual = 'This site asks for a recovery code, not an authenticator code. Ask the user to enter it directly in a visible browser (show_browser: true), never in chat.'
  if (new URL(url).origin !== NPM_RECOVERY_ORIGIN) return manual
  return 'npm wants a recovery code, not a 6-digit authenticator code. In OTPilot, open the npm login in Vault → Custom fields → + Recovery code, add one unused code per field, and Save. Then, only if the user explicitly wants to use a code, call browser_login with request_npm_recovery: true and have them choose a code in Agents → Requests → Allow once. Do not retry automatically or ask for a code in chat.'
}
const SENT_CODE_NOTE = 'OTPilot\'s browser is its own: completing this in another browser doesn\'t sign you in. Never ask for the code in chat, and do not save it in the vault.'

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

async function showsSignOut(page: Page): Promise<boolean> {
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
const DELIVERY_FIELD = /\b(?:e-?mail(?:ed)?|sms|text(?:ed| message)|inbox)\b.{0,45}\b(?:code|passcode|otp|pin)\b|\b(?:code|passcode|otp|pin)\b.{0,45}\b(?:e-?mail(?:ed)?|sms|text(?:ed| message)|inbox|by text)\b/i
const PHONE_CODE_FIELD = /\bphone\b.{0,45}\b(?:code|passcode|otp|pin)\b|\b(?:code|passcode|otp|pin)\b.{0,45}\bphone\b/i
const AUTHENTICATOR_CODE = /\b(?:authenticator(?: app)?|authentication app|verification app)[ -]+(?:code|otp)\b|\bcode (?:from|(?:shown|generated) (?:in|by)) (?:(?:an?|your|the) )?(?:authenticator(?: app)?|authentication app|verification app|app)\b|\btotp\b/i
const APP_ON_PHONE = /^(?:(?:use|open) (?:your|the) )?(?:authenticator|authentication|verification) app on (?:your|the) phone[.!]?$/i
const ALTERNATE_METHOD = /\b(?:not|cannot|can['’]t|couldn['’]t|don['’]t|unable|instead|alternative|another|different)\b/i

async function codeField(page: Page): Promise<Locator | null> {
  // The field's own label or placeholder can be the only delivery cue,
  // even without an OTP-specific name or autocomplete.
  const inputs = page.locator('input:not([type="hidden"])')
  for (const hint of [DELIVERY_FIELD, PHONE_CODE_FIELD]) {
    const labelled = await firstEditable(inputs.and(page.getByLabel(hint).or(page.getByPlaceholder(hint))))
    if (labelled) return labelled
  }
  const named = await firstVisible(page, OTP)
  if (named) return named
  const numeric = page.locator('input[type="tel"], input[inputmode="numeric"]')
  const shown: Locator[] = []
  for (let i = 0; i < Math.min(await numeric.count(), 5); i++) {
    const el = numeric.nth(i)
    if (await el.isVisible().catch(() => false) && await el.isEditable({ timeout: 1000 }).catch(() => false) && (await mayFill(el))) shown.push(el)
  }
  return shown.length === 1 && (await challenge(page)) ? shown[0] : null
}

/** No Chrome, Edge or Chromium on this machine (a browser that fails to start is another error). */
export class NoBrowser extends Error {
  constructor() { super('No browser to sign in with: install Google Chrome, or run "npx playwright install chromium".') }
}

/**
 * A sign-in OTPilot stopped with an answer of its own, after the credentials
 * opened: `why` is what the activity log says. Its name stays `Error` (not an
 * unexpected one).
 */
export class SignInRefused extends Error {
  constructor(public why: 'export_refused' | 'site_error' | 'no_website' | 'no_credentials', message: string) { super(message) }
}

type BrowserHandle = { browser: Browser; pid?: number }

async function launch(headless: boolean): Promise<BrowserHandle> {
  const { chromium } = await import('playwright-core')
  const tries = [
    () => chromium.launch({ channel: 'chrome', headless }),
    () => chromium.launch({ channel: 'msedge', headless }),
    () => chromium.launch({ headless }),
  ]
  let failure: 'missing system dependencies' | 'sandbox or permissions' | 'other launch failure' | undefined
  for (const t of tries) {
    try {
      const browser = await t()
      // The browser's process id, so a browser that doesn't close can be ended.
      let pid: number | undefined
      try {
        const cdp = await browser.newBrowserCDPSession()
        const info = await cdp.send('SystemInfo.getProcessInfo') as { processInfo: { type: string; id: number }[] }
        pid = info.processInfo.find(p => p.type === 'browser')?.id
        await cdp.detach().catch(() => {})
      } catch { /* not available: close() only */ }
      return { browser, pid }
    } catch (e) {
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
  throw new NoBrowser()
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
async function moveOn(page: Page, field: Locator, next: string | null, ms = submitWait.ms, after?: { pending: () => number; out: { slow?: boolean }; interrupt: () => Promise<boolean> }): Promise<boolean> {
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
    if (after && (await after.interrupt())) return true
  }
  return false
}

/**
 * Types a 2FA code key by key, as a person does: pages react to keystrokes
 * (moving to the next box, submitting on the last digit) and some ignore a
 * pasted value. One box per digit gets each digit in its own box, whether or
 * not the page moves the focus; Enter only goes in if nothing happened.
 */
async function typeCode(page: Page, field: Locator, code: string, navigations: () => number, g: FillGuard, sites: string[], asked: ReadonlySet<string>) {
  const before = navigations()
  const own = watchCode(page, code, [page.url(), ...sites], asked)
  try {
  // The boxes from this one on, in page order, only the ones showing (the
  // same list the digits go into).
  const boxes = await field.evaluate(el => {
    const all = [...document.querySelectorAll('input[maxlength="1"]')]
    const shown = (b: Element) => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(b).visibility !== 'hidden' }
    if ((el as HTMLInputElement).maxLength !== 1) return null
    return all.map((b, i) => [b, i] as const).filter(([b]) => shown(b)).map(([, i]) => i).filter(i => i >= all.indexOf(el))
  }).catch(() => null)
  // Each key goes only into an element of the page that was checked (g):
  // another site or role stops it (RoleChanged); the same page drawing the
  // field again has it found again, a bounded number of times.
  const retry = async (h: ElementHandle, e: unknown) => {
    if (e instanceof RoleChanged || e instanceof RedirectLoop || e instanceof FormChanged || e instanceof FieldUnread) throw e
    g.keep()
    if (!(e instanceof FieldGone) && (await g.inDoc(h))) throw e
    debug('the code field was drawn again: looking for it again')
  }
  if (boxes && boxes.length >= code.length) {
    const all = page.locator('input[maxlength="1"]')
    for (let i = 0; i < code.length; i++) {
      for (let n = 0; ; n++) {
        if (n >= FILL_TRIES) throw new FieldRedrawn()
        const h = await g.bind(all.nth(boxes[i]))
        try {
          await fillHooks.beforeKey?.(page, i)
          // The group decides (its first box: only it may say one-time-code), each box
          // keeps the explicit sign-up refusals, and stays in the first box's form or block.
          const first = await g.bind(field)
          await stillMayFill(first, g)
          await stillMayFill(h, g, 'explicit')
          if (!(await h.evaluate((b, a) => {
            const [box, one] = [b as HTMLInputElement, a as HTMLInputElement]
            if (box === one) return true
            if (box.form !== one.form) return false
            if (box.form || one.parentElement?.parentElement?.parentElement?.contains(box)) return true
            // Boxes each wrapped deeper: the nearest block holding both, only when it holds nothing but boxes.
            for (let n = one.parentElement, i = 0; n && i < 10; n = n.parentElement, i++) {
              if (n.contains(box)) return [...n.querySelectorAll('input:not([type="hidden"])')].every(x => (x as HTMLInputElement).maxLength === 1)
            }
            return false
          }, first).catch(() => false))) throw new FormChanged()
          g.keep()
          if (i === code.length - 1) own.lastDigit()
          await h.type(code[i], { delay: 60 })
          break
        } catch (e) { await retry(h, e) }
      }
    }
  } else {
    for (let n = 0; ; n++) {
      if (n >= FILL_TRIES) throw new FieldRedrawn()
      if (n && (own.sent() || navigations() > before)) break // the page already took it
      const h = await g.bind(field)
      try {
        await stillMayFill(h, g)
        g.keep()
        // A field the page draws again on every key: the last try puts the code in at once.
        if (n === FILL_TRIES - 1) { own.lastDigit(); await h.fill(code); break }
        await h.fill('')
        for (let i = 0; i < code.length; i++) {
          await fillHooks.beforeKey?.(page, i)
          await stillMayFill(h, g)
          g.keep()
          if (i === code.length - 1) own.lastDigit()
          await h.type(code[i], { delay: 60 })
        }
        break
      } catch (e) { await retry(h, e) }
    }
  }
  // Sent by OTPilot only if the page can't have sent it itself on the last
  // digit: no navigation started (it may take a while to answer), no request
  // that may hold it, and after a moment the page hasn't moved on. Never the
  // same code twice.
  const url = page.url()
  const gone = async () => navigations() > before || own.sent() || page.url() !== url || (await moveOn(page, field, null, 200))
  const taken = Date.now() + 2000
  while (Date.now() < taken) if (await gone()) return
  // A request that can't be read, still unanswered now, may be the code on its way.
  own.mark()
  // Held back while the page works on something it started with the last digit,
  // or its form says busy (or the button is disabled): sent only after a while
  // of calm (a check may be followed by the page's own send), else left unsent.
  const until = Date.now() + codeWait.ms
  let calmSince = 0
  while (!(await gone())) {
    let h: ElementHandle
    try { h = await g.bind(field) } catch { return } // moved on, or another page: nothing sent
    if (!(await g.inDoc(h))) return
    const busyNow = async () => own.pending() || (await formBusy(h))
    if (await busyNow()) calmSince = 0
    else if (!(calmSince ||= Date.now()) || Date.now() - calmSince >= codeWait.calmMs) {
      // Everything looked at once more, right before it's sent.
      const quiet = async () => navigations() > before || own.sent() || page.url() !== url || (await busyNow())
      // Sent like the password. Anything but 'held' is the end of it, sent or not.
      if ((await activate(page, h, g, quiet).catch(() => 'failed' as const)) !== 'held') return
      calmSince = 0
    }
    if (Date.now() >= until) return
  }
  } finally { own.stop() }
}

/** How long a typed code waits for a busy page before OTPilot leaves it unsent, and how long it must then be calm. */
const codeWait = { ms: 6000, calmMs: 1000 }

/** Whether two addresses belong to one site (the same host, or the same registrable domain). */
function sameSite(a: string, b: string): boolean {
  try {
    const [x, y] = [a, b].map(u => new URL(u.includes('://') ? u : `https://${u.replace(/^\*\./, '')}`).hostname)
    return x === y || (!!SiteRelation.site(x) && SiteRelation.site(x) === SiteRelation.site(y))
  } catch { return false }
}

/** A body small enough to be a form's own fields (and not a batch of statistics). */
const SMALL_BODY = 2048

/** The values of a JSON, form-urlencoded or multipart body, in order; none when it's something else. */
function bodyValues(text: string): string[] {
  try {
    const values: string[] = []
    const walk = (v: unknown) => { if (v && typeof v === 'object') Object.values(v).forEach(walk); else values.push(String(v)) }
    walk(JSON.parse(text))
    return values
  } catch { /* not JSON */ }
  const parts = [...text.matchAll(/; name="[^"]*"\r\n(?:[^\r\n]+\r\n)*\r\n([^\r\n]*)\r\n/g)]
  if (parts.length) return parts.map(m => m[1])
  return /^[^\s{<]*=/.test(text) ? [...new URLSearchParams(text).values()] : []
}

/**
 * What a request body says about the code: `sent` when it plainly holds it (as
 * is, its digits apart, or one per field of a small structured body), `maybe`
 * when it can't be ruled out (none to read, binary, an opaque blob, or the
 * digits in order somewhere in it), else `no`.
 */
export function bodyHoldsCode(body: Buffer | null, code: string): 'sent' | 'maybe' | 'no' {
  if (!body?.length) return 'maybe'
  const raw = body.toString('utf8')
  if (/[\u0000-\u0008\u000e-\u001f\ufffd]/.test(raw)) return 'maybe'
  let text = raw
  try { text = decodeURIComponent(raw) } catch { /* as it is */ }
  if (apart(code).test(text)) return 'sent'
  if (body.length <= SMALL_BODY && bodyValues(raw).filter(v => /^\d$/.test(v)).join('').includes(code)) return 'sent'
  const blobs = text.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, ' ')
  if (/[0-9a-f]{32,}/i.test(blobs)) return 'maybe'
  // Standard base64 has `/` (JSON may escape it), and need not have a digit.
  if ((blobs.replace(/\\\//g, '/').match(/[A-Za-z0-9+/_-]{22,}/g) || []).some(t => /[a-z]/.test(t) && /[A-Z]/.test(t))) return 'maybe'
  let next = 0
  for (const c of text) if (c === code[next]) next++
  return next === code.length ? 'maybe' : 'no'
}

/** The code on its own, not part of a longer number, its digits together or apart ("123-456"). */
const apart = (code: string) => new RegExp(`(?<!\\d)${code.split('').join('[-\\s._]?')}(?!\\d)`)

const noQuery = (url: string) => url.split(/[?#]/)[0]

/**
 * The page's requests while a code goes in. `sent` once the page may have sent
 * it itself, for good:
 * - a request plainly holding it, however fast the answer (the code as it is,
 *   to any site; to the login's own `sites`, as bodyHoldsCode says);
 * - a request to its own sites that can't be ruled out (`maybe`), from the last
 *   digit on, still unanswered at `mark()` (a moment after typing), or started
 *   after it. One answered before that doesn't count.
 * Another site's requests don't count. `pending` while a fetch / XHR started
 * from the last digit on is unanswered. What was already under way (a long
 * poll, telemetry) doesn't count.
 */
function watchCode(page: Page, code: string, sites: string[], asked: ReadonlySet<string>) {
  let last = false, marked = false, sent = false
  // What the page was already asking for by GET: asking again (a poll) isn't work on the code.
  let polled = new Set<string>()
  const open = new Set<import('playwright-core').Request>()
  const unsure = new Set<import('playwright-core').Request>()
  const whole = new RegExp(`(?<!\\d)${code}(?!\\d)`)
  const base64 = Buffer.from(code).toString('base64').replace(/=+$/, '')
  const request = (r: import('playwright-core').Request) => {
    const data = `${r.url()} ${r.postData() ?? ''}`
    if (whole.test(data) || data.includes(base64)) sent = true
    if (!last) return
    if (['fetch', 'xhr'].includes(r.resourceType()) && !(r.method() === 'GET' && polled.has(noQuery(r.url())))) open.add(r)
    if (!sites.some(site => sameSite(site, r.url()))) return
    if (['GET', 'HEAD', 'OPTIONS'].includes(r.method())) {
      const { search } = new URL(r.url())
      if (apart(code).test(search.replace(/%20|\+/g, ' '))) sent = true
      // A script's query says as much as a body does (d0=1&d1=2, an encrypted value). One that can't be
      // ruled out counts only when it's waiting at mark(): a later poll with a token holds nothing back.
      if (search.length < 2 || r.method() === 'OPTIONS' || !['fetch', 'xhr'].includes(r.resourceType())) return
      const holds = bodyHoldsCode(Buffer.from(search.slice(1)), code)
      if (holds === 'sent') sent = true
      else if (holds === 'maybe' && !marked) unsure.add(r)
      return
    }
    const holds = bodyHoldsCode(r.postDataBuffer(), code)
    if (holds === 'sent' || (holds === 'maybe' && marked)) sent = true
    else if (holds === 'maybe') unsure.add(r)
  }
  const done = (r: import('playwright-core').Request) => { open.delete(r); unsure.delete(r) }
  page.on('request', request).on('requestfinished', done).on('requestfailed', done)
  return {
    lastDigit: () => { if (!last) polled = new Set(asked); last = true },
    mark: () => { marked = true; if (unsure.size) sent = true },
    sent: () => sent,
    pending: () => open.size > 0,
    stop: () => { page.off('request', request).off('requestfinished', done).off('requestfailed', done) },
  }
}

/**
 * Whether the page says it's working on the code: `aria-busy` around the field
 * (its form, or without one its block), or the control that would send it
 * disabled.
 */
const formBusy = async (h: ElementHandle) => {
  const marked = await h.evaluate(node => {
    const field = node as HTMLInputElement
    const buttons = 'button, input[type="submit" i], input[type="image" i], [role="button"]'
    let block: Element | null = field.form
    for (let n = field.parentElement, i = 0; !block && n && i < 10; n = n.parentElement, i++) if (n.querySelector(buttons)) block = n
    block ||= field.parentElement
    const shown = (el: Element) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden'
    return !!field.closest('[aria-busy="true"]') || !!block && [...block.querySelectorAll('[aria-busy="true"]')].some(shown)
  }).catch(() => false)
  if (marked) return true
  const res = await h.evaluateHandle(decideInPage, [DECIDE_ARGS, 'handle'] as const).catch(() => null)
  return !!res && res.evaluate(d => !!d.send && ((d.send as HTMLButtonElement).disabled === true || d.send.getAttribute('aria-disabled') === 'true' || !!d.send.closest('fieldset[disabled]')))
    .catch(() => false).finally(() => res.dispose().catch(() => {}))
}

/**
 * What a fill checks right before a value goes in, for one step's page
 * (its origin and role, fixed when the step started): `keep` throws
 * RoleChanged once the page is another site or role (RedirectLoop when
 * looping); `bind` gives the field's element in that page, found again when
 * the same page drew it again (bounded, else FieldRedrawn); `inDoc` says the
 * element is still in that page's document.
 */
type FillGuard = { keep(): void; bind(field: Locator): Promise<ElementHandle>; inDoc(h: ElementHandle): Promise<boolean> }
const FILL_TRIES = 3
/** Longer values (a generated passphrase, a token) go in at once: typing them would take too long. */
const TYPED_MAX = 128
/** Cookies and storage keys of analytics and bot checks: they come and go on their own, and say nothing about being signed in. */
const TRACKING = /^(_ga|_gid|_gat|_gcl|_fb|_hj|_uet|_clck|_clsk|__cf|_cf|cf_|__stripe|hmt|hc_|ajs_|amp_|amplitude|mp_|intercom|optimizely|ph_|visitor|_dd_)/i
/** A password field on screen that the page holds (disabled, read-only) while it works on a submit. */
const heldPassword = (page: Page) => page.evaluate(() => [...document.querySelectorAll<HTMLInputElement>('input[type="password"]')]
  .some(i => (i.disabled || i.readOnly || !!i.closest('fieldset[disabled]')) && i.getClientRects().length > 0 && getComputedStyle(i).visibility !== 'hidden')).catch(() => false)

/** The page changed role (another site, or another document) between OTPilot's check and a fill: nothing goes in. */
export class RoleChanged extends Error { constructor() { super('The page changed before OTPilot filled it.'); this.name = 'RoleChanged' } }
/** The form stopped being one OTPilot may fill (it became a sign-up, or its action can't be told) right before a value went in. */
export class FormChanged extends Error { constructor() { super('The form changed before OTPilot filled it.'); this.name = 'FormChanged' } }
/** Decides again, on the element itself, right before a value goes in or the form is sent. */
async function stillMayFill(h: ElementHandle, g: FillGuard, mode: DecideMode = 'check'): Promise<void> {
  g.keep() // another site or role first (RoleChanged), then the form (FormChanged)
  // A field the page drew again (no longer in the document) is found again by the caller, not taken for a changed form.
  if (!(await h.evaluate(e => e.isConnected).catch(() => false))) { g.keep(); throw new FieldGone() }
  const d = await h.evaluate(decideInPage, [DECIDE_ARGS, mode] as const).catch(() => null)
  // Unreadable: the page went away meanwhile (RoleChanged then), else the form can't be told.
  if (!d) g.keep()
  if (!d?.fill) throw new FormChanged()
}
/** The field left the document between finding it and filling it (the page drew it again): looked for again. */
class FieldGone extends Error { constructor() { super('The sign-in field was drawn again.'); this.name = 'FieldGone' } }

/**
 * Sends the form the way OTPilot decided, right after deciding again: the
 * control it chose, clicked without waiting for the page (submitted() waits);
 * one something covers (a cookie banner) is activated itself; none (a login
 * sent by Enter alone): Enter in the field. 'held', with nothing sent, when
 * that control is disabled (a check nobody solved: the page says so later) or,
 * with `quiet`, while the page is still working on something (a code it sent
 * itself). A click that fails is made again only when the page shows it never
 * arrived, after deciding and looking again; in doubt, never a second send.
 */
async function activate(page: Page, h: ElementHandle, g: FillGuard, quiet?: () => Promise<boolean>): Promise<'sent' | 'held'> {
  // The decision and the control's state: again before a second try.
  const ready = async () => {
    g.keep()
    const res = await h.evaluateHandle(decideInPage, [DECIDE_ARGS, 'handle'] as const)
    try {
      if (!(await res.evaluate(d => d.fill))) throw new FormChanged()
      const send = (await res.evaluateHandle(d => d.send ?? null)).asElement()
      const state = send && await send.evaluate(b => {
        const e = b as HTMLElement
        const disabled = (e as HTMLButtonElement).disabled === true || e.getAttribute('aria-disabled') === 'true' || !!e.closest('fieldset[disabled]')
        e.scrollIntoView({ block: 'center', inline: 'center' })
        const r = e.getBoundingClientRect()
        const [x, y] = [r.left + r.width / 2, r.top + r.height / 2]
        // What's on top there, down through open shadow roots; the control itself, or something in it?
        let top = document.elementFromPoint(x, y)
        for (let inner = top?.shadowRoot?.elementFromPoint(x, y); inner && inner !== top; inner = top?.shadowRoot?.elementFromPoint(x, y)) top = inner
        let n: Node | null = top
        while (n && n !== e) n = (n as Element).assignedSlot || n.parentNode || (n as ShadowRoot).host || null
        return { disabled, covered: !n }
      })
      if (state?.disabled || (quiet && (await quiet()))) return null
      g.keep()
      return { send, covered: !!state?.covered }
    } finally { await res.dispose().catch(() => {}) }
  }
  const first = await ready()
  if (!first) return 'held'
  const { send, covered } = first
  if (!send) { await h.press('Enter'); return 'sent' }
  const itself = (to: ElementHandle) => to.evaluate(b => (b as HTMLElement).click())
  if (covered) { await itself(send); return 'sent' }
  // Playwright can also fail after the click went out (a page holding its
  // thread): listeners in the capture phase say whether it arrived.
  const probe = await send.evaluateHandle(b => {
    const seen = { arrived: false }
    const on = (e: Event) => { if (e.composedPath().includes(b)) seen.arrived = true }
    for (const type of ['pointerdown', 'mousedown', 'click']) { window.addEventListener(type, on, true); b.addEventListener(type, on, true) }
    return { seen, off: () => { for (const type of ['pointerdown', 'mousedown', 'click']) { window.removeEventListener(type, on, true); b.removeEventListener(type, on, true) } } }
  })
  try {
    try { await send.click({ noWaitAfter: true, timeout: 2000 }) } catch {
      // Read after a frame, so input already queued is in. No answer (the page
      // navigated, or stays held) is doubt: nothing more is sent.
      let timer: NodeJS.Timeout | undefined
      const arrived = await Promise.race([
        probe.evaluate(p => new Promise<boolean>(done => requestAnimationFrame(() => setTimeout(() => done(p.seen.arrived))))).catch(() => true),
        new Promise<boolean>(done => { timer = setTimeout(() => done(true), 10_000) }),
      ]).finally(() => clearTimeout(timer))
      if (arrived) return 'sent'
      const again = await ready()
      if (!again?.send) return 'held'
      await itself(again.send)
    }
    return 'sent'
  } finally {
    // A page still holding its thread isn't waited for.
    let timer: NodeJS.Timeout | undefined
    await Promise.race([probe.evaluate(p => p.off()).catch(() => {}), new Promise<void>(done => { timer = setTimeout(done, 1000) })])
      .finally(() => clearTimeout(timer))
    probe.dispose().catch(() => {})
  }
}

/**
 * The brake on what this file does beyond a plain sign-in (leaving a sent code
 * for the app, asking for a code, trying another way), never on the sign-in
 * itself. Wide on purpose: a wrong "no" only means something extra isn't tried.
 * One per login: once off it stays off, the second try included.
 */
type Brake = { sent: boolean; off: boolean }
const LIMIT_WORDS = /too many|rate.?limit|temporarily (limited|locked|blocked|disabled)|(locked|blocked|limited) (out|temporarily)|try again (later|after|in\b)|(failed|login|log-?in|sign.?in) attempts|attempts? (remaining|left)|account (will be |may be |can be |is |has been )?(temporarily )?(locked|blocked)/i
async function mayTryMore(page: Page, brake: Brake): Promise<boolean> {
  if (!brake.off && brake.sent && ((await siteSays(page)) === 'limited'
    || await page.evaluate(src => new RegExp(src, 'i').test((document.body?.innerText || '').slice(0, 5000)), LIMIT_WORDS.source).catch(() => true))) brake.off = true
  return !brake.off
}
/** The access to an account changed in OTPilot during the sign-in: it stops there, nothing more goes in. */
export class AccessChanged extends Error { constructor() { super('The access to this login changed during the sign-in.'); this.name = 'AccessChanged' } }
/** The same page kept drawing the field again: nothing went in. */
export class FieldRedrawn extends Error { constructor() { super('The sign-in field kept changing before OTPilot could fill it.'); this.name = 'FieldRedrawn' } }
/** The sign-in kept sending the browser around the same pages. */
export class RedirectLoop extends Error { constructor() { super('The sign-in kept redirecting.'); this.name = 'RedirectLoop' } }

/** A bot check (Cloudflare, reCAPTCHA, hCaptcha…) standing in front of the page. */
const botCheck = (page: Page) => page.evaluate(() =>
  /just a moment|attention required|verify (?:that )?you are human|prove you(?:’|'| a)re human|are you a robot/i.test(`${document.title} ${(document.body?.innerText || '').slice(0, 3000)}`)
  // Only a check that shows: a solved or invisible captcha frame left in the page isn't one.
  || [...document.querySelectorAll('iframe[src*="challenges.cloudflare.com"], iframe[src*="recaptcha"], iframe[src*="hcaptcha"], #challenge-form, #challenge-stage')]
    // An "invisible" check still puts its puzzle on screen when it isn't sure (Stripe): that one is big. Its badge isn't.
    .some(el => { const r = el.getBoundingClientRect(); const min = /size=invisible/.test(el.getAttribute('src') || '') ? 200 : 30
      return r.width > min && r.height > min && r.bottom > 0 && r.right > 0 && getComputedStyle(el).visibility !== 'hidden' && Number(getComputedStyle(el).opacity) > 0 }),
).catch(() => false)

/**
 * A Cloudflare Turnstile (or similar) check inside the sign-in form, not
 * solved: its widget may be invisible or in a closed shadow root, but its
 * response field is in the page, empty until the check passes. A submit then
 * waits forever, which isn't a site waking up.
 */
export const unsolvedCheck = (page: Page) => page.evaluate(passwordSelector => {
  // Only the sign-in form's own check (the form holding the password field):
  // a sign-up form's unused captcha beside it says nothing about this sign-in.
  const pass = document.querySelector(passwordSelector)
  const scope: ParentNode = pass?.closest('form') || document
  return [...scope.querySelectorAll('input[name="cf-turnstile-response"], input[name="cf_challenge_response"], input[name*="turnstile" i], textarea[name="g-recaptcha-response"], textarea[name="h-captcha-response"]')]
    .some(el => !(el as HTMLInputElement).value)
}, PASSWORD).catch(() => false)

/** The same, for a check outside every form (Stripe's invisible hCaptcha): read only once a sign-in went unanswered. */
const unsolvedOutside = (page: Page) => page.evaluate(() => [...document.querySelectorAll('textarea[name="g-recaptcha-response"], textarea[name="h-captcha-response"], input[name="cf-turnstile-response"]')]
  .some(el => !el.closest('form') && !(el as HTMLInputElement).value)).catch(() => false)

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

/** For what is new only (it clicks or asks on its own): a verification screen by what shows, never one with a sign-out. */
const verificationShown = async (page: Page) => !(await showsSignOut(page)) && page.evaluate(([path, text]) => {
  if (new RegExp(path, 'i').test(location.pathname)) return true
  const heads = [...document.querySelectorAll<HTMLElement>('h1, h2, legend, [role=heading]')].filter(h => h.getClientRects().length > 0 && getComputedStyle(h).visibility !== 'hidden').map(h => h.innerText || '').join(' ')
  return new RegExp(text, 'i').test(`${document.title} ${heads}`)
}, [CHALLENGE_PATH.source, CHALLENGE_TEXT.source]).catch(() => false)

// Keep these in sync with the published sign-in behavior. Some sites call
// their authenticator choice just "Use a verification code".
const APP_OPTION = /authenticator|authentication app|verification app|code from (an?|your|the) app|use (a|an|your) (verification|one-time|security) code|\btotp\b/i
const NOT_APP = /\bsms\b|text message|\btext\b|phone call|\bcall\b|e-?mail|backup|recovery|security key|passkey|push|approve|notification|prompt/i
const MORE_OPTIONS = /more options|other options|another (way|method|option)|different (way|method|option)|other ways|sign in another way|having (trouble|problems)|can.?t use|try another|use something else|switch method/i
// A help menu can mention the factor it replaces ("Can't use your passkey?").
// Only exclude an explicit choice appended to the menu wording ("More options: SMS").
const NOT_OPTIONS = new RegExp(`(?:[:—–]|\\?\\s+)\\s*(?:(?:send|use)\\s+(?:a code (?:via|by)\\s+)?)?(?:${NOT_APP.source})`, 'i')
// With no TOTP granted, a generic verification control is not evidence that
// the user should grant this login access to its authenticator.
const NAMED_APP_OPTION = /\bauthenticator\b|authentication app|verification app|code from (an?|your|the) app|\btotp\b/i
const appOptionVisible = async (page: Page) => (await page.getByRole('button', { name: NAMED_APP_OPTION }).or(page.getByRole('link', { name: NAMED_APP_OPTION })).all())
  .slice(0, 10).reduce(async (found, el) => {
    if (await found) return true
    if (!(await el.isVisible())) return false
    const label = await el.evaluate(node => `${(node as HTMLElement).innerText} ${node.getAttribute('aria-label') || ''}`)
    return !NOT_APP.test(label) && !ALTERNATE_METHOD.test(label) && !/having (trouble|problems)/i.test(label)
  }, Promise.resolve(false)).catch(() => false)

/** Finds the shortest visible matching control, marking it only for an immediate click. */
async function findOption(page: Page, re: RegExp, not: RegExp | null, mark = false, notFull: RegExp | null = null, offersOnly = false): Promise<boolean> {
  const only = offersOnly ? await offerable(page).catch(() => null) : null
  if (offersOnly && !only) return false
  return page.evaluate(([src, notSrc, mark, notFullSrc, only]) => {
    if (mark) document.querySelectorAll('[data-otpilot-pick]').forEach(el => el.removeAttribute('data-otpilot-pick'))
    const want = new RegExp(src, 'i')
    const skip = notSrc ? new RegExp(notSrc, 'i') : null
    // A menu control is blocked when its full text names a prohibited factor,
    // unless it is a help question ("Can't use your passkey?", "Having trouble?").
    const skipFull = notFullSrc ? new RegExp(notFullSrc, 'i') : null
    const helpQuestion = /^(can.?t|having (trouble|problems?)|need help|problem|trouble|forgot|lost|no longer have|(don.?t|can.?t) have)/i
    const shown = (el: Element) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden' }
    const all = [...document.querySelectorAll('a, button, summary, [role=button], [role=link], [role=menuitem], [role=option], [role=radio], [role=tab], li[tabindex], div[tabindex]')]
      .map(el => {
        const visible = ((el as HTMLElement).innerText || '').trim()
        const aria = (el.getAttribute('aria-label') || el.getAttribute('title') || '').trim()
        const t = visible || aria
        return [el, t, visible, aria] as const
      })
      .filter(([el, t, visible, aria]) => {
        if (only && !only.includes(el)) return false
        if (!t || t.length > 140 || !want.test(t)) return false
        if (skip && skip.test(`${t} ${aria}`)) return false
        if (!shown(el)) return false
        if (skipFull) {
          // Block if either visible text or aria-label names a prohibited factor.
          // A help question ("Can't use your passkey?") is only an exception when
          // the same string is the help question — it doesn't excuse an explicit
          // action named in the other attribute.
          const visibleBlocked = !!visible && skipFull.test(visible) && !(visible.endsWith('?') && helpQuestion.test(visible))
          const ariaBlocked = !!aria && skipFull.test(aria) && !(aria.endsWith('?') && helpQuestion.test(aria))
          if (visibleBlocked || ariaBlocked) return false
        }
        return true
      })
      .map(([el, t]) => [el, t] as const)
      .sort((a, b) => a[1].length - b[1].length)
    if (!all.length) return false
    if (mark) all[0][0].setAttribute('data-otpilot-pick', '')
    return true
  }, [re.source, not?.source ?? null, mark, notFull?.source ?? null, only] as const).catch(() => false)
}

async function clickOption(page: Page, re: RegExp, not: RegExp | null, notFull: RegExp | null = null, offersOnly = false): Promise<boolean> {
  if (!(await findOption(page, re, not, true, notFull, offersOnly))) return false
  return page.locator('[data-otpilot-pick]').first().click({ timeout: 5000 }).then(() => true, () => false)
}

/**
 * After "Try another way": waits (up to 5 s) for the list of methods to show
 * an authenticator choice, a code field, or another page to finish loading.
 * Never clicks anything.
 */
export const methodsWait = { ms: 5_000 }
async function methodsShown(page: Page): Promise<boolean> {
  const url = page.url()
  const until = Date.now() + methodsWait.ms
  while (Date.now() < until) {
    if (page.url() !== url) await page.waitForLoadState('domcontentloaded', { timeout: 5_000 }).catch(() => {})
    if ((await findOption(page, APP_OPTION, NOT_APP)) || (await codeField(page).catch(() => null))) return true
    await page.waitForTimeout(150)
  }
  debug('methods list: not shown')
  return false
}

// One click per iteration. After opening options, the caller rechecks the
// account, the fields, and manual blockers before clicking anything else.
// `named`: leaving a sent code, only an option naming the app: "Use a verification code" could send another.
async function switchToApp(page: Page, allowMenu: boolean, named = false): Promise<'app' | 'menu' | null> {
  const url = page.url()
  if (await clickOption(page, named ? NAMED_APP_OPTION : APP_OPTION, NOT_APP)) return 'app'
  // A menu control is only clicked if its full text does not name a prohibited
  // factor (NOT_APP): "Try another way with SMS" or "Try another passkey" must
  // not be treated as navigation. Help questions ("Can't use your passkey?") are
  // allowed because findOption's helpQuestion exception covers them.
  if (allowMenu && page.url() === url && await clickOption(page, MORE_OPTIONS, NOT_OPTIONS, NOT_APP)) return 'menu'
  return null
}

/**
 * A code field whose page says the code was sent somewhere (an email, a text
 * message): not the authenticator app's, so the 2FA code never goes in it.
 * Read from what the page shows near the field (headings, labels, the text
 * around it), the way a person reads it.
 */
const CODE_SENT = /(we('ve| have)?|just) (sent|e-?mailed|texted)|(code|link) (was |has been )?(sent|e-?mailed|texted)|check your (e-?mail|inbox|phone|messages)|sent (a|an|the|your) [^.\n]{0,40}(code|link)|enter the code (we|that was) sent|code (sent )?to (your )?(e-?mail|inbox|phone)|in your (e-?mail|inbox)/i
const PHONE_APPROVAL = /\btap (yes|the (matching )?number|\d{1,3}\b)|\bapprove (the |this )?(sign[- ]?in|log[- ]?in|request|notification)\b[^.\n]{0,40}\b(phone|device|app)\b|\bapprove\b[^.\n]{0,20}\bon your (phone|device)\b|\bsent (a|the) (push )?notification\b/i
const DELIVERED: ReadonlySet<HumanStep> = new Set(['email', 'sms', 'delivered_code'])
/**
 * Whether the page waits for an approval on the phone. Only a name for the
 * message and the reason, asked once the sign-in has stopped: it changes
 * nothing of what is waited for or confirmed.
 */
const awaitsPhone = async (page: Page) => !(await firstVisible(page, `${PASSWORD}, ${MASKED_OTP}, ${USER}`)) && !(await codeField(page))
  && !(await showsSignOut(page)) && page.evaluate(([phone, path, text]) => {
    const heads = [...document.querySelectorAll<HTMLElement>('h1, h2, legend, [role=heading]')].filter(h => h.getClientRects().length > 0 && getComputedStyle(h).visibility !== 'hidden').map(h => h.innerText || '').join('\n')
    const verifying = new RegExp(path, 'i').test(location.pathname) || new RegExp(text, 'i').test(`${document.title} ${heads}`)
      || /check your (phone|device)|approve (the |this )?sign[- ]?in/i.test(`${document.title}\n${heads}`)
    return verifying && new RegExp(phone, 'i').test(`${heads}\n${(document.body?.innerText || '').slice(0, 4000)}`)
  }, [PHONE_APPROVAL.source, CHALLENGE_PATH.source, CHALLENGE_TEXT.source]).catch(() => false)

async function fieldDelivery(field: Locator, codeContext = true): Promise<HumanStep | undefined> {
  await fillHooks.beforeIdentify?.(field.page())
  return field.evaluate((el, { codeContext, maskedOtpSelector, appCode, appOnPhone, alternate }) => {
    if (!(el instanceof HTMLInputElement)) return undefined
    const maskedOtp = el.matches(maskedOtpSelector)
    const labelled = (el.getAttribute('aria-labelledby') || '').trim().split(/\s+/).slice(0, 5)
      .map(id => document.getElementById(id)?.textContent || '').join(' ')
    const hints = [el.getAttribute('aria-label'), el.placeholder, labelled,
      ...[...(el.labels || [])].slice(0, 5).map(label => label.textContent)]
      .map(text => (text || '').replace(/\s+/g, ' ').slice(0, 250))
    // A masked input is not necessarily a password. Require a code cue before
    // interpreting its channel labels (e.g. "Email account password" isn't a code).
    if (!codeContext && !maskedOtp && !hints.some(text => /\b(?:code|passcode|otp|pin)\b/i.test(text))) return undefined
    const email = hints.some(text => /\b(?:e-?mail(?:ed)?|inbox)\b/i.test(text))
    const sms = hints.some(text => /\b(?:sms|text message|texted|by text|text (?:code|passcode|otp|pin))\b|\b(?:sent|delivered) to (?:your |the )?(?:mobile )?phone\b/i.test(text))
    if (email || sms) return email === sms ? 'delivered_code' : email ? 'email' : 'sms'
    // A phone can host an authenticator app. Unqualified or conflicting phone
    // language still takes the manual path; explicit delivery always wins.
    const affirmativeApp = new RegExp(`${appCode}|${appOnPhone}`, 'i')
    const alternative = new RegExp(`${alternate}|\\b(?:or|backup)\\b`, 'i')
    if (hints.some(text => /\bphone\b/i.test(text) && (!affirmativeApp.test(text) || alternative.test(text)))) return 'delivered_code'
    return undefined
  }, { codeContext, maskedOtpSelector: MASKED_OTP, appCode: AUTHENTICATOR_CODE.source, appOnPhone: APP_ON_PHONE.source, alternate: ALTERNATE_METHOD.source }, { timeout: 1000 }).catch(() => {
    throw new FieldUnread()
  })
}

/** The field to identify was gone (the page navigated, or drew it again): the page is looked at again. */
class FieldUnread extends SignInRefused {
  constructor() { super('site_error', 'The sign-in field changed before OTPilot could identify it. Check the site yourself.') }
}
/** An unread field where nothing is filled next: nothing seen. */
const unread = (e: unknown) => { if (e instanceof FieldUnread) return undefined; throw e }
/**
 * Runs `look` again, from reading the page anew, when the field it was reading
 * changed under it (twice at most): nothing is filled or sent from what was read
 * before. Still unread then: that error.
 */
async function lookAgain<T>(look: () => Promise<T>, loaded: () => Promise<void>): Promise<T> {
  for (let n = 0; ; n++) {
    try { return await look() } catch (e) {
      if (!(e instanceof FieldUnread) || n >= 2) throw e
      debug('the page changed while its field was read: looking again')
      await loaded()
    }
  }
}

export async function humanStep(page: Page, provider: boolean, signInForm: boolean, field: Locator | null = null, masked: Locator | null = null): Promise<HumanStep | undefined> {
  if (await botCheck(page)) return 'captcha'
  // The actual inputs win over unrelated page copy. Check the password
  // candidate even when its masking is the only reason it was selected.
  const maskedDelivery = masked && await fieldDelivery(masked, false)
  if (maskedDelivery) return maskedDelivery
  const delivery = field && await fieldDelivery(field)
  if (delivery) return delivery
  return Promise.resolve(fillHooks.beforeRead?.(page)).then(() => page.evaluate(({ sent, provider, signInForm, hasCodeField }) => {
    const shown = (el: HTMLElement) => el.getClientRects().length > 0 && getComputedStyle(el).visibility === 'visible'
    const headings = [...document.querySelectorAll<HTMLElement>('h1, h2, legend, [role=heading]')]
      .filter(shown).map(h => h.innerText.slice(0, 200)).slice(0, 12).join('\n')
    // Inspect only visible evidence. An authenticator link beside a delivery
    // prompt does not make the delivered code an authenticator input.
    const instructions = (document.body?.innerText || '').slice(0, 4000)
    const delivery = new RegExp(sent, 'i')
    const titled = [document.title.slice(0, 250), ...headings.split('\n')].filter(s => delivery.test(s)
      || (hasCodeField && /\b(?:email|e-mail|sms|text message)\b.{0,30}\b(?:code|verification)\b|\b(?:code|verification)\b.{0,30}\b(?:email|e-mail|sms|text message)\b/i.test(s)))
    // Inline instructions and a Resend control can share one line. Keep the
    // delivery evidence, and treat Resend beside a code as a separate signal:
    // an authenticator generates its own codes, the site can't resend one.
    const instructionsWithDelivery = instructions.split('\n').filter(line => delivery.test(line))
    const resend = hasCodeField && /\bresend(?:\s+(?:(?:the|my|a)\s+)?(?:email|e-mail|sms|text|code|link))?\b/i.test(instructions)
    const evidence = [...titled, ...instructionsWithDelivery]
    if ((!signInForm || titled.length > 0) && (evidence.length || resend)) {
      const channel = [...evidence, ...(resend ? instructions.split('\n').filter(line => /\bresend\b/i.test(line)) : [])]
      const email = channel.some(line => /e-?mail|inbox/i.test(line))
      const sms = channel.some(line => /\bsms\b|text(?:ed| message)|phone|messages/i.test(line))
      return email === sms ? 'delivered_code' : email ? 'email' : 'sms'
    }
    const controls = [...document.querySelectorAll<HTMLElement>('button, [role=button], input[type=submit]')].filter(shown)
      .slice(0, 40).map(b => (b.innerText || b.getAttribute('value') || b.getAttribute('aria-label') || '').trim().slice(0, 80))
    const passkey = /(?:sign\s*in|continue|verify|use).{0,35}(?:passkey|security key)|^(?:passkey|security key)(?: authentication)?$/im
    if (!signInForm && (passkey.test(headings) || (/two.factor|verif|authentication/i.test(headings) && controls.some(label => passkey.test(label))))) return 'passkey'
    if (provider && !signInForm && /(?:permission|consent|authorize|access to your)/i.test(headings)
      && controls.some(label => /^(allow|authorize(?: .{1,40})?|accept|grant access|continue)$/i.test(label))) return 'oauth_consent'
    return undefined
  }, { sent: CODE_SENT.source, provider, signInForm, hasCodeField: !!field })).catch(() => {
    // Gone while it was read (a navigation): not "nothing to do here", the next page may ask for another code.
    throw new FieldUnread()
  })
}

/** An actual authenticator input, not a generic OTP field or an alternative link. */
async function authenticatorField(field: Locator): Promise<boolean> {
  return field.evaluate((el, { appCode, appOnPhone, alternate }) => {
    if (!(el instanceof HTMLInputElement)) return false
    const app = /^(?:(?:use|open) (?:your|the) )?(?:authenticator|authentication|verification) app[.!]?$/i
    const affirmativeApp = new RegExp(`${appCode}|${appOnPhone}`, 'i')
    const elsewhere = new RegExp(alternate, 'i')
    const shows = (x: HTMLElement) => x.getClientRects().length > 0 && getComputedStyle(x).visibility === 'visible'
    const text = (x: HTMLElement) => {
      const walker = document.createTreeWalker(x, NodeFilter.SHOW_TEXT, { acceptNode(node) {
        const parent = node.parentElement
        return parent && shows(parent) && !parent.closest('a, button, [role=button], [role=link]')
          ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT
      } })
      let out = '', node: Node | null
      while (out.length < 250 && (node = walker.nextNode())) out += ` ${node.textContent || ''}`
      return out.slice(0, 250)
    }
    const refs = (attr: string) => (el.getAttribute(attr) || '').split(/\s+/).slice(0, 5)
      .map(id => document.getElementById(id)).filter((x): x is HTMLElement => !!x && shows(x)).map(text)
    const labels = [...(el.labels || [])].filter(shows).map(text)
    const headers = [...document.querySelectorAll<HTMLElement>('h1, h2, legend, [role=heading]')].filter(shows).slice(0, 12).map(text)
    const hints = [document.title.slice(0, 250), el.getAttribute('aria-label'), el.placeholder,
      ...refs('aria-labelledby'), ...refs('aria-describedby'), ...labels, ...headers]
    return [el.id, el.name].some(s => /^(?:app[_-]?)?totp(?:[_-]?code)?$/i.test(s))
      || hints.some(s => s && !elsewhere.test(s) && (app.test(s.trim()) || affirmativeApp.test(s.trim())))
  }, { appCode: AUTHENTICATOR_CODE.source, appOnPhone: APP_ON_PHONE.source, alternate: ALTERNATE_METHOD.source }, { timeout: 1000 }).catch(() => false)
}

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
  google: { name: 'Google', hosts: ['accounts.google.com'], domains: ['google.com', 'google.*', 'gmail.com', 'youtube.com'], cookies: /(^|\.)google\.[a-z.]+$|(^|\.)youtube\.com$|(^|\.)gstatic\.com$/, button: /(continue|sign ?in|log ?in|sign ?up) (with|using|via) google( workspace)?\b|^google( workspace)?( ?[・·•|–—-] ?g ?suite)?$|^g ?suite$/i },
  github: { name: 'GitHub', hosts: ['github.com'], domains: ['github.com'], cookies: /(^|\.)github\.com$/, button: /(continue|sign ?in|log ?in|sign ?up) (with|using|via) github( enterprise)?\b|^github( enterprise)?$/i },
} as const
export type SsoProvider = keyof typeof SSO_PROVIDERS
export type SsoAccount = { provider: SsoProvider; item: VaultItem }

/**
 * The provider whose sign-in page this is: its host exactly one of the
 * provider's sign-in hosts, over HTTPS. Never a look-alike
 * (accounts.google.com.example, accounts-google.com, a subdomain of it).
 */
export function providerAt(url: string): SsoProvider | null {
  let u: URL
  try { u = new URL(url) } catch { return null }
  if (u.protocol !== 'https:' || u.username || u.password) return null
  const host = u.hostname.toLowerCase()
  for (const [id, def] of Object.entries(SSO_PROVIDERS) as [SsoProvider, (typeof SSO_PROVIDERS)[SsoProvider]][]) {
    if ((def.hosts as readonly string[]).includes(host)) return id
  }
  return null
}

/**
 * A sign-in that reached a provider's page where none of the accounts it
 * holds may sign in: what the user changes in OTPilot. `allowed`: the login
 * signs in with that provider (no provider account came with it).
 */
export function providerNote(p: SsoProvider, allowed: boolean): string {
  const name = SSO_PROVIDERS[p].name
  return allowed
    ? `This login signs in with ${name}, but this agent has no ${name} login it may use. Ask the user to give this agent access to their ${name} login in OTPilot (Agents → this agent → + Add account), then try again. Nothing was filled on ${name}.`
    : `The site sent the sign-in to ${name}, and this login doesn't sign in there. Ask the user to open ${allowPath(name)} and give this agent their ${name} login, then try again. Nothing was filled on ${name}.`
}

/** The provider whose own domains hold this page's host (accounts.google.com, mail.google.com, github.com…), at a dot. */
export function providerDomainAt(url: string): SsoProvider | null {
  let host: string
  try { host = new URL(url).hostname.toLowerCase() } catch { return null }
  for (const [id, def] of Object.entries(SSO_PROVIDERS) as [SsoProvider, (typeof SSO_PROVIDERS)[SsoProvider]][]) {
    if ((def.domains as readonly string[]).some(d => Vault.onProviderDomain(host, d))) return id
  }
  return null
}

/**
 * The provider a login belongs to when every saved site of it is that
 * provider's (its sign-in host, or its own domains) and it covers the
 * provider's sign-in host: a direct Google or GitHub login. Null for an app's
 * login, a mixed one, one holding two providers, or one only of the
 * provider's other domains (youtube.com).
 */
export function ownProviderOf(urls: string[]): SsoProvider | null {
  const list = (urls || []).map(u => String(u).trim()).filter(Boolean)
  if (!list.length) return null
  const of = new Set(list.map(u => Vault.providerOfPattern(u)))
  if (of.size !== 1) return null
  const [p] = [...of]
  if (!p || !Object.hasOwn(SSO_PROVIDERS, p)) return null
  // Every site on the provider's explicit own domains (its sign-in host, or
  // PROVIDER_EXPORT_DOMAINS): never what `google.*` lets through (google.com.zz).
  const hostOf = (u: string) => u.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').split(/[/?#]/)[0].replace(/:\d+$/, '').toLowerCase().replace(/^\*\./, '')
  if (!list.every(u => onProviderExportDomain(hostOf(u), p as SsoProvider))) return null
  // It signs in on the provider itself: it covers the provider's sign-in host
  // (a YouTube- or Gmail-only login may still sign in "with Google").
  return SSO_PROVIDERS[p as SsoProvider].hosts.some(h => Vault.loginCoversHost(list, h)) ? p as SsoProvider : null
}

/**
 * The provider's own domains a direct sign-in may END on and export from: an
 * explicit list, never a pattern. providerDomainAt's `google.*` (any one- or
 * two-label ending: google.com.zz too) only restricts (mixed logins, nothing
 * filled); it never authorizes a session.
 */
export const PROVIDER_EXPORT_DOMAINS: Record<SsoProvider, readonly string[]> = { google: ['google.com'], github: ['github.com'] }
/** Whether `host` is one of `p`'s explicitly listed own domains, or a subdomain of one at a dot. */
export const onProviderExportDomain = (host: string, p: SsoProvider) => {
  const h = host.replace(/^\./, '').toLowerCase()
  return PROVIDER_EXPORT_DOMAINS[p].some(d => h === d || h.endsWith(`.${d}`))
}

/** A direct provider sign-in's export: only the cookies and origins on `p`'s explicitly listed own domains. */
export function keepProviderOwn(state: StorageState, p: SsoProvider): StorageState {
  return {
    cookies: state.cookies.filter(c => onProviderExportDomain(c.domain, p)),
    origins: state.origins.filter(o => { try { const u = new URL(o.origin); return u.protocol === 'https:' && onProviderExportDomain(u.hostname, p) } catch { return false } }),
  }
}

/** A login holding both a site and a provider's sign-in reached the provider: what the user does. */
export const mixedNote = (title: string, sites: string[], provider: string) =>
  `"${title || 'This login'}" mixes ${sites.join(', ')} with ${provider}. Ask the user to open it in OTPilot and choose Separate…, then try again. Nothing was filled on ${provider}.`

/** Test seam: runs after a field's page was checked and before it is filled (never set outside tests). */
export const fillHooks: { whileWaiting?: (page: Page) => Promise<void>; beforeRead?: (page: Page) => Promise<void>; beforeCode?: (page: Page) => Promise<void>; beforeIdentify?: (page: Page) => Promise<void>; beforeFill?: (page: Page) => Promise<void>; beforeKey?: (page: Page, index: number) => Promise<void>; beforeType?: (page: Page, index: number) => Promise<void> } = {}

/** How many times a page may come back, and how many pages may go by, before it is a redirect loop. */
export const loopLimits = { sameUrl: 4, pages: 40 }

const loopback = (hostname: string) => /^(localhost|127(\.\d+){3}|\[::1\])$/i.test(hostname) || /\.localhost$/i.test(hostname)

export function loginUrl(input: string): string {
  if (/^[a-z][a-z\d+.-]*:\/\//i.test(input)) return input
  const address = input.replace(/^\*\./, '')
  const candidate = new URL(`https://${address}`)
  return loopback(candidate.hostname) ? new URL(`http://${address}`).href : candidate.href
}

/** Steps (never values) to stderr with OTPILOT_DEBUG=1, for a sign-in that misbehaves. */
const debug = (m: string) => { if (process.env.OTPILOT_DEBUG) process.stderr.write(`[otpilot] ${new Date().toISOString().slice(11, 23)} ${m}\n`) }
const debugPage = (url: string) => /^https?:\/\//i.test(url) ? bare(url) : '(non-web page)'

/** Whether this machine can show a window (a VPS usually can't). */
export const screen = { available: () => process.platform !== 'linux' || !!(process.env.DISPLAY || process.env.WAYLAND_DISPLAY) }

/**
 * The sign-in methods a page of the site offers, by what shows: a password
 * field, and buttons / links whose whole label names a method. Only the
 * method's name comes back, never anything read from the page.
 */
const OFFERS: [Method, RegExp][] = [
  ['password', PASSWORD_WAY],
  ['google', SSO_PROVIDERS.google.button],
  ['github', SSO_PROVIDERS.github.button],
  ['apple', /(continue|sign ?in|log ?in|sign ?up) (with|using|via) apple\b|^apple$/i],
  ['microsoft', /(continue|sign ?in|log ?in|sign ?up) (with|using|via) (microsoft|azure)\b|^microsoft$/i],
  ['email_code', /magic link|(e-?mail|send) (me )?(a |an )?(sign-?in |log-?in |one-?time )?(code|link)|(continue|sign ?in|log ?in) with (a |an )?(e-?mail(ed)? )?(code|link)/i],
  ['sms_code', /^text me\b|^sms$|(send|get) (me )?(a |an )?(code )?(by |via )?sms\b|(continue|sign ?in|log ?in) (with|by) (your )?(phone|sms)\b/i],
  ['authenticator', /\bauthenticator\b|authentication app|verification app/i],
  ['passkey', /^(passkey|security key)$|(continue|sign ?in|log ?in|verify|use) (with |using )?(a |your )?(passkey|security key)\b/i],
]
// A bare name ("GitHub", "Google Workspace") is as often a link about something else.
const BARE_NAME = /^(google|github|apple|microsoft)( workspace| enterprise)?( ?[・·•|–—-] ?g ?suite)?$|^g ?suite$/i

/** What a click or an offer may be: shared by findOption and offerable. */
const CLICKABLE = 'a, button, summary, [role=button], [role=link], [role=menuitem], [role=option], [role=radio], [role=tab], li[tabindex], div[tabindex], input[type=submit], input[type=button]'

/**
 * The controls that may be a sign-in method, as references (nothing is written
 * on the page): one in a footer or navigation only when it says what it does
 * and sits with the sign-in; a link that only names a company only beside the
 * sign-in form or when it leads to a sign-in.
 */
const offerable = (page: Page) => page.evaluateHandle(([bare, clickable]) => {
  const FIELDS = 'input[type="password"], input[type="email"], input[autocomplete~="username"]'
  const nearForm = (el: Element) => {
    // Inside it, or right beside it (a gateway's buttons above its email form).
    if (el.closest('form') || [el.previousElementSibling, el.nextElementSibling].some(x => x?.matches('form') && x.querySelector(FIELDS))) return true
    for (let n = el.parentElement, i = 0; n && n !== document.body && i < 4; n = n.parentElement, i++)
      if (n.querySelector(FIELDS)) return true
    return false
  }
  const toSignIn = (el: Element) => { const href = el.getAttribute('href'); return !!href && /auth|connect|sso|log-?in|sign-?in|session|saml/i.test(href) }
  return [...document.querySelectorAll(clickable)].filter(el => {
    const label = ((el as HTMLElement).innerText || el.getAttribute('value') || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim()
    const named = new RegExp(bare, 'i').test(label)
    // The card's own footer is part of the sign-in; the page's isn't.
    const chrome = el.closest('footer, nav, [role=contentinfo], [role=navigation]')
    if (chrome && (named || !nearForm(chrome))) return false
    return !(named && el.matches('a, [role=link]') && !nearForm(el) && !toSignIn(el))
  })
}, [BARE_NAME.source, CLICKABLE] as const)

async function offeredOn(page: Page, into: Set<Method>): Promise<void> {
  const controls = await offerable(page).catch(() => null)
  if (!controls) return
  const found = await page.evaluate(([offers, password, controls]) => {
    const shown = (el: Element) => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== 'hidden'
    const labels = controls.filter(shown).slice(0, 80)
      .map(el => ((el as HTMLElement).innerText || el.getAttribute('value') || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim())
      .filter(l => l && l.length <= 80)
    const out = offers.filter(([, src]) => labels.some(l => new RegExp(src, 'i').test(l))).map(([m]) => m)
    if ([...document.querySelectorAll(password)].some(shown)) out.push('password')
    return out
  }, [OFFERS.map(([m, re]) => [m, re.source] as const), PASSWORD, controls] as const).catch(() => [] as Method[])
  await controls.dispose().catch(() => {})
  for (const m of found) into.add(m)
}

/** How long a visible window waits for the person to clear a bot check. */
export const humanWait = { ms: 180_000 }

/**
 * Signs in to `item`'s site and returns the session (filtered, in memory).
 * Nothing is written here. Headless by default. An explicitly visible call
 * can pause for the person, never retry.
 */
type BrowserOptions = { url?: string; show?: boolean | 'auto'; sso?: SsoAccount[]
  /** Providers this login signs in with (its grant's scope.sso), even when no provider account came with it. */
  ssoAllowed?: SsoProvider[]
  npmRecovery?: () => Promise<string | null>
  /** The recovery code went into the page and was submitted. */
  npmWritten?: () => void
  signal?: AbortSignal; progress?: LoginProgress
  /** Asks the user for the authenticator code an account's copy lacks (the site's, or the provider's) and waits: the new copy's, or null. */
  needTotp?: (provider: SsoProvider | null) => Promise<VaultItem['totp'] | null>
  /** Throws (AccessChanged) when the access to what is being used changed: asked after a wait, before going on. */
  stillAllowed?: () => Promise<void> }

export async function browserLogin(item: VaultItem, opts: BrowserOptions): Promise<LoginResult> {
  const brake: Brake = { sent: false, off: false }
  if (opts.signal?.aborted) return cancelled(item.urls[0] ?? '')
  const headless = opts.show !== true || !screen.available()
  let result = await attempt(item, opts, headless, {}, brake)
  // Never in a window: the person was just waited for there, and another one isn't opened on its own.
  if (headless && !opts.signal?.aborted) result = await otherWay(item, opts, result, brake)
  if (opts.signal?.aborted) return cancelled(result.url)
  if (opts.show === true && !screen.available() && result.status === 'needs_user') result.note += ' This machine has no display, so no window could be shown.'
  return result
}

/**
 * The first method didn't get there and another one this agent may use is on
 * the page: tried once, with the copies already open (the same use), in a
 * fresh browser with every check again. Only after a code sent to the user, a
 * passkey, a stop at the provider or a rejected password; never after a
 * captcha or a limit, and nothing already sent is sent again.
 */
export async function otherWay(item: VaultItem, opts: BrowserOptions, first: LoginResult, brake: Brake = { sent: false, off: false }): Promise<LoginResult> {
  const seen = first.methods
  if (!seen || seen.halted || brake.off || first.status !== 'needs_user' || first.cancelled || first.addSite || first.needs) return first
  const tried = new Set(seen.tried)
  const usedProvider = tried.has('google') || tried.has('github')
  const reason = first.why === 'code_sent' && first.intervention !== 'captcha' ? 'the site sent a code to the user'
    : first.intervention === 'passkey' ? 'the site asked for a passkey'
    : first.intervention === 'phone_approval' ? 'the site asked for an approval on the phone'
    : first.why === 'sso_step' && usedProvider && seen.atProvider ? 'the sign-in stopped at the provider'
    : first.why === 'wrong_password' ? 'the site rejected the password' : null
  if (!reason) return first
  const own = ownProviderOf(item.urls || [])
  const password = !tried.has('password') && !!Vault.getValue(item, 'password') && seen.offered.includes('password')
  const provider = password || usedProvider ? undefined : (opts.sso || []).find(s => s.provider !== own && seen.offered.includes(s.provider))
  if (!password && !provider) return first
  const method: Method = provider?.provider ?? 'password'
  debug(`trying another way: ${method}`)
  // A code the site already got is never sent again (a provider's code is another account's).
  const same = seen.siteCodeSent ? { ...item, totp: null } : item
  const sso = provider ? [provider] : []
  const ssoAllowed = [...(opts.ssoAllowed || []), ...(opts.sso || []).map(s => s.provider)]
  const label = method === 'password' ? 'the password' : SSO_PROVIDERS[method as SsoProvider].name
  let second: LoginResult
  try {
    // The first try may have waited (a code asked for): the access again, before a second browser.
    await opts.stillAllowed?.()
    // (nor asked for: the account has it)
    second = await attempt(same, { ...opts, sso, ssoAllowed, ...(same === item ? {} : { needTotp: undefined }) }, true,
      { second: true, ...(provider ? { providerOnly: true } : { usernameSent: seen.usernameSent }) }, brake)
  } catch (e) {
    // A failure of the second try never hides what the first one found.
    if (opts.signal?.aborted || e instanceof AccessChanged) throw e
    debug('the other way failed')
    return { ...first, note: `${first.note} OTPilot also tried ${label} once; that didn't finish either.` }
  }
  const after = second.methods
  const sent = [...(first.sent || []), ...(second.sent || [])]
  const methods: SignInMethods = {
    offered: [...new Set([...seen.offered, ...(after?.offered || [])])],
    tried: [...new Set([...seen.tried, ...(after?.tried || [])])],
    halted: !!after?.halted,
    ...(after?.limited ? { limited: true } : {}),
    ...(seen.atProvider ? { atProvider: true } : {}),
    ...(seen.missing ? { missing: true } : {}),
    ...(seen.lacking ? { lacking: seen.lacking } : {}),
  }
  // The other way wasn't there after all: the first answer stands.
  if (!second.cancelled && second.status !== 'signed_in' && !after?.tried.includes(method)) return { ...first, sent, methods: { ...methods, halted: methods.halted } }
  // It asked for something this account lacks: that, and whose it is, is the answer.
  if (second.needs) return { ...second, sent, methods, note: `${first.note} OTPilot also tried ${label}. ${second.note}` }
  if (second.status === 'signed_in') return { ...second, sent, methods, note: [`Signed in with ${label}: the first way didn't finish (${reason}).`, second.note].filter(Boolean).join(' ') }
  if (second.cancelled || second.addSite || second.why === 'limited' || second.why === 'bot_check' || second.why === 'wrong_password') return { ...second, sent, methods }
  return { ...first, sent, methods, note: `${first.note} OTPilot also tried ${label} once; that didn't finish either.` }
}

const cancelled = (url: string): LoginResult => ({ status: 'needs_user', url: bare(url), title: '', cancelled: true, note: 'Cancelled.' })

/** Closes the browser; one that hasn't closed after 5 s is ended. */
async function closeBrowser(handle: BrowserHandle | undefined): Promise<void> {
  if (!handle) return
  let timer: NodeJS.Timeout | undefined
  const closed = await Promise.race([
    handle.browser.close().then(() => true, () => true),
    new Promise<false>(r => { timer = setTimeout(() => r(false), 5_000); timer.unref() }),
  ])
  clearTimeout(timer)
  if (!closed && handle.pid) {
    try { process.kill(handle.pid, 'SIGKILL') } catch { /* already gone */ }
  }
}

type Way = { providerOnly?: boolean; usernameSent?: boolean; second?: boolean }

/** One sign-in in its own browser, with what its pages offered and what it used. */
async function attempt(item: VaultItem, opts: BrowserOptions, headless: boolean, way: Way, brake: Brake): Promise<LoginResult> {
  const facts: SignInMethods = { offered: [], tried: [], halted: false }
  const result = await signInOnce(item, opts, headless, way, brake, facts)
  return { ...result, methods: facts }
}

async function signInOnce(item: VaultItem, opts: BrowserOptions, headless: boolean, way: Way, brake: Brake, facts: SignInMethods): Promise<LoginResult> {
  let requestedRecovery = false
  const offered = new Set<Method>()
  const methodsUsed = new Set<Method>()
  // A username submitted on its own, a limit (HTTP 429) and a lack the user can fix.
  let usernameSent = false
  let missing = false
  let sawPage: Page | undefined
  // Nobody at the page. With a window the person is acting, and the sign-in is a plain one:
  // nothing here leaves a sent code, asks for a code mid sign-in or tries another way.
  const alone = headless
  const canRequestRecovery = (page: Page) => !!opts.npmRecovery && !requestedRecovery && new URL(page.url()).origin === NPM_RECOVERY_ORIGIN
  // After a submit: in a visible window a bot check showing up then is the
  // person's to clear, so it waits for them (never submitting again).
  // One deadline for all the waiting on the person, wherever it starts.
  let humanUntil = 0
  const humanLeft = () => (humanUntil ||= Date.now() + humanWait.ms) - Date.now()
  // Main-frame navigations still waiting for their response: a submit's
  // response is what sets the session cookie, so nothing is looked at or
  // saved while one is under way.
  let navs = 0
  let navsStarted = 0
  // The page's own requests (fetch / XHR) still waiting: a sign-in answered
  // by an API, not a navigation, is under way while one is.
  const calls = new Set<import('playwright-core').Request>()
  // The addresses (without query) the page has asked for by GET from a script.
  const asked = new Set<string>()
  // The last submit gave up while the site was still working on it.
  const wait: { slow?: boolean } = {}
  let looping = false
  // Redirect loops: the same page coming back again and again, or no end to
  // the pages, with nothing done meanwhile. Counted per main-frame navigation
  // request since OTPilot (or the person) last acted: a fill, a submit, a
  // click, each turn of the wait for the person.
  const seenPages = new Map<string, number>()
  let pagesSeen = 0
  const resetLoop = () => { seenPages.clear(); pagesSeen = 0 }
  let loopSeen: () => void = () => {}
  const loopDetected = new Promise<void>(r => { loopSeen = r })
  const settled = async (page: Page) => {
    const until = Date.now() + 20_000
    while (navs > 0 && Date.now() < until && !looping) await page.waitForTimeout(100)
    if (looping) throw new RedirectLoop()
    await page.waitForLoadState('load', { timeout: 10_000 }).catch(() => {})
  }
  const submitted = async (page: Page, field: Locator, next: string | null) => {
    const sub = { pending: () => calls.size, out: wait, interrupt: async () => !!accountAt(page.url())
      // Unread here is the page leaving: moveOn sees that itself.
      && (!!(await manualStep(page).catch(unread)) || !!(await siteSays(page)) || await unsolvedCheck(page)) }
    const moved = await moveOn(page, field, next, submitWait.ms, sub)
    await settled(page)
    return moved
  }
  // Only on the account's sites, and only over HTTPS — plain HTTP just for a
  // loopback host (localhost, 127.x, ::1, *.localhost).
  const coveredBy = (acct: VaultItem, url: string) => {
    try {
      const u = new URL(url)
      const secure = u.protocol === 'https:' || (u.protocol === 'http:' && loopback(u.hostname))
      return secure && !u.username && !u.password && Vault.loginCoversHost(acct.urls, u.hostname)
    } catch { return false }
  }
  const covers = (url: string) => coveredBy(item, url)
  // "Sign in with Google / GitHub", once clicked (or once the site sent the
  // browser there itself): the provider's account fills only on the
  // provider's own sign-in host, and only if it covers it too.
  let ssoUsed: SsoAccount | null = null
  const ssoCovers = (url: string) => !!ssoUsed && providerAt(url) === ssoUsed.provider && coveredBy(ssoUsed.item, url)
  // A login that signs in with this provider (the user allowed it for this
  // agent): its own credentials never go to the provider's sign-in page,
  // even while its saved sites still list it.
  // A login that is the provider's own (Google's login) never signs in "with"
  // that provider: a "Sign in with Google" left in its scope is ignored, so it
  // fills its own sign-in.
  const ownProvider = ownProviderOf(item.urls || [])
  const ssoAccounts = (opts.sso || []).filter(s => s.provider !== ownProvider)
  const ssoAllowed = new Set<SsoProvider>([...(opts.ssoAllowed || []), ...ssoAccounts.map(s => s.provider)].filter(p => p !== ownProvider))
  // A login holding a provider's sign-in beside another site (app.example.com
  // and accounts.google.com) without signing in with it: its credentials never
  // go to the provider (the user separates them in OTPilot first). A login
  // that is only the provider's (a direct Google sign-in) isn't mixed.
  const mixed = Vault.mixedProviders(item.urls || []).filter(m => Object.hasOwn(SSO_PROVIDERS, m.provider) && !ssoAllowed.has(m.provider as SsoProvider))
  const mixedWith = new Set<SsoProvider>(mixed.map(m => m.provider as SsoProvider))
  // Each page's role, by its origin: the site (this login's credentials) or
  // the provider (the provider's account). Never anything elsewhere. A login
  // that still lists the provider among its sites fills nothing on the
  // provider's domains until the user separates them (or it signs in with it).
  const accountAt = (url: string): VaultItem | null => {
    const p = providerAt(url)
    if (p && ssoCovers(url)) return ssoUsed!.item
    // Nowhere on the provider's own domains (its sign-in and the rest):
    // that's the provider's, not this login's.
    const own = providerDomainAt(url)
    if (own && (ssoAllowed.has(own) || mixedWith.has(own))) return null
    return covers(url) ? item : null
  }
  // The provider's sign-in this sign-in reached by itself (a redirect: the
  // site, or a gateway in front of it, sends the browser there) is the one
  // the user allowed: its account takes over there, as after a click.
  const adoptProvider = (url: string): boolean => {
    if (ssoUsed) return false
    const p = providerAt(url)
    const sso = p ? ssoAccounts.find(s => s.provider === p) : undefined
    if (!sso || !coveredBy(sso.item, url)) return false
    ssoUsed = sso
    methodsUsed.add(sso.provider)
    debug(`signing in with ${sso.provider} (redirected there)`)
    opts.progress?.('provider')
    return true
  }
  // Right before a value goes in: the page still has the role it had when
  // the step started (same origin, same account), and the field is still in
  // that document. The element handle is bound to the document: a
  // navigation after the check detaches it and the fill fails instead of
  // reaching another page. The same page drawing the field again (a
  // framework hydrating it) isn't another page: the field is found again.
  const originOf = (u: string) => { try { return new URL(u).origin } catch { return '' } }
  const guardFor = (pg: Page, acct: VaultItem): FillGuard => {
    const origin = originOf(pg.url())
    const keep = () => {
      if (looping) throw new RedirectLoop()
      const url = pg.url()
      if (!origin || originOf(url) !== origin || accountAt(url) !== acct) throw new RoleChanged()
    }
    const inDoc = (h: ElementHandle) => h.evaluate((el, o) => el.isConnected && location.origin === o, origin).catch(() => false)
    const bind = async (field: Locator) => {
      for (let n = 0; n < FILL_TRIES; n++) {
        keep()
        const h = await field.elementHandle({ timeout: 2000 }).catch(() => null)
        if (h && (await inDoc(h))) return h
        keep()
        await pg.waitForTimeout(250)
      }
      throw new FieldRedrawn()
    }
    return { keep, bind, inDoc }
  }
  // Typed key by key, as a person does: some sites ignore a value that lands at once, or take it for a
  // script's. The decision is made again before every key, so a form that changes gets no more of it.
  // A field that didn't end up holding the value (it formats what's typed) gets it whole.
  // A key that landed elsewhere (the page moved the focus) ends the typing: the value then goes into the
  // field itself, and so does one the field didn't take as typed (it formats what's typed).
  // `whole` (the last try on a field the page draws again on every key): the value at once.
  const typeValue = async (pg: Page, h: ElementHandle, g: FillGuard, value: string, whole = false) => {
    g.keep()
    if (!whole) {
      await h.fill('')
      if (value.length <= TYPED_MAX) {
        let typed = ''
        for (const key of value) {
          await fillHooks.beforeType?.(pg, typed.length)
          await stillMayFill(h, g)
          g.keep()
          await h.type(key, { delay: 15 })
          typed += key
          if (typed !== value && (await h.inputValue()) !== typed) break
        }
        if (typed === value && (await h.inputValue()) === value) return
      }
    }
    // Decided again right before it goes in at once (emptying the field may have changed the form).
    await stillMayFill(h, g)
    g.keep()
    await h.fill(value)
  }
  // The last submit, to tell a sign-in from a form that only went quiet: where it was sent, from which
  // field, and what the site had stored and accepted by then (compared here, never reported).
  type Sent = { url: string; field: ElementHandle | null; stored: string; accepted?: boolean }
  let lastSent: Sent | null = null
  const storedNow = async (pg: Page) => {
    // Only what this page's address gets (Playwright applies the cookies' own domain and path rules).
    const cookies = (await pg.context().cookies(pg.url()).catch(() => []))
      .filter(c => !TRACKING.test(c.name)).map(c => `${c.domain} ${c.path} ${c.name}=${c.value}`).sort()
    const local = await pg.evaluate(() => Object.entries(localStorage).map(([k, v]) => [k, v] as const)).catch(() => [] as const)
    return JSON.stringify([cookies, local.filter(([k]) => !TRACKING.test(k)).map(([k, v]) => `${k}=${v}`).sort()])
  }
  const markSent = async (pg: Page, h: ElementHandle | null) => {
    brake.sent = true
    lastSent = { url: pg.url(), field: h, stored: await storedNow(pg) }
    await pg.evaluate(() => { (window as unknown as { __otpilotSent?: boolean }).__otpilotSent = true }).catch(() => {})
  }
  // Nothing says the last submit worked. A password form still on screen says it didn't, wherever the page
  // says it is (disabled while the site works on it counts). Otherwise, on the same document and address:
  // the site never answered, or it stored nothing new and accepted nothing. A sign-out control says it did.
  const unanswered = async (pg: Page) => {
    if (!lastSent || !accountAt(pg.url())) return false
    if (await showsSignOut(pg).catch(() => false)) return false
    if (await heldPassword(pg)) return true
    if (!(await pg.evaluate(() => (window as unknown as { __otpilotSent?: boolean }).__otpilotSent === true).catch(() => false))) return false
    if (await lastSent.field?.isVisible().catch(() => false)) return true
    if (pg.url() !== lastSent.url) return false
    return !!wait.slow || (!lastSent.accepted && (await storedNow(pg)) === lastSent.stored)
  }
  const fillAs = async (g: FillGuard, pg: Page, field: Locator, value: string, enter = false, secret = false) => {
    // A form that sends itself on the last key: a navigation, or a request carrying the password (looked for here,
    // never kept). A username in a request is only the site checking it while it's typed.
    const before = navsStarted
    let carried = false
    const forms = [value, encodeURIComponent(value), new URLSearchParams({ v: value }).toString().slice(2), JSON.stringify(value).slice(1, -1)]
    const watch = (r: import('playwright-core').Request) => { if (secret && r.method() !== 'GET') { const d = r.postData() ?? ''; if (forms.some(f => d.includes(f))) carried = true } }
    const sentItself = () => enter && value.length > 3 && (carried || navsStarted > before)
    if (enter) pg.on('request', watch)
    try {
      for (let n = 0; n < FILL_TRIES; n++) {
        let h = await g.bind(field)
        const whole = n === FILL_TRIES - 1
        await fillHooks.beforeFill?.(pg)
        try {
          // The same decision, right before the value goes in (the page may have changed since the field was found).
          await stillMayFill(h, g)
          g.keep()
          if (enter) await markSent(pg, h)
          await typeValue(pg, h, g, value, whole)
          // Drawn again by that last input: sent from the field now there, only if it holds the value.
          if (whole && !(await g.inDoc(h))) {
            h = await g.bind(field)
            if ((await h.inputValue()) !== value) throw new FieldRedrawn()
          }
          if (enter) {
            await pg.waitForTimeout(150) // a request the last key set off is seen by now
            if (sentItself()) { resetLoop(); return }
            if (lastSent) lastSent = { ...lastSent, accepted: false } // what typing set off (a check of the username) says nothing
            // The control OTPilot chose (Enter could send another: a provider's first submit, or nothing); Enter only for a login sent by Enter alone.
            await activate(pg, h, g)
          }
          resetLoop()
          return
        } catch (e) {
          if (e instanceof RoleChanged || e instanceof RedirectLoop) throw e
          if (sentItself()) { g.keep(); resetLoop(); return } // the page moved on by itself: never typed or sent again
          if (e instanceof FormChanged) throw e
          g.keep()
          if (!(e instanceof FieldGone) && (await g.inDoc(h))) throw e
          debug('the sign-in field was drawn again: looking for it again')
        }
      }
      throw new FieldRedrawn()
    } finally { pg.off('request', watch) }
  }
  const input = opts.url ?? item.urls[0]
  if (!input) throw new SignInRefused('no_website', 'This login has no website saved, so OTPilot does not know where to sign in.')
  // What's wrong with a saved address is logged; what's wrong with a `url` the agent sent isn't.
  const unusable = (message: string) => opts.url === undefined || !item.urls.length ? new SignInRefused('no_website', message) : new Error(message)
  let start: string
  try { start = loginUrl(input) } catch { throw unusable('The saved sign-in address is invalid.') }
  if (!covers(start)) throw unusable('The address is not one of the login’s saved sites over HTTPS; OTPilot only signs in there (HTTP is allowed on loopback).')
  // A start the agent chose (its url, unless it is one of the saved addresses as is).
  const agentChose = opts.url !== undefined && !item.urls.some(u => { try { return loginUrl(u) === start } catch { return false } })
  // A direct sign-in on a provider: the provider's own login (no app beside
  // it, no "Sign in with" another provider), started on the provider's
  // sign-in host. Once signed in, the provider sends the browser to another
  // of its own domains (accounts.google.com → myaccount.google.com, by a
  // redirect or by script): that is still the provider, and the session is
  // delivered without asking to add the host — with only that provider's
  // cookies and storage. Never on another provider, never for an app's
  // login, and never when the agent's own start address names where to end.
  const direct = !!ownProvider && providerAt(start) === ownProvider && !ssoAllowed.size && !ssoAccounts.length
  const onOwnDomain = (url: string) => {
    try {
      const u = new URL(url)
      return direct && u.protocol === 'https:' && !u.username && !u.password && onProviderExportDomain(u.hostname, ownProvider!)
    } catch { return false }
  }
  const namesEnd = (url: string) => {
    if (!agentChose) return false
    try {
      const rest = start.slice(new URL(start).origin.length)
      let decoded = rest
      try { decoded = decodeURIComponent(rest) } catch { /* as is */ }
      return /[?#]/.test(rest) || decoded.toLowerCase().includes(new URL(url).hostname.toLowerCase())
    } catch { return true }
  }
  const directEnd = (url: string) => !covers(url) && onOwnDomain(url) && !namesEnd(url)

  const manualStep = (pg: Page) => lookAgain(() => readManualStep(pg), () => settled(pg))
  const readManualStep = async (pg: Page) => {
    const maskedOtp = await firstVisible(pg, MASKED_OTP)
    const code = maskedOtp ?? await codeField(pg)
    const masked = await firstVisible(pg, PASSWORD)
    const human = await humanStep(pg, ssoCovers(pg.url()), !code && !!(masked || await firstVisible(pg, USER)), code, masked)
    if (human) return human
    // Leave explicit recovery to its own flow, not generic verification.
    if (maskedOtp && !(await recoveryField(pg))) return 'delivered_code'
    return undefined
  }
  opts.progress?.('open_page')
  if (!way.providerOnly && !Vault.getValue(item, 'password') && !item.totp?.secret && !ssoAccounts.length) throw new SignInRefused('no_credentials', `This login gives the agent nothing to sign in with. Tell the user: 1. save the site\'s password in this login in OTPilot (Vault → this login), or 2. if the site has "Sign in with Google" or "Sign in with GitHub", open ${allowPath('that provider')}, and give this agent that Google or GitHub login. Also review this login\'s sign-in permission for this agent.`)

  debug(`launch ${headless ? 'headless' : 'visible'}`)
  // Check if already aborted before launching.
  if (opts.signal?.aborted) return cancelled(start)
  let handle: BrowserHandle | undefined
  let closed = false
  let closing: Promise<void> | undefined
  const close = () => (closing ??= closeBrowser(handle))
  // Cancelled: the browser closes now (the sign-in's next step then fails).
  const onAbort = () => { if (handle) void close() }
  opts.signal?.addEventListener('abort', onAbort, { once: true })
  try {
    handle = await launch(headless)
    // A cancel that came while the browser was starting.
    if (opts.signal?.aborted) return cancelled(start)
    const { browser } = handle
    const context = await browser.newContext()
    // Playwright's locators wait without limit by default: a field the site
    // replaces mid-check (a bot check taking over the page) would hang here.
    context.setDefaultTimeout(10_000)
    const page = await context.newPage()
    sawPage = page
    // Something went to the site: from then on its own words count too, not only its 429.
    page.on('close', () => { closed = true })
    // Only the site's or the provider's own pages and calls: a tracker's limit says nothing.
    // Any 429 of the site's or the provider's once something was sent: nothing new is tried.
    page.on('response', r => { if (r.status() === 429 && brake.sent && ['document', 'fetch', 'xhr'].includes(r.request().resourceType()) && (covers(r.url()) || providerAt(r.url()))) brake.off = true })
    // Track visited main-frame navigations that covers() approves:
    // - visitedHosts: hostnames for cookie matching (domain-match rules)
    // - visitedOrigins: exact URL.origin for localStorage origin matching
    const visitedHosts = new Set<string>()
    const visitedOrigins = new Set<string>()
    // A direct provider sign-in: the provider's own pages it went through (exported only if it ends there).
    const providerHosts = new Set<string>()
    const providerOrigins = new Set<string>()
    // coversHost: hostname-only predicate for sessionPolicy and cookie matching.
    const coversHost = (host: string) => Vault.loginCoversHost(item.urls, host)
    page.on('framenavigated', frame => {
      if (frame !== page.mainFrame()) return
      const raw = frame.url()
      try {
        const u = new URL(raw)
        // Record only navigations that covers() admits (full-URL check: HTTPS, loopback, etc.)
        if (covers(raw)) {
          visitedHosts.add(u.hostname)
          visitedOrigins.add(u.origin)
        } else if (onOwnDomain(raw)) {
          providerHosts.add(u.hostname)
          providerOrigins.add(u.origin)
        }
      } catch { /* skip non-URL frames */ }
    })
    const nav = (r: import('playwright-core').Request) => r.isNavigationRequest() && r.frame() === page.mainFrame()
    const call = (r: import('playwright-core').Request) => ['fetch', 'xhr'].includes(r.resourceType())
    page.on('request', r => { if (call(r) && r.method() === 'GET') asked.add(noQuery(r.url())) })
    // A main-document HTTP redirect from a covered URL, not a link, frame or tool argument.
    let landing: { url: string; from: string } | undefined
    page.on('response', response => {
      const r = response.request()
      if (!nav(r)) return
      landing = undefined
      const previous = r.redirectedFrom()
      // From a page in this login's own role (accountAt): never a provider's
      // domain the login lists beside its site, nor the provider's sign-in.
      if (previous && accountAt(previous.url()) === item && visitedHosts.has(new URL(previous.url()).hostname) && response.ok())
        landing = { url: r.url(), from: new URL(previous.url()).hostname }
    })
    page.on('request', r => {
      if (nav(r)) {
        // The whole address (never logged): a step that only changes its query is another page.
        const at = r.url()
        const n = (seenPages.get(at) ?? 0) + 1
        seenPages.set(at, n)
        if (n > loopLimits.sameUrl || ++pagesSeen > loopLimits.pages) { looping = true; loopSeen() }
      }
      if (nav(r)) { navs++; navsStarted++; debug('navigation started') }
      if (call(r)) calls.add(r)
      // One of the page's own that changes something (not GET), to the login's sites, set off after a submit: its answer can say it worked.
      const submit = lastSent as Sent | null // set in fillAs: TypeScript can't see it from here
      if (submit && call(r) && r.method() !== 'GET' && covers(r.url())) startedFor.set(r, submit)
    })
    const startedFor = new WeakMap<import('playwright-core').Request, Sent>()
    const answered = (r: import('playwright-core').Request) => {
      calls.delete(r)
      if (nav(r)) { navs = Math.max(0, navs - 1); debug('navigation settled') }
    }
    page.on('requestfinished', answered)
    page.on('requestfinished', r => {
      const submit = startedFor.get(r)
      if (submit) void r.response().then(x => { if (x && x.status() < 400) submit.accepted = true }).catch(() => {})
    })
    page.on('requestfailed', answered)
    try {
      // A page that never loads because it keeps redirecting ends here too.
      await Promise.race([page.goto(start, { waitUntil: 'domcontentloaded', timeout: 30_000 }), loopDetected.then(() => { throw new RedirectLoop() })])
    } catch (e) {
      if (e instanceof RedirectLoop || looping) throw new RedirectLoop()
      // The site couldn't be reached (refused, unknown name, TLS…): said with the address tried.
      const net = netFailure(e)
      if (net) return { status: 'needs_user', url: bare(start), title: '', why: 'no_answer', still: 'site_unreachable', note: unreachableNote(bare(start), net, loopback(new URL(start).hostname)) }
      // An error status before anything was sent. Report it without retrying.
      if (!/ERR_HTTP_RESPONSE_CODE_FAILURE|ERR_BLOCKED/.test(String(e))) throw e
      return { status: 'needs_user', url: bare(start), title: '', blocked: true, why: 'site_error', note: 'The site answered with an error page before its sign-in (it may refuse automated browsers). Ask the user to check the site in their own browser.' }
    }
    await settle(page)
    await offeredOn(page, offered)
    opts.progress?.('find_form')
    // Whether the access could be checked again; no answer isn't a change (and nothing is filled meanwhile).
    const allowedNow = async () => {
      try { await opts.stillAllowed?.(); return true } catch (e) {
        if (e instanceof AccessChanged) throw e
        debug('the access could not be checked')
        await page.waitForTimeout(1000)
        return false
      }
    }
    const formShown = async () => !!((await firstVisible(page, `${PASSWORD}, ${MASKED_OTP}, ${USER}`)) || (item.totp?.secret && (await codeField(page))))
    if (!(await formShown()) && (await botCheck(page))) {
      const note = 'The site shows a bot check (captcha) before its sign-in form.'
      if (headless) return { status: 'needs_user', url: bare(page.url()), title: '', note: `${note} Ask the user to complete it in their own browser.`, blocked: true, why: 'bot_check', intervention: 'captcha' }
      opts.progress?.('intervention', 'captcha')
      // A visible window: the check often passes by itself, or the person clears it.
      while (humanLeft() > 0 && !(await formShown())) await page.waitForTimeout(400)
      while (!(await allowedNow())) if (humanLeft() <= 0) return { status: 'needs_user', url: bare(page.url()), title: '', why: 'site_error', note: 'OTPilot couldn\'t check the access to this login after the wait (no answer from OTPilot), so nothing was filled. Try again in a few minutes.' }
      if (!(await formShown())) return { status: 'needs_user', url: bare(page.url()), title: '', note: `${note} It wasn't cleared in the window OTPilot opened: ask the user to sign in.`, why: 'bot_check', intervention: 'captcha' }
      opts.progress?.('find_form')
    }
    const sent: string[] = []
    let filledSomething = false
    type SignInStep = 'username' | 'password' | 'otp'
    // Used only to evaluate the overall result, including after a redirect
    // away from the account whose credentials were submitted.
    let lastSubmission: SignInStep | null = null
    let note: string | undefined
    let why: LoginWhy | undefined
    let intervention: HumanStep | undefined
    let appVisible = false
    let prompt: { url: string; hadSignOut: boolean } | undefined
    const stopForHuman = async (step: HumanStep) => {
      const url = page.url()
      debug(`intervention: ${step} at ${debugPage(url)}`)
      intervention = step
      prompt = { url, hadSignOut: await showsSignOut(page) }
      why = step === 'captcha' ? 'bot_check' : step === 'oauth_consent' ? 'sso_step'
        : step === 'passkey' ? '2fa_step' : 'code_sent'
      appVisible = await appOptionVisible(page)
      note = step === 'captcha' ? `The site showed a bot check (captcha)${filledSomething ? ' once the sign-in was sent' : ''}. ${humanSuggestion(step)}`
        : why === 'code_sent' ? `The site asks for ${humanStepName[step]}. ${SENT_CODE_NOTE}${appVisible ? ' The page also shows an authenticator-app option.' : ''}`
        : humanSuggestion(step, appVisible)
    }
    // Each credential step is submitted at most once per account. The
    // provider's OTP and option clicks must not exhaust the site's own 2FA.
    type AccountSteps = {
      tried: Set<SignInStep>; lastStep: SignInStep | null; appSwitches: number; appMenuOpened: boolean
      appMenuLanding?: { url: string; passkey: boolean }
      // A methods menu was opened but its challenge hasn't been resolved yet.
      // Tracked independently of origin so a cross-origin landing (same account
      // covers both) also signals a pending 2FA step.
      menuPending?: boolean
      /** The kind of code left for the app's way. */
      delivered?: HumanStep
      /** The app's option was chosen there. */
      choseApp?: boolean
      /** Its authenticator code was asked for mid sign-in. */
      asked?: boolean
      /** OTPilot left the plain path (the app's option or menu, a sent code left, a code asked for) and hasn't sent its code. */
      unresolved?: boolean
    }
    const stepsBy = new Map<VaultItem, AccountSteps>()
    const stepsFor = (acct: VaultItem) => {
      let steps = stepsBy.get(acct)
      if (!steps) stepsBy.set(acct, steps = { tried: new Set(), lastStep: null, appSwitches: 0, appMenuOpened: false })
      return steps
    }
    const lastStepAt = (url: string) => {
      const acct = accountAt(url)
      return acct ? stepsFor(acct).lastStep : null
    }
    const recordSubmission = (steps: AccountSteps, step: SignInStep) => {
      steps.tried.add(step)
      steps.lastStep = lastSubmission = step
      if (step === 'otp') { steps.menuPending = false; methodsUsed.add('authenticator') } // challenge resolved
      if (step === 'password' && steps === stepsBy.get(item)) methodsUsed.add('password')
      if (step === 'username' && steps === stepsBy.get(item)) usernameSent = true
      if (step === 'otp' && steps === stepsBy.get(item)) facts.siteCodeSent = true
    }
    // Sent by an earlier try of this call: never on its own again.
    if (way.usernameSent) stepsFor(item).tried.add('username')
    // Ways to the password form clicked ("Continue with email"), and whether a provider's button was.
    let ways = 0
    let ssoClicked = false
    const onSiteAfterProvider = (acct: VaultItem) => {
      if (acct !== item || !ssoClicked || !ssoUsed) return false
      const step = stepsFor(ssoUsed.item).lastStep
      return step === 'password' || step === 'otp'
    }
    let loginLink = false
    // A home page's "Log in" link: clicked only when its address is one this
    // login covers; a control without an address only when it sends no form.
    const clickLoginLink = async (pg: Page): Promise<boolean> => {
      if (!(await findOption(pg, LOGIN_LINK, NOT_PASSWORD_WAY, true))) return false
      // Its address, or null for a control that would send a form (an empty
      // sign-up sent by its "Sign in" button is still a sign-up sent).
      const target = await pg.locator('[data-otpilot-pick]').first().evaluate(el => {
        const a = el.closest('a[href]') as HTMLAnchorElement | null
        if (a) return a.href
        const sends = el.matches('button:not([type]), button[type="submit" i], input[type="submit" i], input[type="image" i]') && !!(el as HTMLButtonElement).form
        return sends ? null : ''
      }).catch(() => null)
      if (target === null || (target && !covers(target))) { debug('the log in link leads outside the saved sites, or would send a form: not followed'); return false }
      return pg.locator('[data-otpilot-pick]').first().click({ timeout: 5000 }).then(() => true, () => false)
    }
    // Pages already given time for a field to show (once each).
    const waited = new Set<string>()
    const fieldsShow = async (pg: Page, acct: VaultItem) => {
      waited.add(bare(pg.url()))
      const sel = acct.totp?.secret ? `${USER}, ${PASSWORD}, ${OTP}` : `${USER}, ${PASSWORD}, ${MASKED_OTP}`
      const until = Date.now() + 8_000
      while (Date.now() < until) {
        if ((await firstVisible(pg, sel)) || (acct.totp?.secret && (await codeField(pg)))) return true
        await pg.waitForTimeout(300)
      }
      debug('no sign-in field')
      return false
    }
    // "Sign in with Google / GitHub" for a site without a password form here,
    // when this grant allows that provider and its account was given too.
    const useProvider = async (pg: Page): Promise<boolean> => {
      for (const sso of ssoAccounts) {
        const before = pg.url()
        // The first try clicks as it always did; only the other way (a second try) is held to what counts as offered.
        if (!(await clickOption(pg, SSO_PROVIDERS[sso.provider].button, null, null, !!way.providerOnly))) continue
        opts.progress?.('provider')
        ssoUsed = sso
        methodsUsed.add(sso.provider)
        resetLoop()
        debug(`signing in with ${sso.provider}`)
        await pg.waitForURL(u => u.toString() !== before, { timeout: 15_000 }).catch(() => {})
        // The provider's page draws its form after loading (Google's email
        // field shows a moment later): wait for a field before reading it.
        const until = Date.now() + 15_000
        while (Date.now() < until && ssoCovers(pg.url()) && !(await firstVisible(pg, `${USER}, ${PASSWORD}`))
          && !(await challenge(pg)) && !(await manualStep(pg).catch(unread))) await pg.waitForTimeout(300)
        return true
      }
      return false
    }
    // From a sent code to the app's: only with a code to give there, after a step already sent.
    // Never from inside the account: only a verification screen, and in doubt nothing is clicked.
    // Only with nobody at the page (`alone`): with a window, the person is there.
    const leaveDelivery = async (steps: AccountSteps, acct: VaultItem, stepUrl: string, sent: HumanStep) => {
      if (!alone || !acct.totp?.secret || steps.tried.has('otp') || steps.appSwitches >= 2 || (!steps.tried.size && !onSiteAfterProvider(acct))) return false
      if (!(await verificationShown(page)) || page.url() !== stepUrl || accountAt(stepUrl) !== acct) return false
      if (!(await mayTryMore(page, brake))) return false
      steps.delivered ??= sent
      steps.unresolved = true
      // Only an option naming the app: "Use a verification code" could send another.
      const changed = await switchToApp(page, !steps.appMenuOpened, true)
      if (!changed) return false
      resetLoop()
      steps.appSwitches++
      steps.choseApp = changed === 'app'
      if (changed === 'menu') await methodsShown(page)
      await settled(page)
      await settle(page)
      if (changed === 'menu') {
        steps.appMenuOpened = true
        const landing = page.url()
        if (accountAt(landing) === acct) {
          steps.menuPending = true
          if (new URL(landing).origin === new URL(stepUrl).origin) steps.appMenuLanding = { url: landing, passkey: false }
        }
      }
      return true
    }
    // Asked once per account: its copy, widened, is the same account.
    const totpAsked = new Set<VaultItem>()
    // True: it asked (and waited), so the page is read again whatever came of it.
    const askTotp = async (acct: VaultItem) => {
      if (!alone || !opts.needTotp || totpAsked.has(acct) || (acct !== item && acct !== ssoUsed?.item) || !(await verificationShown(page)) || !(await mayTryMore(page, brake))) return false
      totpAsked.add(acct)
      // Before the wait: whatever the answer, the page may have moved on meanwhile.
      stepsFor(acct).unresolved = true
      const totp = await opts.needTotp(acct === item ? null : ssoUsed!.provider)
      if (!totp?.secret) return true
      acct.totp = totp
      stepsFor(acct).asked = true
      resetLoop()
      return true
    }
    // Each credential step stays sent once (stepsBy), however many times the page is looked at again.
    // A person was waited for in the window: the access again before going on.
    let personWaited = false
    const drive = async () => {
      if (personWaited && !(await allowedNow())) return
      await lookAgain(driveSteps, again)
    }
    const again = async () => {
      await settled(page)
      await settle(page)
      // The field may not be back yet (the page still drawing it).
      const acct = accountAt(page.url())
      if (acct) await fieldsShow(page, acct)
    }
    const driveSteps = async () => { for (let step = 0; step < 12; step++) {
      if (looping) throw new RedirectLoop()
      if (way.second && !(await mayTryMore(page, brake))) break
      let acct = accountAt(page.url())
      // The site sent the browser to the provider it signs in with: its account takes over there.
      if (!acct && adoptProvider(page.url())) { ssoClicked = true; acct = accountAt(page.url()) }
      if (!acct) {
        const own = providerDomainAt(page.url())
        // "Separate it" only where the login lists that page; elsewhere on the
        // provider, what to change for the provider's sign-in.
        const m = own && covers(page.url()) ? mixed.find(x => x.provider === own) : undefined
        if (m) {
          why = 'sso_step'
          note = mixedNote(item.title, m.otherUrls, SSO_PROVIDERS[own!].name)
          break
        }
        const p = providerAt(page.url())
        if (p) {
          // At a provider's sign-in nobody may fill: say what to change, not just that it stopped.
          why = 'sso_step'
          missing = true
          facts.lacking = p
          note = providerNote(p, ssoAllowed.has(p))
          break
        }
        if (!filledSomething && !ssoClicked) throw new SignInRefused('export_refused', 'The site redirected outside the login’s saved sites. Nothing was filled.')
        break // signed in and redirected elsewhere (an app domain), or a provider page nobody allowed: done here
      }
      debug(`drive: ${acct === item ? 'site' : 'provider'} at ${debugPage(page.url())}`)
      if (acct === item) await offeredOn(page, offered)
      // This step's page: its origin and role, checked again before each fill.
      const guard = guardFor(page, acct)
      // The document read below: a 2FA code goes into that one only.
      const read = await page.evaluateHandle(() => document).catch(() => null)
      const sameDocument: FillGuard = { ...guard, bind: async field => {
        const h = await guard.bind(field)
        if (!read || !(await h.evaluate((el, d) => el.ownerDocument === d, read).catch(() => false))) throw new FieldUnread()
        return h
      } }
      const maskedOtp = await firstVisible(page, MASKED_OTP)
      if (maskedOtp) {
        const human = await humanStep(page, ssoCovers(page.url()), false, maskedOtp)
        if (human && DELIVERED.has(human) && (await leaveDelivery(stepsFor(acct), acct, page.url(), human))) continue
        if (human) { await stopForHuman(human); break }
      }
      const pass = await firstVisible(page, PASSWORD)
      const maskedDelivery = pass && await fieldDelivery(pass, false)
      if (maskedDelivery && (await leaveDelivery(stepsFor(acct), acct, page.url(), maskedDelivery))) continue
      if (maskedDelivery) { await stopForHuman(maskedDelivery); break }
      const steps = stepsFor(acct)
      const { tried, lastStep } = steps
      const recovery = await recoveryField(page)
      if (recovery) {
        why = 'recovery_code_required'
        note = recoveryNote(page.url())
        if (acct !== item || !tried.has('password') || !canRequestRecovery(page)) break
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
        if (typed) opts.npmWritten?.()
        note = 'An npm recovery code was reserved, but sign-in was not confirmed. Check the sign-in before trying another code.'
        if (!typed || !(await submitted(page, field!, null)) || wait.slow) break
        recordSubmission(steps, 'otp')
        await settle(page)
        if (await recoveryField(page) || (await firstVisible(page, PASSWORD)) || (await siteSays(page)) || !(await npmSessionConfirmed(page))) break
        why = undefined
        note = undefined
        break
      }
      // Only after ruling out explicit recovery does a masked one-time-code
      // fall back to manual verification. It must not reach either fill path.
      if (maskedOtp) {
        if (await leaveDelivery(steps, acct, page.url(), 'delivered_code')) continue
        await stopForHuman('delivered_code'); break
      }
      // Signing in through the provider only: the site gets neither.
      const hidden = way.providerOnly && acct === item
      const username = hidden ? '' : Vault.getValue(acct, 'username')
      const password = hidden ? '' : Vault.getValue(acct, 'password')
      const stepUrl = page.url()
      const menu = steps.appMenuLanding?.url === stepUrl ? steps.appMenuLanding : undefined
      // A provider can land straight on a passkey challenge, before OTPilot
      // has submitted any credentials. An options screen may also have no
      // challenge heading: carry that context only across our menu click.
      const onChallenge = !tried.has('otp') && (!!menu || await challenge(page))
      const codeInput = onChallenge || !pass || tried.has('password') ? await codeField(page) : null
      const user = !pass && !codeInput ? await firstVisible(page, USER) : null
      const oldForm = onChallenge && (tried.has('password') || (!pass && tried.has('username')))
      const human = await humanStep(page, ssoCovers(stepUrl), !codeInput && !!(pass || user) && !oldForm, codeInput)
      const appStep = (onChallenge || (human === 'passkey' && !tried.has('otp')))
        && !codeInput && (!!menu || (!pass && !user) || human === 'passkey')
        && human !== 'captcha' && human !== 'oauth_consent'
      const skipSwitch = codeInput ? 'code-field-present' : human === 'captcha' || human === 'oauth_consent' ? human
        : !acct.totp?.secret ? 'no-permitted-totp' : steps.tried.has('otp') ? 'otp-already-submitted'
        : !appStep ? 'not-an-eligible-challenge' : steps.appSwitches >= 2 ? 'switch-limit'
        : page.url() !== stepUrl || accountAt(stepUrl) !== acct ? 'page-changed' : undefined
      // Each step of what is new asks first; a "no" leaves what a plain sign-in would answer.
      if ((steps.delivered || steps.asked) && !(await mayTryMore(page, brake))) {
        if (steps.delivered) await stopForHuman(steps.delivered)
        else acct.totp = null
        break
      }
      if (onChallenge || human === 'passkey') {
        if (skipSwitch) debug(`switchToApp: skipped ${skipSwitch} at ${debugPage(stepUrl)}`)
        else debug(`switchToApp: attempting ${acct === item ? 'site' : 'provider'} at ${debugPage(stepUrl)}`)
      }
      if (!skipSwitch) {
        // Past a sent code, only an option naming the app.
        const changed = await switchToApp(page, !steps.appMenuOpened, !!steps.delivered)
        if (changed) {
          debug(`switchToApp: selected ${changed} at ${debugPage(stepUrl)}`)
          resetLoop()
          steps.appSwitches++
          steps.unresolved = true
          steps.choseApp ||= changed === 'app'
          steps.appMenuLanding = undefined
          // The methods list a menu opens is drawn a moment later (Google's
          // "Try another way"): wait for it rather than a fixed delay.
          if (changed === 'menu') await methodsShown(page)
          await settled(page)
          await settle(page)
          if (changed === 'menu') {
            steps.appMenuOpened = true
            const landing = page.url()
            if (accountAt(landing) === acct) {
              steps.menuPending = true
              if (new URL(landing).origin === new URL(stepUrl).origin) {
                steps.appMenuLanding = { url: landing, passkey: human === 'passkey' }
              }
            }
          }
          continue
        }
        debug(`switchToApp: no safe option at ${debugPage(stepUrl)}`)
      }
      // A code sent by email or SMS, with this account's authenticator code at
      // hand: the app's way is looked for. That field never gets the code.
      if (human && DELIVERED.has(human) && (await leaveDelivery(steps, acct, stepUrl, human))) continue
      // The menu had no app after all: still the code that was sent.
      if (steps.delivered && !steps.choseApp && !codeInput) { await stopForHuman(human ?? steps.delivered); break }
      // An authenticator step this copy has no code for: the user is asked, and
      // the sign-in goes on if they answer in time.
      if (!acct.totp?.secret && (tried.has('password') || onSiteAfterProvider(acct)) && !tried.has('otp') && (!human || human === 'passkey')
        && ((codeInput && await authenticatorField(codeInput)) || (appStep && await appOptionVisible(page)))
        && (await askTotp(acct))) continue
      // A clearly named, already visible app option can justify asking for the
      // direct login's TOTP, but never expand a menu without that permission.
      if (appStep && acct === item && (lastStep === 'password' || onSiteAfterProvider(acct)) && !item.totp?.secret && (!human || human === 'passkey')
        && await appOptionVisible(page)) break
      // A passkey/security-key on the same page as an eligible code field is an
      // alternative, not a blocker: fill the TOTP and let the site continue.
      // Only treat passkey as a manual step when there is no usable code field.
      const passkeyWithCode = human === 'passkey' && !!(acct.totp?.secret ? codeInput : null)
      const manual = passkeyWithCode ? undefined : (human ?? (!codeInput && menu?.passkey ? 'passkey' : undefined))
      if (manual) { await stopForHuman(manual); break }
      const otp = acct.totp?.secret ? codeInput : null
      debug(`step ${step}: ${otp ? 'code field' : ''} ${pass ? 'password field' : ''}`)
      // The code once the password went in, even if the password field
      // lingers on the page beside it.
      if (otp && (!pass || tried.has('password'))) {
        if (tried.has('otp')) break
        // Veto: before generating or writing any TOTP, check that the field
        // does not carry a delivery or recovery signal. Extends fieldDelivery's
        // hint sources with name, id (normalized: sms_code → 'sms code',
        // smsOtp → 'sms otp'), aria-describedby text, and the nearest sibling
        // paragraph. The same decision logic as fieldDelivery applies so
        // 'authenticator code or backup code' and 'app on your phone' are still
        // treated as authenticator fields. Fail closed: if inspection throws,
        // treat it as a veto.
        const fieldChannel = await otp.evaluate((el, { maskedOtpSel, appCodeSrc, appOnPhoneSrc, alternateSrc }) => {
          if (!(el instanceof HTMLInputElement)) return 'unknown'
          // Normalize an identifier to space-separated lowercase words so
          // sms_code / smsCode / emailCode / backupCode match delivery regex.
          const normId = (s: string) => s
            .replace(/([a-z])([A-Z])/g, '$1 $2') // camelCase split
            .replace(/[_\-.]+/g, ' ')             // separator split
            .toLowerCase().trim()
          // Build the same hints[] that fieldDelivery builds, then collect
          // extra sources separately to apply additional rules to them.
          const labelled = (el.getAttribute('aria-labelledby') || '').trim().split(/\s+/).slice(0, 5)
            .map(id => document.getElementById(id)?.textContent || '').join(' ')
          const hints: string[] = [
            el.getAttribute('aria-label'), el.placeholder, labelled,
            ...[...(el.labels || [])].slice(0, 5).map(l => l.textContent),
          ].map(t => (t || '').replace(/\s+/g, ' ').slice(0, 250))
          // Extra sources not in fieldDelivery (checked with stricter rules below):
          // name and id are identifier-only signals. 'backupCode' as a name
          // means the field IS a backup-code field — no qualifier needed.
          const normName = el.name ? normId(el.name) : ''
          const normElId = el.id ? normId(el.id) : ''
          // A normalized name/id with 'recovery' or 'backup' is unambiguous.
          if (/\b(?:recovery|backup)\b/i.test(normName + ' ' + normElId)) return 'recovery'
          // Push name/id into hints for sms/email/phone checks.
          if (normName) hints.push(normName)
          if (normElId) hints.push(normElId)
          // aria-describedby (description, not label — fieldDelivery skips it)
          const described = (el.getAttribute('aria-describedby') || '').trim().split(/\s+/).slice(0, 6)
            .map(id => document.getElementById(id)?.textContent || '').join(' ')
          const descText = described.replace(/\s+/g, ' ').slice(0, 250)
          if (descText.trim()) hints.push(descText)
          // Nearest sibling paragraph / description (no ARIA needed).
          // Uses the live element's innerText (rendered text, respects CSS
          // visibility) so hidden controls don't contribute text.
          //
          // Interactive controls (a, button, [role=button|link], summary,
          // input[type=button|submit]) beside the authenticator field are
          // sometimes standalone navigation alternatives, not descriptions.
          // The rule (fail closed — when in doubt, include the text):
          //
          // • If the sibling contains any static (non-interactive) text node,
          //   the interactive descendants are part of an instruction
          //   (e.g. "Enter your <a>recovery code</a>") — include everything.
          //
          // • If the sibling's entire visible text comes from interactive
          //   controls, skip it ONLY when every control's text is a
          //   POSITIVELY-IDENTIFIED standalone alternative action phrase:
          //   "Use/Try/Switch to/Choose <other method>", "More options",
          //   "Text/Send/Call me (a code)", "Try another way", etc.
          //   Anything else (ambiguous or unknown phrasing) is kept.
          const NEARBY_INTERACTIVE = 'a, button, summary, [role=button], [role=link], input[type=button], input[type=submit]'
          // Recognises a COMPLETE alternative-navigation phrase — the entire
          // visible text of one interactive control, nothing more.
          // Rules (fail closed — when in doubt, preserve the text):
          //   1. Normalise: lowercase, collapse spaces, strip trailing .?!;
          //   2. Reject immediately if > 7 words (instructions are longer).
          //   3. Match the full normalised string against an anchored list of
          //      known method-switching phrases.
          // "Use a recovery code instead" → 5 words, matches → alternative.
          // "Use the recovery code you saved when you set up 2FA" → 12 words
          //   → rejected at step 2, text kept → veto can fire.
          const normaliseAlt = (s: string) =>
            s.toLowerCase().replace(/[.?!;,]+$/, '').replace(/\s+/g, ' ').trim()
          // Recovery/backup phrases only count as alternatives with an explicit
          // 'instead' — without it the text may be identifying the active method
          // ("Use your backup code" on the currently-selected factor) rather than
          // directing the user away. Other-channel phrases (passkey, text, try
          // another way…) are unambiguous and do not need 'instead'.
          const ALT_PHRASES = /^(?:use a recovery code instead|use (?:a|your) backup code instead|use your passkey(?: instead)?|use (?:a|your) security key(?: instead)?|use (?:an|your) authenticator app(?: instead)?|text me a code|send (?:me )?a code(?: by (?:sms|email|text))?|call me(?: instead)?|try another (?:way|method)|try a different (?:way|method)|more options|other options|choose another (?:way|method|option)|use another (?:way|method|option))$/i
          // A control in an active/selected state identifies the current method,
          // not a navigation alternative — never discard it regardless of text.
          const isActiveControl = (c: Element): boolean => {
            const ap = c.getAttribute('aria-pressed')
            if (ap === 'true') return true
            const asel = c.getAttribute('aria-selected')
            if (asel === 'true') return true
            const ach = c.getAttribute('aria-checked')
            if (ach === 'true') return true
            const acur = c.getAttribute('aria-current')
            if (acur !== null && acur !== 'false' && acur !== '') return true
            if (c.tagName.toLowerCase() === 'input' && (c as HTMLInputElement).checked) return true
            return false
          }
          const isAltControl = (c: Element): boolean => {
            if (isActiveControl(c)) return false // active/selected → current method, not an alt
            const raw = ((c as HTMLElement).innerText || '').trim()
            if (!raw) return false
            const norm = normaliseAlt(raw)
            // More than 7 words → definitely an instruction, not a nav label.
            if (norm.split(' ').length > 7) return false
            return ALT_PHRASES.test(norm)
          }
          const nearbyText = (sib: Element): string => {
            const full = (sib as HTMLElement).innerText?.trim() || ''
            if (!full) return '' // empty or entirely hidden — nothing to read
            // TreeWalker: does the sibling contain any text node that is NOT
            // structurally inside an interactive descendant?
            let hasStaticText = false
            const tw = document.createTreeWalker(sib, NodeFilter.SHOW_TEXT, {
              acceptNode(n) {
                if (!(n.textContent || '').trim()) return NodeFilter.FILTER_SKIP
                const p = (n as Text).parentElement
                return (p && p.closest(NEARBY_INTERACTIVE))
                  ? NodeFilter.FILTER_REJECT
                  : NodeFilter.FILTER_ACCEPT
              },
            })
            if (tw.nextNode()) hasStaticText = true
            if (hasStaticText) return full  // instruction with linked words, or plain text
            // All visible text comes from interactive controls.
            // Skip only when EVERY interactive control in this sibling is a
            // positively-identified standalone alternative. Any ambiguous
            // control means we include the full text (fail closed).
            const controls = [...sib.querySelectorAll<Element>(NEARBY_INTERACTIVE)]
              .filter(c => ((c as HTMLElement).innerText || '').trim())
            if (controls.length > 0 && controls.every(isAltControl)) return ''
            return full // unknown phrasing — include so veto can fire
          }
          const nearby = (node: Element | null, depth = 0): string => {
            if (!node || depth > 3) return ''
            for (const sib of [node.previousElementSibling, node.nextElementSibling]) {
              if (sib && /^(p|div|span|small|label|li|td|th)$/i.test(sib.tagName)) {
                // Per the DOM spec, innerText on a display:none element returns
                // its text content (not empty). Guard with getComputedStyle so
                // hidden siblings are skipped before nearbyText is called.
                const cs = getComputedStyle(sib as HTMLElement)
                if (cs.display === 'none' || cs.visibility === 'hidden') continue
                const t = nearbyText(sib)
                if (t.length > 0 && t.length <= 300) return t
              }
            }
            return nearby(node.parentElement, depth + 1)
          }
          const nearText = nearby(el).replace(/\s+/g, ' ').slice(0, 250)
          if (nearText) hints.push(nearText)
          // Apply fieldDelivery's exact decision logic (same edge-case handling:
          // 'backup' as alternative in a label, 'app on your phone', ALTERNATE_METHOD).
          const maskedOtp = el.matches(maskedOtpSel)
          // A delivery token in name/id (e.g. name="sms") is a channel signal
          // even without 'code'/'otp'/'pin' elsewhere — skip the early exit.
          const idHasDelivery = /\b(?:sms|e-?mail|phone)\b/i.test(normName + ' ' + normElId)
          if (!maskedOtp && !idHasDelivery && !hints.some(t => /\b(?:code|passcode|otp|pin)\b/i.test(t))) return 'ok'
          const email = hints.some(t => /\b(?:e-?mail(?:ed)?|inbox)\b/i.test(t))
          const sms = hints.some(t => /\b(?:sms|text message|texted|by text|text (?:code|passcode|otp|pin))\b|\b(?:sent|delivered) to (?:your |the )?(?:mobile )?phone\b/i.test(t))
          if (email || sms) return email === sms ? 'delivered_code' : email ? 'email' : 'sms'
          const affirmativeApp = new RegExp(`${appCodeSrc}|${appOnPhoneSrc}`, 'i')
          const alternative = new RegExp(`${alternateSrc}|\\b(?:or|backup)\\b`, 'i')
          if (hints.some(t => /\bphone\b/i.test(t) && (!affirmativeApp.test(t) || alternative.test(t)))) return 'delivered_code'
          // Recovery signal in aria-describedby and nearby text: these sources
          // are more specific — 'Enter your recovery code' is unambiguous. Only
          // applied here (not to aria-label/labels where 'backup' may be an alt).
          if ([descText, nearText].some(t => /\b(?:recovery|backup)\b/i.test(t) && /\b(?:code|key|otp|pin)\b/i.test(t))) return 'recovery'
          return 'ok'
        }, {
          maskedOtpSel: MASKED_OTP,
          appCodeSrc: AUTHENTICATOR_CODE.source,
          appOnPhoneSrc: APP_ON_PHONE.source,
          alternateSrc: ALTERNATE_METHOD.source,
        }).catch(() => 'unknown')
        if (fieldChannel !== 'ok') {
          if (fieldChannel === 'sms' || fieldChannel === 'email' || fieldChannel === 'delivered_code') {
            if (await leaveDelivery(steps, acct, stepUrl, fieldChannel)) continue
            await stopForHuman('delivered_code')
          }
          else if (fieldChannel === 'recovery') { why = 'recovery_code_required'; note = recoveryNote(page.url()) }
          // 'unknown' (exception from inspect) or other: stop without writing
          break
        }
        if ((way.second || steps.delivered || steps.asked) && !(await mayTryMore(page, brake))) {
          if (steps.delivered) await stopForHuman(steps.delivered)
          if (steps.asked) acct.totp = null
          break
        }
        opts.progress?.('authenticator')
        const code = await generateTOTP(acct.totp!.secret, acct.totp!.period || 30, acct.totp!.digits || 6)
        sent.push(code)
        noteSecrets(code)
        await markSent(page, await otp.elementHandle({ timeout: 2000 }).catch(() => null))
        await fillHooks.beforeCode?.(page)
        await typeCode(page, otp, code, () => navsStarted, sameDocument, acct.urls, asked)
        resetLoop()
        filledSomething = true
        recordSubmission(steps, 'otp')
        steps.unresolved = false
        if (!(await submitted(page, otp, null))) break
      } else if (pass) {
        if (tried.has('password')) break
        if (!password) {
          // No password for this site, but a provider it may sign in with.
          if (acct === item && !ssoClicked && (await useProvider(page))) { ssoClicked = true; await settled(page); await settle(page); continue }
          // A sign-in grant's copy holds what the login holds: a login saved without a password (2FA only) has none.
          // What the copy holds (yes/no only, never a value), to tell a login saved without a password from a narrower grant.
          debug(`password form, but the ${acct === item ? 'login' : 'provider'}'s copy has no password: username ${!!username}, 2FA ${!!acct.totp?.secret}, other fields ${acct.fields.filter(f => !['username', 'password'].includes(f.id) && !!f.value).length}, a password-like custom field ${acct.fields.some(f => f.id !== 'password' && /pass|pwd|clave|contrase/i.test(f.label || '') && !!f.value)}`)
          missing = !ssoAccounts.length
          note = 'The site asks for a password, but this agent\'s copy of the login holds none: the login has no password saved in OTPilot (only its username or 2FA code), or the copy predates it. If the user signs in to this site with Google or GitHub, ask them to allow "Sign in with" that provider in this agent\'s access to this login and to give the agent that provider\'s login. Otherwise, ask them to save the password in this login in OTPilot, or to sign in themselves.'; why = 'password_not_allowed'; break
        }
        const user = await firstVisible(page, USER)
        if (user && username && (await user.inputValue()) !== username) await fillAs(guard, page, user, username)
        // Filling a username can reveal or relabel the masked input in place.
        const delivery = await fieldDelivery(pass, false)
        if (delivery) { await stopForHuman(delivery); break }
        if (way.second && !(await mayTryMore(page, brake))) break
        opts.progress?.('password')
        await fillAs(guard, page, pass, password, true, true)
        filledSomething = true
        recordSubmission(steps, 'password')
        if (!(await submitted(page, pass, acct.totp?.secret ? OTP : null))) break
      } else {
        const user = await firstVisible(page, USER)
        // A site this login signs in to with a provider (no password saved for
        // it) gets the provider first, not its username (an emailed code next).
        // The user allowed a provider for this login: with no password field
        // here, that first (a username-first form often leads to an emailed code).
        const viaProvider = acct === item && !!ssoAccounts.length && !ssoClicked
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
          opts.progress?.('username')
          await fillAs(guard, page, user, username, true)
          filledSomething = true
          recordSubmission(steps, 'username')
          if (!(await submitted(page, user, PASSWORD))) break
        } else if (acct === item && !filledSomething && !loginLink && (loginLink = true) && (await clickLoginLink(page))) {
          // A home page: its "Log in" link, only when it leads to a page this
          // login covers (checked before the click; the next step checks the
          // page it reached again).
          debug('followed the log in link')
          resetLoop()
          await settled(page)
          await settle(page)
        } else if (acct === item && !filledSomething && ways < 2 && password && (await clickOption(page, PASSWORD_WAY, NOT_PASSWORD_WAY))) {
          // The password form behind a choice ("Continue with email").
          ways++
          debug('opened the password sign-in')
          resetLoop()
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
    const asking = async () => { const a = accountAt(page.url()); return !!a && !!((await recoveryField(page)) || (await firstVisible(page, `${PASSWORD}, ${MASKED_OTP}`)) || ((a.totp?.secret || why === 'code_sent') && (await codeField(page)))) }
    // The step a page shows once the last one went through (a site's 2FA
    // after signing in with a provider), for the same rules: each step once.
    const nextField = async (afterManual = false) => {
      const at = accountAt(page.url())
      if (!at || requestedRecovery || (intervention && !afterManual) || why === 'recovery_code_required') return false
      const { tried, lastStep } = stepsFor(at)
      return !!((at === item && tried.has('password') && canRequestRecovery(page) && (await recoveryField(page)))
        || (lastStep === 'username' && !tried.has('password') && (await firstVisible(page, `${PASSWORD}, ${MASKED_OTP}`)))
        || (at.totp?.secret && (tried.has('password') || (at === item && ssoClicked)) && !tried.has('otp')
          && !!(await codeField(page))))
    }
    // A passkey page need not have an input at all. The ordinary nextField
    // check cannot resume it after a provider handoff or a late render.
    const resumeAuthenticator = async () => {
      if ((intervention && intervention !== 'passkey') || why === 'recovery_code_required' || requestedRecovery) return false
      const url = page.url()
      const acct = accountAt(url)
      if (!acct?.totp?.secret) return false
      const steps = stepsFor(acct)
      if (steps.tried.has('otp') || steps.appSwitches >= 2) return false
      const human = await manualStep(page)
      if (human ? human !== 'passkey' : !(await challenge(page)) || !!(await firstVisible(page, `${PASSWORD}, ${USER}`))) return false
      if (await codeField(page) || await recoveryField(page)) return false
      if (!(await findOption(page, APP_OPTION, NOT_APP))
        && (steps.appMenuOpened || !(await findOption(page, MORE_OPTIONS, NOT_OPTIONS, false, NOT_APP)))) return false
      if (page.url() !== url || accountAt(url) !== acct) return false
      debug(`switchToApp: resuming after render at ${debugPage(url)}`)
      intervention = undefined; why = undefined; note = undefined
      await drive()
      return true
    }
    await drive()
    const handoffUrl = page.url()
    if (accountAt(handoffUrl) === item && onSiteAfterProvider(item) && item.totp?.secret && !stepsFor(item).tried.has('otp')
      && (!intervention || intervention === 'passkey') && (intervention === 'passkey' || await challenge(page))) {
      // Let the first site challenge hydrate without waiting for a code field
      // that is deliberately hidden until the authenticator option is chosen.
      debug(`switchToApp: waiting for site challenge controls at ${debugPage(handoffUrl)}`)
      const until = Date.now() + 4_000
      while (Date.now() < until && page.url() === handoffUrl) {
        if (await resumeAuthenticator() || (intervention && intervention !== 'passkey') || await codeField(page)) break
        await page.waitForTimeout(250)
      }
    }
    for (let again = 0; again < 3 && (await settled(page), await nextField()); again++) await drive()
    // In a visible window, a submit the site turned down (a bot check on the
    // button, a captcha under the form) is the person's to finish: OTPilot
    // never submits again, it waits for the page to move on, and fills a 2FA
    // code that shows up then.
    // Not done while a field still asks, a submitted username hasn't led to
    // the password yet, or a bot check is up (its fields hidden is no success).
    // A 2FA step after the password that OTPilot couldn't fill: no code in
    // this copy, or no way to the authenticator app.
    const secondStep = async () => {
      const at = accountAt(page.url())
      if (!at) return false
      const { lastStep, appMenuLanding, menuPending } = stepsFor(at)
      if (lastStep !== 'password' && !onSiteAfterProvider(at)) return false
      // A methods menu OTPilot opened is still a pending 2FA step until the OTP
      // is submitted. menuPending covers cross-origin landings (same account
      // covers both hosts); appMenuLanding covers the same-origin case where we
      // also know the exact landing URL.
      if (menuPending) return true
      if (appMenuLanding && page.url() === appMenuLanding.url) return true
      return (await challenge(page)) || !!(await codeField(page))
    }
    const pending = async () => (await asking()) || (!!accountAt(page.url())
      && ((lastStepAt(page.url()) === 'username' && !!(await firstVisible(page, USER))) || (await botCheck(page)) || (await secondStep())))
      || (lastSubmission !== 'username' && await unanswered(page))
    const stillShowing = async (): Promise<StillShowing | undefined> => {
      if (!accountAt(page.url())) return undefined
      if ((await botCheck(page)) || (await unsolvedCheck(page))) return 'bot_check'
      if (await firstVisible(page, PASSWORD)) return 'password_form'
      if ((await firstVisible(page, MASKED_OTP)) || (await codeField(page))) return lastStepAt(page.url()) === 'otp' ? 'code_form' : 'second_step'
      if (await secondStep()) return 'second_step'
      if (lastStepAt(page.url()) === 'username' && (await firstVisible(page, USER))) return 'username_form'
      return undefined
    }
    // A vanished prompt or a redirect is not success. Require a newly
    // observed sign-out action on the granted app (not the provider), without
    // a remaining credential/verification prompt or a sign-in error.
    const confirmedApp = async () => {
      const url = page.url()
      if (!prompt || !(covers(url) || directEnd(url)) || ssoCovers(url) ||
          (prompt.hadSignOut && new URL(prompt.url).origin === new URL(url).origin)) return false
      return await showsSignOut(page) && !(await manualStep(page).catch(() => true))
        && !(await pending()) && !(await codeField(page)) && !(await firstVisible(page, USER))
        && !(await siteSays(page)) && page.url() === url
    }
    // A permitted SPA may hydrate its signed-in UI after changing the URL.
    // Give that landing a brief grace period inside the existing human budget.
    const APP_CONFIRM_MS = 5_000
    let appUntil = 0
    let confirmedUrl: string | undefined
    const manualWait = intervention || why === 'recovery_code_required' || (!headless && filledSomething && await unsolvedCheck(page))
    if (!headless && !requestedRecovery && (manualWait || (filledSomething && await pending() && !(await siteSays(page))))) {
      personWaited = true
      opts.progress?.('intervention', intervention ?? (manualWait === true && why !== 'recovery_code_required' ? 'captcha' : undefined))
      // A person who explicitly opened a visible window gets a bounded pause.
      // Do not fill or submit anything while the same manual step is showing.
      while (humanLeft() > 0 && !(await siteSays(page))) {
        // The person is at the page: what it does meanwhile (reloading
        // itself while it waits for them) is no redirect loop.
        resetLoop()
        // A page the person opened (a click on a link) is read once it has
        // loaded: half drawn, it would look like nothing is asked any more.
        const seen = navsStarted
        await settled(page)
        await fillHooks.whileWaiting?.(page)
        if (await resumeAuthenticator()) {
          appUntil = 0
          if (intervention) opts.progress?.('intervention', intervention)
          continue
        }
        if (intervention) {
          // The direct provider sign-in's end (myaccount.google.com) is waited
          // on like the login's own pages: nothing is filled there (accountAt
          // stays null), it can only be confirmed as signed in.
          const at = accountAt(page.url())
          if (!at && !directEnd(page.url())) break
          const current = await manualStep(page)
          if (current && current !== intervention) {
            appUntil = 0
            await stopForHuman(current)
            opts.progress?.('intervention', current)
          } else if (!current) {
            const url = page.url()
            const changed = !!prompt && url !== prompt.url
            const appLanding = changed && (covers(url) || directEnd(url)) && !ssoCovers(url)
            if (appLanding) {
              appUntil ||= Date.now() + Math.min(APP_CONFIRM_MS, humanLeft())
              if (Date.now() >= appUntil) break
            }
            if (await confirmedApp() && page.url() === url && humanLeft() > 0 && (!appUntil || Date.now() < appUntil)) {
              confirmedUrl = url
              break
            }
            if (await nextField(true)) {
              appUntil = 0
              intervention = undefined; why = undefined; note = undefined
              await drive()
              if (intervention) opts.progress?.('intervention', intervention)
              continue
            }
            if (changed && !appLanding) break
          }
        }
        if (!intervention && !(await pending())) {
          // The person clicked meanwhile: that was a page half gone, not the end of the sign-in.
          if (navsStarted !== seen) continue
          break
        }
        if (await nextField()) { await drive(); if (intervention) opts.progress?.('intervention', intervention); continue }
        const left = Math.min(humanLeft(), appUntil ? appUntil - Date.now() : Infinity)
        if (left <= 0) break
        await page.waitForTimeout(Math.min(400, left))
      }
      await settle(page)
    }
    await settled(page)
    const stillAsking = await pending()
    const completionUrl = page.url()
    const confirmedIntervention = !!intervention && confirmedUrl === completionUrl && await confirmedApp() && page.url() === completionUrl
    let offeredAuthenticator = false
    if (!confirmedIntervention && !intervention && stillAsking && !!accountAt(page.url())) {
      const human = await manualStep(page)
      offeredAuthenticator = why !== 'recovery_code_required' && (!human || human === 'passkey')
        && accountAt(page.url()) === item && !item.totp?.secret
        && (stepsFor(item).lastStep === 'password' || onSiteAfterProvider(item)) && await challenge(page)
        && !(await codeField(page)) && !(await firstVisible(page, `${PASSWORD}, ${USER}`)) && await appOptionVisible(page)
      if (offeredAuthenticator) appVisible = true
      else if (human) await stopForHuman(human)
    }
    if (stillAsking && !intervention && why !== 'recovery_code_required' && !!accountAt(page.url()) && (await recoveryField(page))) {
      why = 'recovery_code_required'
      note = recoveryNote(page.url())
    }
    const stuckAt2fa = stillAsking && !intervention && why !== 'recovery_code_required' && (await secondStep())
    const eligibleAuthenticator = stuckAt2fa && accountAt(page.url()) === item && !item.totp?.secret ? await codeField(page) : null
    const needsAuthenticator = offeredAuthenticator
      || (!!eligibleAuthenticator && await authenticatorField(eligibleAuthenticator) && !(await manualStep(page)))
    debug(`done: ${debugPage(completionUrl)}, still asking ${stillAsking}, last step ${lastStepAt(completionUrl)}${stuckAt2fa ? ', at a 2FA step' : ''}`)
    if (stuckAt2fa && !note) {
      why = needsAuthenticator ? 'no_2fa_code' : '2fa_step'
      note = needsAuthenticator
        ? 'This agent has no authenticator code for this login. Review this login’s authenticator setup and this agent’s permission for this login only. Do not save an emailed code or the current six-digit code as the secret.'
        : `After the password the site asks for a second step OTPilot cannot complete. ${await appOptionVisible(page) ? 'The user can choose the authenticator-app option shown on the page.' : 'Ask the user to check the available verification methods themselves.'}`
    }
    // A sign-in that never got past the username (rejected, or a step OTPilot
    // can't see) isn't one: only a submitted password or code counts.
    // In a visible window the person may enter an emailed or recovery code
    // themselves. The npm-only success check is for automated recovery, not
    // a recovery the user finished themselves on another saved site.
    const personFinished = confirmedIntervention || (!headless && !intervention && !stillAsking && covers(page.url()) && !ssoCovers(page.url())
      && why === 'recovery_code_required' && !requestedRecovery && stepsFor(item).tried.has('password') && !(await siteSays(page)) && await showsSignOut(page))
    if (!personFinished && !headless && !stillAsking && why === 'recovery_code_required' && !requestedRecovery) {
      note = 'OTPilot could not confirm the recovery sign-in. Check the site before trying another code.'
    }
    if (personFinished) { intervention = undefined; why = undefined; note = undefined }
    const unfinished = !personFinished && lastSubmission !== 'password' && lastSubmission !== 'otp'
    // Signing in with a provider that stopped on the provider's pages (a
    // consent to give, its own check): the site was never reached.
    // (Set inside useProvider: TypeScript can't see it from here.)
    const used = ssoUsed as SsoAccount | null
    const providerHost = (() => { try { return !!used && (SSO_PROVIDERS[used.provider].hosts as readonly string[]).includes(new URL(page.url()).hostname) } catch { return false } })()
    // Only a name, and only where it stops anyway and nothing more specific explains it.
    if (!personFinished && why !== 'recovery_code_required' && (stillAsking || intervention || providerHost) && (!intervention || DELIVERED.has(intervention))
      && !!accountAt(page.url()) && await awaitsPhone(page)) {
      intervention = 'phone_approval'; why = '2fa_step'
      appVisible = await appOptionVisible(page)
      note = `The site asks for ${humanStepName[intervention]}. ${humanSuggestion(intervention, appVisible)}`
    }
    if (!personFinished && !intervention && used && ssoClicked && (providerHost || !filledSomething)) {
      const name = SSO_PROVIDERS[used.provider].name
      // The provider asks for the app's code and this agent's copy of that account holds none.
      if (accountAt(page.url()) === used.item && !used.item.totp?.secret && stepsFor(used.item).tried.has('password')) {
        const field = await codeField(page)
        const human = await manualStep(page).catch(unread)
        if ((!human || human === 'passkey') && await verificationShown(page) && ((field && await authenticatorField(field)) || await appOptionVisible(page))) {
          return {
            status: 'needs_user', sent, url: bare(page.url()), title: '', why: 'no_2fa_code', needs: '2fa', provider: used.provider,
            note: `${name} asks for an authenticator code, and this agent's copy of the ${name} login has none. Review that ${name} login's authenticator setup and this agent's permission for it.`,
          }
        }
      }
      return {
        status: 'needs_user', sent, url: bare(page.url()), title: '', why: 'sso_step',
        note: `Signing in with ${name} stopped at the provider (a permission to give, a check, or a step OTPilot doesn't handle). Ask the user to sign in with ${name} there once.`,
      }
    }
    if (!personFinished && (intervention || !filledSomething || stillAsking || unfinished || why === 'recovery_code_required' || why === 'code_sent' || why === '2fa_step' || why === 'sso_step')) {
      // The site never answered the last submit (still working on it after
      // the longest wait): it may well have signed in meanwhile.
      const slow = filledSomething && !note && wait.slow
      // A bot check that showed up once something was sent (a captcha under the form).
      const checked = filledSomething && !note && covers(page.url()) && (await botCheck(page))
      // A check in the form that never passed (Cloudflare's Turnstile): what kept the submit waiting.
      const quiet = filledSomething && !note && !checked && lastSubmission !== 'username' && await unanswered(page)
      const unsolved = filledSomething && !note && !checked && !!accountAt(page.url()) && ((await unsolvedCheck(page)) || (quiet && await unsolvedOutside(page)))
      if (unsolved) {
        why = 'bot_check'
        note = 'The sign-in form has a bot check (Cloudflare Turnstile or a captcha). Ask the user to sign in themselves.'
      }
      // What the page itself says (limited, wrong password), when nothing more specific is known.
      const said = filledSomething && !note && !checked && !unsolved && !!accountAt(page.url()) ? await siteSays(page) : null
      if (said === 'limited') {
        why = 'limited'
        note = 'The site says it has temporarily limited sign-ins (too many attempts). Don\'t call browser_login again for now: retrying makes it last longer. Tell the user to try later.'
      } else if (said === 'wrong_password') {
        why = 'wrong_password'
        note = 'The site says the username or password is wrong. Ask the user to check that login in OTPilot (Vault).'
      }
      // What the page still shows, when nothing more specific is known.
      const still: StillShowing | undefined = filledSomething && !note && !slow ? (checked ? 'bot_check' : await stillShowing()) : undefined
      return {
        status: 'needs_user',
        sent,
        ...(still ? { still } : {}),
        ...(why === 'no_2fa_code' && needsAuthenticator && !intervention ? { needs: '2fa' as const } : {}),
        intervention: intervention ?? (checked || unsolved ? 'captcha' : undefined), appVisible,
        url: bare(page.url()),
        title: '',
        why: why ?? (!filledSomething ? 'no_form' : checked ? 'bot_check' : slow || (quiet && !still) ? 'no_answer' : 'still_asking'),
        note: note || (checked
          ? 'The site showed a bot check (captcha) once the sign-in was sent. Ask the user to sign in themselves.'
          : slow
          ? `The site didn't answer the sign-in within ${Math.round(submitWait.busyMs / 1000)} s (it may be waking up). Check the site before trying again; nothing was resubmitted.`
          : still
          ? stillNote(still, !headless)
          : quiet
          ? 'The sign-in was sent, but the site stayed on the same page and nothing shows it signed in, so no session was saved. Ask the user to sign in themselves, or to check the site before trying again; nothing was resubmitted.'
          : filledSomething
          ? (headless
            ? 'The site is still asking for credentials or a code (wrong password, a captcha, or a step OTPilot doesn\'t handle). Ask the user to sign in.'
            : 'The site is still asking for credentials or a code after the window OTPilot opened waited for the user (wrong password, or a check nobody cleared). Ask the user to sign in.')
          : 'No sign-in form found. If the sign-in is on another page of the saved site, pass its address as url.'),
      }
    }
    opts.progress?.('save_session')
    if (opts.signal?.aborted) return cancelled(page.url())
    // The one way out for a session (signed in, or one to keep with a new site). With nobody at the page, a
    // code still unsent after leaving the plain path is never a sign-in, wherever it ended, unless a sign-out
    // on one of the login's pages that asks for nothing says the site let it in by itself.
    if (alone && [...stepsBy.values()].some(s => s.unresolved)) {
      const own = covers(page.url()) || !!directEnd(page.url())
      if (!(own && await showsSignOut(page) && !(await challenge(page)) && !(await codeField(page)) && !(await manualStep(page).catch(() => true)))) {
        return { status: 'needs_user', sent, url: bare(page.url()), title: '', why: '2fa_step', ...(ssoUsed ? { provider: (ssoUsed as SsoAccount).provider } : {}),
          note: own ? 'The site still asks for a verification code OTPilot couldn\'t enter. Ask the user to check the site, or to sign in themselves.'
            : `The sign-in moved on to another site ("${new URL(page.url()).hostname}") while a verification code OTPilot couldn't enter was still asked for, so no session was saved. Ask the user to sign in themselves.` }
      }
    }
    const state = await context.storageState()
    if (opts.signal?.aborted) return cancelled(page.url())
    if (personFinished && (page.url() !== completionUrl || !(covers(page.url()) || directEnd(page.url())))) {
      return { status: 'needs_user', why: 'still_asking', url: bare(start), title: '', sent,
        note: 'The site moved again before OTPilot could save a confirmed session. Check the sign-in yourself.' }
    }
    // Only the cookies and origins of the login's sites that were visited;
    // never an identity provider's, unless the sign-in started there.
    const startHost = (() => { try { return new URL(start).hostname } catch { return '' } })()
    const endedDirect = directEnd(page.url())
    if (!covers(page.url()) && !endedDirect) {
      const fh = (() => { try { return new URL(page.url()).hostname } catch { return page.url() } })()
      let addSite: LoginResult['addSite']
      const dest = new URL(page.url())
      const relation = SiteRelation.relation(startHost, fh)
      const lastHop = landing && SiteRelation.relation(landing.from, fh)
      // A start the agent chose (agentChose) may name the destination (?next=…): never offered.
      // Same origin, not the same URL: the app may pushState on load (a new
      // document resets `landing`).
      const sameOrigin = (u: string) => { try { return new URL(u).origin === dest.origin } catch { return false } }
      // The providers whose domains hold the destination: their own domains
      // (google.<suffix>, gmail.com, youtube.com, github.com) and the ones
      // whose cookies the session never carries (gstatic.com).
      const endProviders = new Set<SsoProvider>([
        ...[providerDomainAt(page.url())].filter((p): p is SsoProvider => !!p),
        ...(Object.entries(SSO_PROVIDERS) as [SsoProvider, (typeof SSO_PROVIDERS)[SsoProvider]][]).filter(([, def]) => def.cookies.test(fh)).map(([id]) => id),
      ])
      // The same rule as the extension's siteCheck: never a host that would
      // make the login a mixed one, or hold two providers.
      const withHost = [...(item.urls || []), fh]
      const makesMixed = Vault.mixedProviders(withHost).length > 0
        || new Set(withHost.map(u => Vault.providerOfPattern(u)).filter(Boolean)).size > 1
      if (landing && !agentChose && (lastHop === 'same' || lastHop === 'other') && dest.protocol === 'https:' && !dest.username && !dest.password && sameOrigin(landing.url)
        && (relation === 'same' || relation === 'other') && sameOrigin(completionUrl)
        // Never a sign-in provider's domain (google.<suffix>, gmail.com,
        // youtube.com, github.com…), unless the sign-in started on that
        // provider's own sign-in (a direct Google login).
        && ![...endProviders].some(p => !(SSO_PROVIDERS[p].hosts as readonly string[]).includes(startHost))
        && !makesMixed) {
        const proposed = sessionPolicy(state as StorageState, item.urls, new Set([...visitedHosts, fh]),
          new Set([...visitedOrigins, dest.origin]), startHost, fh, h => h === fh || coversHost(h))
        if (!proposed.refused) addSite = { from: startHost, host: fh, same: relation === 'same', state: proposed.state }
      }
      return { status: 'needs_user', url: bare(page.url()), title: '', sent, addSite, ...(used ? { provider: used.provider } : {}), why: 'export_refused' as const,
        note: `The sign-in ended on "${fh}", which this login does not cover. Add it to this login's saved sites in OTPilot if it belongs to the same app.` }
    }
    const finalHost = (() => { try { return new URL(page.url()).hostname } catch { return '' } })()
    const coveredHosts = item.urls.map(u => { try { return new URL(loginUrl(u)).hostname } catch { return '' } }).filter(Boolean)
    // A direct provider sign-in that ended on another of the provider's own
    // domains: the pages it went through there count as visited, and only the
    // provider's cookies and storage go out (never a third party's or another
    // provider's).
    const directSession = (state: StorageState) => {
      const p = sessionPolicy(state, coveredHosts, new Set([...visitedHosts, ...providerHosts]), new Set([...visitedOrigins, ...providerOrigins]),
        startHost, finalHost, h => coversHost(h) || onOwnDomain(`https://${h}/`))
      if (p.refused) return p
      // The same explicit list that allowed ending there (never the provider's broad patterns).
      return { ...p, state: keepProviderOwn(p.state, ownProvider!) }
    }
    const policy = endedDirect ? directSession(state as StorageState) : sessionPolicy(state as StorageState, coveredHosts, visitedHosts, visitedOrigins, startHost, finalHost, coversHost)
    if (policy.refused) {
      return { status: 'needs_user', url: bare(page.url()), title: '', sent, why: 'export_refused' as const, note: policy.note }
    }
    let pageTitle = ''
    try { pageTitle = await page.title() } catch { /* no title */ }
    if (opts.signal?.aborted) return cancelled(page.url())
    const via = ssoUsed as SsoAccount | null
    return { status: 'signed_in', url: bare(page.url()), title: pageTitle, session: policy.state, sent, ...(via ? { provider: via.provider } : {}), ...(policy.providerWarning ? { note: policy.providerWarning } : {}) }
  } catch (e) {
    // Cancelled: whatever failed after the browser was closed is no reason.
    if (opts.signal?.aborted) return cancelled(start)
    if (e instanceof RedirectLoop) return { status: 'needs_user', url: bare(start), title: '', why: 'site_error',
      note: 'The sign-in kept redirecting between the same pages (a redirect loop), so OTPilot stopped. Ask the user to open the site in their own browser and check its sign-in.' }
    if (e instanceof RoleChanged) return { status: 'needs_user', url: bare(start), title: '', why: 'site_error',
      note: 'The page changed to another site just before OTPilot filled it, so nothing was filled there. Try again once; if it happens again, ask the user to sign in themselves.' }
    if (e instanceof FormChanged) return { status: 'needs_user', url: bare(start), title: '', why: 'site_error',
      note: 'The form changed into one OTPilot doesn\'t fill (a sign-up, or one whose action it can\'t tell) just before OTPilot filled it, so nothing more went in. Ask the user to sign in themselves.' }
    if (e instanceof FieldRedrawn) return { status: 'needs_user', url: bare(start), title: '', why: 'site_error',
      note: 'The sign-in field kept changing before OTPilot could fill it, so nothing was submitted. Try again once; if it happens again, ask the user to sign in themselves.' }
    // The person closed the window OTPilot opened: nothing more to do there.
    // Only return window_closed when a browser was actually opened and later closed.
    if (handle && (closed || !handle.browser.isConnected())) {
      return { status: 'needs_user', url: start, title: '', why: 'window_closed', note: 'The sign-in window was closed before the sign-in finished. Ask the user to sign in themselves.' }
    }
    throw e
  } finally {
    // What the last page shows, read before the browser goes (filled into the result already returned).
    if (sawPage && !opts.signal?.aborted && !closed) {
      const page = sawPage
      // Never in the way of the answer (or of the error being thrown).
      try {
        if (accountAt(page.url()) === item) await offeredOn(page, offered)
        if (providerAt(page.url())) facts.atProvider = true
        if ((await siteSays(page)) === 'limited') facts.limited = true
        facts.halted = !(await mayTryMore(page, brake)) || !!facts.limited || (await botCheck(page))
      } catch { facts.halted = true }
    }
    facts.offered = [...offered]
    facts.tried = [...methodsUsed]
    if (usernameSent && !methodsUsed.has('password')) facts.usernameSent = true
    if (missing) facts.missing = true
    opts.signal?.removeEventListener('abort', onAbort)
    await close()
  }
}
