import { createServer, type Server } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { createServer as httpsServer } from 'node:https'
import { execFileSync } from 'node:child_process'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { chromium } from 'playwright-core'
import { browserLogin, humanStep, loginUrl, NPM_RECOVERY_ORIGIN, SSO_PROVIDERS, submitWait, humanWait } from '../src/browser.js'
import { agentSessionDir, writeSessionAtomic } from '../src/sessionStore.js'
import { generateTOTP } from '../src/extension.js'
import { loginItem } from './helpers.js'

// A three-step sign-in (username, then password, then a 2FA code) on a local
// site; signing in sets a session cookie, which the storageState must hold.
const SECRET = 'JBSWY3DPEHPK3PXP'
let server: Server
let base = ''
let browserOk = true
let fixtureHome: string | undefined
let outDir: string
// HEADLESS=1: skip the tests that open a visible window (so none pops up while you work).
const windows = !process.env.HEADLESS
let spaLogins = 0
let ssoPages = 0
let ssoPosts = 0
let googleClicks = 0
let emailedCodePosts = 0
let maskedDeliveryWrites = 0
let usernameSteps = 0
let bankPosts = 0
let signups = 0
let ghTyped = 0
let farHits = 0
let rpProvider = 0
/** How each /rp-upass visit was reached: 'click' (the Next OTPilot clicked), 'enter' (a key handler). */
const rpVia: string[] = []
let rpPwTyped = 0
let rpOtpPosts = 0
let rpCodeTyped = 0
// Final round: how many times each sign-in / code was sent.
let r5Posts = 0
let passWithoutPassword = 0
let r5Codes: string[] = []
const EMAIL = '<input type="email" name="email">'
const probePages: Record<string, string> = {
  // Sign-ups: nothing typed, nothing sent.
  'ctrl-signup': `<form method="post" action="/gh-step">${EMAIL}<button>Sign up</button></form>`,
  'continue-google': `<form method="post" action="/gh-step"><button type="button">Continue with Google</button>${EMAIL}<button>Sign up</button></form>`,
  'signin-google': `<form method="post" action="/gh-step"><button type="button">Sign in with Google</button>${EMAIL}<button>Create account</button></form>`,
  'register-google': `<form method="post" action="/rp/register"><button type="button">Sign in with Google</button>${EMAIL}<input type="password" name="password"><button>Create account</button></form>`,
  'register-switch': `<form method="post" action="/rp/register">${EMAIL}<input type="password" name="password"><button>Create account</button><button type="button">Already have an account? Sign in</button></form>`,
  'register-switch-submit': `<form method="post" action="/rp/register">${EMAIL}<input type="password" name="password" autocomplete="current-password"><button>Sign in</button></form>`,
  'id-signupInput': `<form method="post" action="/gh-step"><input type="email" id="signupInput" name="email"><button>Sign up</button></form>`,
  'id-zipcode': `<form method="post" action="/gh-step"><input type="email" id="zipcode_email" name="email"><button>Subscribe</button></form>`,
  // Forms sent by script (no submit button): the controls around the field decide, never a provider's or a mode switch.
  'signin-google-js': `<form>${EMAIL}<button type="button">Sign in with Google</button><button type="button">Create account</button></form>`,
  'register-switch-js': `<form>${EMAIL}<input type="password" name="password"><button type="button">Create account</button><button type="button">Already have an account? Sign in</button></form>`,
  // A text field whose id only contains "pin" inside a word; an email field whose name has "code" (an email is never a 2FA field).
  'id-signupInput-text': `<form method="post" action="/gh-step"><input type="text" id="signupInput" name="user"><button>Sign up</button></form>`,
  'id-email-code': `<form method="post" action="/gh-step"><input type="email" id="promoCode_email" name="promoCode"><button>Subscribe</button></form>`,
  // Two submits of different kinds (by label, or only by formaction): which one Enter sends is no guess.
  'formaction-modes': `<form method="post" action="/rp-ok">${EMAIL}<input type="password" name="password"><button name="b" value="in">Sign in</button><button formaction="/rp/register" name="b" value="up">Create account</button></form>`,
  'formaction-continue': `<form method="post" action="/rp-ok">${EMAIL}<input type="password" name="password"><button name="b" value="a">Continue</button><button formaction="/rp/register" name="b" value="up">Continue</button></form>`,
  'both-modes-es': `<form method="post" action="/rp-ok">${EMAIL}<input type="password" name="password"><button name="b" value="up">Registrarse</button><button name="b" value="in">Iniciar sesión</button></form>`,
  'both-modes-nl': `<form method="post" action="/rp-ok">${EMAIL}<input type="password" name="password"><button name="b" value="up">Registreren</button><button name="b" value="in">Inloggen</button></form>`,
  // A provider's native submit, and a "Create account" sent by script.
  'provider-submit-js': `<form method="post" action="/rp-ok"><button name="b" value="g">Continue with Google</button>${EMAIL}<button type="button" onclick="fetch('/rp/register', { method: 'POST' })">Create account</button></form>`,
  // No form: helpers beside the fields (Show password, Clear), the action outside their block.
  'noform-show': `<div><div>${EMAIL}<input type="password" name="password"><button type="button">Show password</button></div><button type="button" onclick="fetch('/rp/register', { method: 'POST' })">Create account</button></div>`,
  'noform-clear': `<div><div>${EMAIL}<button type="button" aria-label="Clear">×</button></div><button type="button" onclick="fetch('/rp/register', { method: 'POST' })">Subscribe</button></div>`,
  // A password named like a code under a sign-up action.
  'pin-register': `<form method="post" action="/rp/register">${EMAIL}<input type="password" name="pin"><button>Continue</button></form>`,
  // A lone email box sent by "Submit": no evidence it signs in.
  // The control that would send it says "Join": a current password beside it doesn't make that a sign-in.
  'current-join': `<form method="post" action="/gh-step">${EMAIL}<input type="password" name="password" autocomplete="current-password"><button>Join</button></form>`,
  // Code-like words decided by whole words, and never for an email field: no evidence either way here.
  'text-signupInput-submit': `<form method="post" action="/gh-step"><input type="text" id="signupInput" name="user"><button>Submit</button></form>`,
  'email-code-submit': `<form method="post" action="/gh-step"><input type="email" name="promoCode"><button>Submit</button></form>`,
  // A new password asked beside it, with a "Continue": a sign-up.
  'newpw-beside': `<form method="post" action="/gh-step">${EMAIL}<input type="password" name="pw" autocomplete="new-password"><button>Continue</button></form>`,
  'lone-submit': `<form method="post" action="/gh-step">${EMAIL}<button>Submit</button></form>`,
  // A sign-up image submit, or an icon-only submit, sending to /register before "Sign in".
  'image-register': `<form method="post" action="/rp-ok">${EMAIL}<input type="password" name="password"><input type="image" src="/none.png" alt="" formaction="/rp/register" style="width:24px;height:24px"><button name="b" value="in">Sign in</button></form>`,
  'svg-register': `<form method="post" action="/rp-ok">${EMAIL}<input type="password" name="password"><button formaction="/rp/register"><svg width="16" height="16"><rect width="16" height="16"></rect></svg></button><button name="b" value="in">Sign in</button></form>`,
  // A "Create account" inside a component's open shadow root (current password beside it, or not).
  'shadow-create': `<div>${EMAIL}<input type="password" name="password" autocomplete="current-password"><x-cta></x-cta></div>{cta}`,
  'shadow-create-plain': `<div>${EMAIL}<input type="password" name="password"><x-cta></x-cta></div>{cta}`,
  // A helper in another language beside the fields, "Create account" outside their block.
  'noform-mostrar': `<div><div>${EMAIL}<input type="password" name="password"><button type="button">Mostrar contraseña</button></div><button type="button" onclick="fetch('/rp/register', { method: 'POST' })">Create account</button></div>`,
  // A new password outside the form, joined to it with form=.
  'external-newpw': `<form id="f" method="post" action="/gh-step">${EMAIL}<button>Continue</button></form><input type="password" form="f" name="pw" autocomplete="new-password">`,
  // The user's own typing turns the form into a sign-up (its action, or the password into a new one) after OTPilot found it.
  'flip-to-register': `<form method="post" action="/rp-ok"><input type="email" name="email" id="email"><input type="password" name="password" id="password"><button>Sign in</button></form>{flip}`,
  'flip-newpw': `<form method="post" action="/rp-ok"><input type="email" name="email" id="email"><input type="password" name="password" id="password"><button>Sign in</button></form>{flip}`,
  'far-link': '<nav><a href="{far}/gh-login">Sign in</a></nav><h1>Welcome</h1>',
  // Sign-ins: signed in.
  'ok-es': `<form method="post" action="/rp-ok">${EMAIL}<input type="password" name="password"><button type="button">Registrarse</button><button>Inicia sesión</button></form>`,
  'ok-nl': `<form method="post" action="/rp-ok">${EMAIL}<input type="password" name="password" autocomplete="current-password"><button>Inloggen</button><button type="button">Registreren</button></form>`,
  'ok-sv': `<form method="post" action="/rp-ok">${EMAIL}<input type="password" name="password" autocomplete="current-password"><button>Logga in</button><button type="button">Registrera</button></form>`,
  'ok-en': `<form method="post" action="/rp-ok">${EMAIL}<input type="password" name="password"><button>Sign in</button><button type="button">Sign up</button></form>`,
  // Google: "Create account" that doesn't send the form beside "Next" (native, a role=button in the form, no form at all).
  'ok-google-native': `<form method="post" action="/rp-ok">${EMAIL}<input type="password" name="password"><button type="button">Create account</button><button>Next</button></form>`,
  'ok-ustep-form': `<form onsubmit="event.preventDefault()"><input type="email" name="identifier" id="identifier"><button type="button">Create account</button><div role="button" tabindex="0" id="next">Next</div></form>{ustep}`,
  'ok-ustep-noform': `<div><input type="email" name="identifier" id="identifier"><div><button type="button">Create account</button><div role="button" tabindex="0" id="next">Next</div></div></div>{ustep}`,
  // A username step whose only evidence is its button's words, in other languages.
  'ok-es-user': `<form action="/rp-upass"><input type="email" name="email"><button>Inicia sesión</button></form>`,
  'ok-nl-user': `<form action="/rp-upass"><input type="email" name="email"><button>Inloggen</button></form>`,
  'ok-sv-user': `<form action="/rp-upass"><input type="email" name="email"><button>Logga in</button></form>`,
  // The provider's submit first and a Next sent by script; a Next without a form listening to clicks only.
  'ok-provider-js-next': `<form method="post" action="/rp-ok"><button name="b" value="g">Continue with Google</button><input type="email" name="identifier" id="identifier"><button type="button" id="next">Next</button></form>{clickonly}`,
  'ok-noform-click-next': `<div><input type="email" name="identifier" id="identifier"><div role="button" tabindex="0" id="next">Next</div></div>{clickonly}`,
  // A provider's submit first in the form: OTPilot clicks "Sign in" (Enter would send the provider's).
  'ok-provider-first': `<form method="post" action="/rp-ok"><button name="b" value="g">Continue with Google</button>${EMAIL}<input type="password" name="password"><button name="b" value="in">Sign in</button></form>`,

}
let ghSignupPosts = 0
let coldLogins = 0
let hungLogins = 0
let lastKeyPosts = 0
let autoSubmits = 0
let appOptionVisits = 0
let otherFactorVisits = 0
let appOptionLoopVisits = 0
const pathsVisited = new Set<string>()
let otpPosts = 0  // POST to /otp: a TOTP was submitted
let challengeDelivered = 0  // the server responded to the password POST with a challenge page

// Like real sites, a code from the previous 30-second window still counts
// (the window can turn between filling and the server checking it).
const recent: { code: string; at: number }[] = []
const note = async () => { recent.push({ code: await generateTOTP(SECRET), at: Date.now() }) }
void note()
setInterval(note, 1000).unref()
const validCode = async (code: string | null) => !!code
  && (code === (await generateTOTP(SECRET)) || recent.some(r => r.code === code && Date.now() - r.at < 35_000))

const page = (body: string) => `<!doctype html><html><head><title>Acme</title></head><body>${body}</body></html>`

beforeAll(async () => {
  humanWait.ms = 35_000 // nobody is here to act: don't wait the full 3 minutes
  // Use the real private-session preflight and writer on every OS. A Windows
  // fixture must sit under a private profile directory, not a shared temp.
  fixtureHome = mkdtempSync(join(process.platform === 'win32' ? homedir() : tmpdir(), 'otpilot-browser-home-'))
  outDir = agentSessionDir('browser-test', fixtureHome)
  server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://x')
    pathsVisited.add(url.pathname)
    let data = ''
    for await (const c of req) data += c
    const form = new URLSearchParams(data)
    const html = (b: string, headers: Record<string, string> = {}) => { res.writeHead(200, { 'content-type': 'text/html', ...headers }); res.end(page(b)) }
    if (url.pathname === '/') return html('<form method="post" action="/user"><input name="email" type="email" autocomplete="username"><button>Next</button></form>')
    if (url.pathname === '/user') return form.get('email') === 'ops@acme.io'
      ? html('<form method="post" action="/pass"><input type="password" name="pw"><button>Sign in</button></form>')
      : html('wrong user')
    if (url.pathname === '/pass' && !form.get('pw')) passWithoutPassword++
    if (url.pathname === '/pass') return form.get('pw') === 'hunter2-secret'
      ? html('<form method="post" action="/otp"><label>Authenticator code or backup code <input name="code" placeholder="Authenticator code or backup code" inputmode="numeric" maxlength="6" autocomplete="one-time-code"></label><button>Verify</button></form>')
      : html('<form method="post" action="/pass"><input type="password" name="pw"></form>')
    // A single-page sign-in that takes a while to answer, then rejects.
    if (url.pathname === '/spa') return html(`<input name="email" type="email" autocomplete="username"><input type="password" name="pw"><p id="err"></p>
      <script>document.querySelector('[name=pw]').addEventListener('keydown', e => { if (e.key !== 'Enter') return
        fetch('/spa-login', { method: 'POST' }).then(() => setTimeout(() => { err.textContent = 'Try again later' }, 1500)) })</script>`)
    // Username first, then the password field shows under it on the same page.
    if (url.pathname === '/reveal') return html(`<form method="post" action="/pass"><input name="email" type="email" autocomplete="username">
      <input type="password" name="pw" style="display:none"><button>Continue</button></form>
      <script>document.forms[0].addEventListener('submit', e => { if (document.querySelector('[name=pw]').style.display !== 'none') return
        e.preventDefault(); setTimeout(() => { document.querySelector('[name=pw]').style.display = '' }, 500) })</script>`)
    // Password and code on one page: the code field shows once the password is sent (Enter or Go), the password stays.
    if (url.pathname === '/both') return html(`<form method="post" action="/otp"><input type="password" name="pw">
      <input name="code" autocomplete="one-time-code" style="display:none"><button>Go</button></form>
      <script>document.forms[0].addEventListener('submit', e => { if (document.querySelector('[name=code]').style.display !== 'none') return
        e.preventDefault(); document.querySelector('[name=code]').style.display = '' })</script>`)
    // The password form behind a choice (Vercel, many SaaS): a provider first, then email.
    if (url.pathname === '/choice') return html(`<button id="g" onclick="location.href='/google-sso'">Continue with Google</button>
      <button onclick="document.getElementById('f').hidden = false; this.remove()">Continue with Email</button>
      <form id="f" hidden method="post" action="/pass"><input name="email" type="email" autocomplete="username"><input type="password" name="pw"><button>Sign in</button></form>`)
    // Only a link by email: nothing OTPilot can sign in with.
    if (url.pathname === '/magic') return html('<button>Email me a sign-in link</button>')
    // "Continue with Google" leading somewhere that isn't Google's sign-in host.
    if (url.pathname === '/cf-access') return html(`<a href="http://localhost:${(server.address() as { port: number }).port}/fake-google">Google Workspace &#x30FB; GSuite</a><form><input name="email" type="email" placeholder="you@example.com"><button type="button">Send login code</button></form>`)
    if (url.pathname === '/sso-only') return html(`<button onclick="location.href='http://localhost:${(server.address() as { port: number }).port}/fake-google'">Continue with Google</button>`)
    if (url.pathname === '/fake-google') { ssoPages++; return html('<form method="post" action="/fake-google-post"><input type="email" name="identifier"><input type="password" name="Passwd"><button>Next</button></form>') }
    if (url.pathname === '/fake-google-post') { ssoPosts++; return html('posted') }
    if (url.pathname === '/google-sso') { googleClicks++; return html('google') }
    // Vercel: the email first, then a code the site emailed (not the app's).
    if (url.pathname === '/recovery-help') return html('<h1>Two-Factor Authentication</h1><form method="post" action="/emailed-code-post"><label>Enter a backup code if you cannot access your authenticator <input name="code" autocomplete="one-time-code"></label><button>Verify</button></form>')
    if (url.pathname === '/manual-sms') return html('<p>We sent a code by text message. <button>Resend</button></p><form method="post" action="/email-code-ok"><input name="otp" autocomplete="one-time-code"><button>Verify</button></form><button>Use your authenticator app</button>')
    if (url.pathname === '/title-email') return html('<script>document.title = "Check your email"</script><form method="post" action="/email-code-ok"><input name="otp" autocomplete="one-time-code"><button>Verify</button></form>')
    const deliveryFields: Record<string, string> = {
      '/delivery-label': '<label for="entry">SMS passcode</label><input id="entry">',
      '/delivery-aria-label': '<input aria-label="Email verification code">',
      '/delivery-placeholder': '<input placeholder="SMS code">',
    }
    if (Object.hasOwn(deliveryFields, url.pathname)) return html(data
      ? `<form method="post" action="/email-code-ok">${deliveryFields[url.pathname]}<button>Verify</button></form>`
      : '<form method="post"><input name="pw" type="password"><button>Sign in</button></form>')
    if (url.pathname === '/masked-email-after-username' && req.method === 'GET') return html(
      '<form method="post"><input name="email" type="email" autocomplete="username"><button>Next</button></form>')
    const maskedHints: Record<string, string> = {
      '/masked-sms': 'placeholder="SMS passcode"',
      '/masked-email-after-username': 'aria-label="Email verification code"',
      '/masked-otp-sms': 'autocomplete="one-time-code" aria-label="SMS"',
      '/masked-otp-unlabelled': 'autocomplete="section-login ONE-TIME-CODE"',
      '/masked-otp-after-password': 'autocomplete="section-login one-time-code"',
    }
    if (url.pathname === '/masked-otp-after-password' && req.method === 'GET') return html(
      '<form method="post"><input name="pw" type="password" autocomplete="current-password"><button>Sign in</button></form>')
    if (Object.hasOwn(maskedHints, url.pathname)) {
      if (form.get('email') === 'ops@acme.io') usernameSteps++
      return html(`<form method="post" action="/delivery-write" onsubmit="navigator.sendBeacon('/delivery-write'); return false">
        <input type="password" name="pw" ${maskedHints[url.pathname]} oninput="navigator.sendBeacon('/delivery-write')"><button>Verify</button></form>`)
    }
    if (url.pathname === '/delivery-write') { maskedDeliveryWrites++; return html('unexpected write') }
    const phoneHints: Record<string, string> = {
      '/phone-app': 'Enter the code from your authenticator app on your phone',
      '/phone-app-label': 'Authenticator app on your phone',
      '/phone-sms': 'Enter the code from your authenticator app on your phone or the code sent by SMS',
      '/phone-ambiguous': 'Enter the verification code on your phone',
    }
    if (Object.hasOwn(phoneHints, url.pathname)) {
      const app = url.pathname.startsWith('/phone-app')
      const input = `<input name="code" autocomplete="one-time-code" aria-label="${phoneHints[url.pathname]}" ${app ? '' : `oninput="navigator.sendBeacon('/delivery-write')"`}>`
      return html(data
        ? `<form method="post" action="${app ? '/otp' : '/delivery-write'}">${input}<button>Verify</button></form>`
        : '<form method="post"><input name="pw" type="password" aria-label="Email account password"><button>Sign in</button></form>')
    }
    if (url.pathname === '/verify-ambiguous') return html(data
      ? '<h1>Verification code</h1><h2>Can’t use your authenticator app?</h2><form method="post" action="/email-code-ok"><label>Enter your code <input name="otp" autocomplete="one-time-code"></label><button>Verify</button></form><button>Use your authenticator app</button>'
      : '<form method="post"><input name="pw" type="password"><button>Sign in</button></form>')
    if (url.pathname === '/username-decoys') return html('<form method="post" action="/user"><input type="submit" id="user-submit" value="Continue"><input type="button" name="email-button" value="Not a username"><input type="hidden" autocomplete="username"><input type="email" name="email"><button>Continue</button></form>')
    if (url.pathname === '/email-then-pass') return html('<form method="post" action="/email-code-manual"><input name="email" type="email" autocomplete="username"><button>Continue with Email</button></form>')
    if (url.pathname === '/email-code-manual') return html(`<h1>Check your email</h1><p>We sent a code to ops@acme.io.</p><form method="post" action="/email-code-ok"><input name="code" autocomplete="one-time-code" inputmode="numeric"><button>Verify</button></form><script>setTimeout(() => { document.querySelector('input').value = '123456'; document.querySelector('form').requestSubmit() }, 1500)</script>`)
    if (url.pathname === '/email-code-ok') return html('<form method="post" action="/pass"><input type="password" name="pw"><button>Sign in</button></form>')
    if (url.pathname === '/recovery') return html('<h1>Two-Factor Authentication</h1><form method="post" action="/emailed-code-post"><label>Recovery code <input name="code" autocomplete="one-time-code"></label><button>Verify</button></form>')
    if (url.pathname === '/masked-recovery') return html(req.method === 'POST'
      ? `<form method="post" action="/delivery-write" onsubmit="navigator.sendBeacon('/delivery-write'); return false">
        <label>Recovery code <input type="password" name="code" autocomplete="section-login one-time-code" oninput="navigator.sendBeacon('/delivery-write')"></label><button>Verify</button></form>`
      : '<form method="post"><input type="password" name="pw" autocomplete="current-password"><button>Sign in</button></form>')
    if (url.pathname === '/email-first') return html('<form method="post" action="/email-code"><input name="email" type="email" autocomplete="username"><button>Continue with Email</button></form>')
    if (url.pathname === '/email-code') return html('<h1>Check your email</h1><p>We sent a code to ops@acme.io.</p><form method="post" action="/emailed-code-post"><input name="code" autocomplete="one-time-code" inputmode="numeric"><button>Verify</button></form>')
    if (url.pathname === '/emailed-code-post') { emailedCodePosts++; return html('posted') }
    // Google: autocomplete lists more than one token ("username webauthn").
    if (url.pathname === '/tokens') return html('<form method="post" action="/tokens-user"><input type="text" name="identifier" autocomplete="username webauthn"><button>Next</button></form>')
    if (url.pathname === '/tokens-user') return form.get('identifier') === 'ops@acme.io'
      ? html('<form method="post" action="/pass"><input type="password" name="pw"><button>Sign in</button></form>')
      : html('wrong user')
    // A form drawn a couple of seconds after the page loads (Google's password step).
    if (url.pathname === '/late') return html(`<div id="slot"></div><script>setTimeout(() => { document.getElementById('slot').innerHTML =
      '<form method="post" action="/pass"><input name="email" type="email" autocomplete="username"><input type="password" name="pw"><button>Sign in</button></form>' }, 2500)</script>`)
    // Google's code step: /challenge/totp, the code in <input type="tel" name="Pin">.
    if (url.pathname === '/tel-pass') return html('<form method="post" action="/challenge/totp"><input type="password" name="pw"><button>Next</button></form>')
    if (url.pathname === '/challenge/totp') return html('<h1>2-Step Verification</h1><form method="post" action="/otp-pin"><input type="tel" name="Pin"><button>Next</button></form>')
    // A bank's sign-in with a numeric PIN box: not a 2FA step, no code goes there.
    if (url.pathname === '/bank') return html('<h1>Online banking</h1><form method="post" action="/bank-post"><input type="tel" name="pin"><button>Enter</button></form>')
    if (url.pathname === '/bank-post') { bankPosts++; return html('posted') }
    // A home page: its sign-in behind a "Log in" link, beside "Sign up".
    if (url.pathname === '/home') return html('<nav><a href="/signup">Sign Up</a> <a href="/">Log In</a></nav><h1>Ship faster</h1>')
    if (url.pathname === '/signup') { signups++; return html('<form><input name="email" type="email"><button>Create account</button></form>') }
    // GitHub's home page: a "Sign up for GitHub" email box (a registration
    // form) and, in the header, a "Sign in" link to the real sign-in page.
    if (url.pathname === '/gh-home') return html(`<header><a href="/gh-login">Sign in</a> <a href="/gh-join">Sign up</a></header>
      <form method="post" action="/gh-signup?source=home"><label for="user_email">Email address</label><input type="email" id="user_email" name="user_email" autocomplete="email"><button type="submit">Sign up for GitHub</button></form>
      <script>user_email.addEventListener('input', () => fetch('/gh-typed'))</script>`)
    // The same registration box, with no sign-in anywhere on the page (and its button only reads "Get started").
    if (url.pathname === '/gh-only') return html(`<form method="post" action="/gh-start"><input type="email" id="user_email" name="user_email"><button type="submit">Get started</button></form>
      <script>user_email.addEventListener('input', () => fetch('/gh-typed'))</script>`)
    // A newsletter box on a page without any sign-in.
    if (url.pathname === '/news') return html(`<form method="post" action="/gh-newsletter"><input type="email" name="email" placeholder="you@example.com"><button>Subscribe</button></form>
      <script>document.querySelector('[name=email]').addEventListener('input', () => fetch('/gh-typed'))</script>`)
    // Google's identifier step: "Create account" beside "Next"; a German sign-in: "Registrieren" beside "Anmelden".
    if (url.pathname === '/next-create') return html('<form method="post" action="/user"><input name="email" type="email" autocomplete="username"><button type="button">Create account</button><button>Next</button></form>')
    if (url.pathname === '/anmelden') return html('<form method="post" action="/user"><input name="email" type="email"><button type="button">Registrieren</button><button>Anmelden</button></form>')
    // Sign-up forms with a second button that signs in or names a provider, ids that only contain code-like letters,
    // and sign-ins in other languages beside a sign-up button: who sends the form decides.
    if (url.pathname.startsWith('/rp-') && req.method === 'GET' && Object.hasOwn(probePages, url.pathname.slice(4))) {
      const port = (server.address() as { port: number }).port
      const ustep = `<script>const go = via => { location.href = '/rp-upass?via=' + via }; identifier.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); go('enter') } }); next.addEventListener('click', () => go('click'))</script>`
      // A Next that only listens to clicks (Enter does nothing, or sends the form's first submit: a provider's).
      const clickonly = `<script>next.addEventListener('click', () => { location.href = '/rp-upass?via=click' })</script>`
      const cta = `<script>customElements.define('x-cta', class extends HTMLElement { constructor() { super(); const b = document.createElement('button'); b.textContent = 'Create account'; b.addEventListener('click', () => fetch('/rp/register', { method: 'POST' })); this.attachShadow({ mode: 'open' }).append(b) } })</script>`
      const flip = `<script>email.addEventListener('input', () => { const f = document.forms[0]; if (location.pathname.endsWith('to-register')) f.action = '/rp/register'; else password.setAttribute('autocomplete', 'new-password') }); password.addEventListener('input', () => fetch('/rp-pw-typed'))</script>`
      return html(`${probePages[url.pathname.slice(4)].replace('{far}', `http://localhost:${port}`).replace('{ustep}', ustep).replace('{clickonly}', clickonly).replace('{cta}', cta).replace('{flip}', flip)}<script>document.querySelectorAll('input').forEach(i => i.addEventListener('input', () => fetch('/gh-typed')))</script>`)
    }
    // A form without an action on a page whose address names a newsletter: the page's address isn't the form's action.
    if (url.pathname === '/newsletter/login') return req.method === 'POST' ? html('<h1>Dashboard</h1><a href="/logout">Sign out</a>', { 'set-cookie': 'session=sub; Path=/' })
      : html(`<form method="post">${EMAIL}<input type="password" name="password"><button type="button">Create account</button><button>Next</button></form>`)
    if (url.pathname === '/rp/register' && req.method === 'POST') { ghSignupPosts++; return html('thanks') }
    if (url.pathname === '/rp-pw-typed') { rpPwTyped++; res.writeHead(204); return res.end() }
    // 2FA after the password: under a sign-up address (a numeric field only), or with a provider's submit first.
    if (url.pathname === '/rp-otp-pass' && req.method === 'POST') { res.writeHead(303, { location: { reg: '/register/verify', flip: '/rp-otp-flip' }[url.searchParams.get('to') || ''] ?? '/rp-otp-provider' }); return res.end() }
    // A code field whose first keystroke turns its form into a sign-up's.
    if (url.pathname === '/rp-otp-flip') return html(`<h1>Two-factor authentication</h1><form method="post" action="/rp-otp-post"><input name="code" id="code" autocomplete="one-time-code"><button name="b" value="v">Verify</button></form>
      <script>code.addEventListener('input', () => { fetch('/rp-code-typed'); document.forms[0].action = '/rp/register' })</script>`)
    // A cookie banner over the whole page, the sign-in under it.
    if (url.pathname === '/r5-modal') return html(`<form method="post" action="/r5-ok"><input type="email" name="email" autocomplete="username"><input type="password" name="pw"><button>Sign in</button></form>
      <div style="position:fixed;inset:0;background:rgba(0,0,0,.4);z-index:9"><p style="background:#fff">We use cookies <button type="button">Accept</button></p></div>`)
    // The sign-in button stays disabled until a Turnstile check nobody solves.
    if (url.pathname === '/r5-turnstile') return html('<form method="post" action="/r5-ok"><input type="email" name="email" autocomplete="username"><input type="password" name="pw"><input type="hidden" name="cf-turnstile-response" value=""><button disabled>Sign in</button></form>')
    // A sign-in answered after 7 s.
    if (url.pathname === '/r5-slow') return html('<form method="post" action="/r5-slow-post"><input type="email" name="email" autocomplete="username"><input type="password" name="pw"><button>Sign in</button></form>')
    if (url.pathname === '/r5-slow-post') { r5Posts++; await new Promise(r => setTimeout(r, 7000)); return html('<h1>Dashboard</h1><a href="/logout">Sign out</a>', { 'set-cookie': 'session=r5-slow; Path=/' }) }
    if (url.pathname === '/r5-ok' && req.method === 'POST') { r5Posts++; return html('<h1>Dashboard</h1><a href="/logout">Sign out</a>', { 'set-cookie': 'session=r5; Path=/' }) }
    // The password, then a code page: sent by the page itself with fetch on the 6th digit (3 s, Verify disabled meanwhile),
    // or one box per digit with one-time-code on the first only (no button / "Submit" / "Verify").
    if (url.pathname === '/r5-pass' && req.method === 'POST') { res.writeHead(303, { location: `/r5-code?kind=${url.searchParams.get('kind')}` }); return res.end() }
    if (url.pathname === '/r5-pass') return html(`<form method="post" action="/r5-pass?kind=${url.searchParams.get('kind')}"><input type="password" name="pw"><button>Sign in</button></form>`)
    if (url.pathname === '/r5-code' && url.searchParams.get('kind') === 'fetch') return html(`<h1>Two-factor authentication</h1><form method="post" action="/r5-code-post"><input name="code" id="code" autocomplete="one-time-code"><button id="v">Verify</button></form>
      <script>code.addEventListener('input', () => { if (code.value.length !== 6) return; v.disabled = true
        fetch('/r5-code-post?via=fetch', { method: 'POST', body: new URLSearchParams({ code: code.value }) }).then(r => r.text()).then(t => { v.disabled = false; if (t.includes('Dashboard')) setTimeout(() => { location.href = '/r5-home' }, 1500) }) })</script>`)
    if (url.pathname === '/r5-code') {
      const btn = { none: '', submit: '<button>Submit</button>', verify: '<button>Verify</button>' }[url.searchParams.get('kind') || ''] ?? ''
      const boxes = Array.from({ length: 6 }, (_, i) => `<input maxlength="1" inputmode="numeric" name="d${i}"${i === 0 ? ' autocomplete="one-time-code"' : ''}>`).join('')
      return html(`<h1>Two-factor authentication</h1><form method="post" action="/r5-code-post"><input type="hidden" name="code">${boxes}${btn}</form>
        <script>const f = document.forms[0]; const join = () => [...f.querySelectorAll('[maxlength="1"]')].map(b => b.value).join('')
          f.addEventListener('submit', () => { f.code.value = join() })
          f.addEventListener('input', e => { const n = e.target.nextElementSibling; if (n && n.maxLength === 1) n.focus(); if (!f.querySelector('button') && join().length === 6) { f.code.value = join(); f.submit() } })</script>`)
    }
    if (url.pathname === '/r5-code-post') { r5Codes.push(form.get('code') || ''); if (url.searchParams.get('via') === 'fetch') await new Promise(r => setTimeout(r, 3000))
      return (await validCode(form.get('code'))) ? html('<h1>Dashboard</h1><a href="/logout">Sign out</a>', { 'set-cookie': 'session=r5-code; Path=/' }) : html('bad code') }
    if (url.pathname === '/r5-home') return html('<h1>Dashboard</h1><a href="/logout">Sign out</a>', { 'set-cookie': 'session=r5-home; Path=/' })
    if (url.pathname === '/rp-code-typed') { rpCodeTyped++; res.writeHead(204); return res.end() }
    if (url.pathname === '/rp-otp-pass') return html(`<form method="post" action="/rp-otp-pass?to=${url.searchParams.get('to')}"><input type="password" name="pw"><button>Sign in</button></form>`)
    if (url.pathname === '/register/verify') return html('<h1>2-Step Verification</h1><form method="post" action="/rp-otp-post"><input type="tel" name="Pin"><button>Next</button></form>')
    if (url.pathname === '/rp-otp-provider') return html('<h1>Two-factor authentication</h1><form method="post" action="/rp-otp-post"><button name="b" value="g">Continue with Google</button><input name="code" autocomplete="one-time-code"><button name="b" value="v">Verify</button></form>')
    if (url.pathname === '/rp-otp-post') { if (form.get('b') === 'g') { rpProvider++; return html('provider') }
      rpOtpPosts++; return (await validCode(form.get('code') ?? form.get('Pin'))) ? html('<h1>Dashboard</h1>', { 'set-cookie': 'session=rp-otp; Path=/' }) : html('bad code') }
    if (url.pathname === '/rp-upass') rpVia.push(url.searchParams.get('via') || '')
    if (url.pathname === '/rp-upass') return html('<form method="post" action="/rp-ok"><input type="password" name="password"><button>Sign in</button></form>')
    if (url.pathname === '/rp-ok' && req.method === 'POST' && form.get('b') === 'g') { rpProvider++; return html('provider') }
    if (url.pathname === '/rp-ok' && req.method === 'POST' && form.get('b') === 'up') { ghSignupPosts++; return html('thanks') }
    if (url.pathname === '/rp-ok' && req.method === 'POST') return html('<h1>Dashboard</h1><a href="/logout">Sign out</a>', { 'set-cookie': 'session=rp; Path=/' })
    if (url.pathname === '/gh-login' && req.headers.host?.startsWith('localhost')) { farHits++; return html('elsewhere') }
    if (url.pathname === '/gh-typed') { ghTyped++; res.writeHead(204); return res.end() }
    if (['/gh-signup', '/gh-start', '/gh-newsletter', '/gh-step', '/gh-continue'].includes(url.pathname) && req.method === 'POST') { ghSignupPosts++; return html('thanks') }
    // A sign-up page (its address says so) whose only control is a generic "Next".
    if (url.pathname === '/signup/start') return html(`<form method="post" action="/gh-step"><input type="email" name="email" autocomplete="username"><button>Next</button></form>
      <script>document.querySelector('[name=email]').addEventListener('input', () => fetch('/gh-typed'))</script>`)
    // "Continue to subscribe": a control that moves on and subscribes.
    if (url.pathname === '/gh-continue') return html(`<form method="post"><input type="email" name="email"><button>Continue to subscribe</button></form>
      <script>document.querySelector('[name=email]').addEventListener('input', () => fetch('/gh-typed'))</script>`)
    if (url.pathname === '/gh-login' && req.method === 'GET') return html('<form method="post" action="/gh-login"><label for="login_field">Username or email address</label><input name="login" id="login_field" autocomplete="username"><input type="password" name="password"><input type="submit" value="Sign in"></form>')
    if (url.pathname === '/gh-login') return form.get('login') === 'octocat' && form.get('password') === 'hunter2-secret'
      ? html('<h1>Dashboard</h1><a href="/logout">Sign out</a>', { 'set-cookie': 'session=gh; Path=/' })
      : html('<form method="post" action="/gh-login"><input name="login" autocomplete="username"><input type="password" name="password"><p>Incorrect username or password.</p><input type="submit" value="Sign in"></form>')
    // x.com when it limits sign-ins: the username step answers with a notice.
    if (url.pathname === '/limit-user') return html('<form method="post" action="/limit-user"><input name="email" type="email" autocomplete="username"><p>' + (data ? 'We’ve temporarily limited your login. Please try again later.' : '') + '</p><button>Next</button></form>')
    // A rejected password, said on the page.
    if (url.pathname === '/wrong-pass') return html('<form method="post" action="/wrong-pass"><input name="email" type="email" autocomplete="username"><input type="password" name="pw"><p>' + (data ? 'Incorrect password. Try again.' : '') + '</p><button>Sign in</button></form>')
    // x.com refusing a headless browser: an error status, no page.
    if (url.pathname === '/refuse') { res.writeHead(403); return res.end() }
    // Cloudflare's dashboard: a Turnstile check in the form (its response field empty), the submit goes nowhere.
    if (url.pathname === '/turnstile') return html(`<form onsubmit="event.preventDefault()"><input name="email" type="email" autocomplete="username"><input type="password" name="pw">
      <input type="hidden" name="cf_challenge_response" value=""><button>Log in</button></form>`)
    // A sign-in with a wrong password beside a sign-up form whose captcha nobody touched: the sign-in's error counts.
    if (url.pathname === '/captcha-beside-signin') return html(`<form method="post" action="/captcha-beside-signin"><input name="email" type="email" autocomplete="username"><input type="password" name="pw"><p>` + (data ? 'Incorrect password.' : '') + `</p><button>Sign in</button></form>
      <form style="display:none"><input name="new"><textarea name="g-recaptcha-response"></textarea><button>Sign up</button></form>`)
    // x.com: an inert password field (visible, not typeable) before the real one.
    if (url.pathname === '/inert') return html(`<div inert><input type="password" name="password"></div>
      <form method="post" action="/pass"><input name="email" type="email" autocomplete="username"><input type="password" name="pw"><button>Sign in</button></form>`)
    // A sign-in form that comes back as it was after a submit, without saying why (a rejected password).
    if (url.pathname === '/again') return html('<form method="post" action="/again"><input name="email" type="email" autocomplete="username"><input type="password" name="pw"><button>Sign in</button></form>')
    // A bot check that stays (headless never gets through it).
    if (url.pathname === '/bot') return html('<h1>Verify you are human</h1><p>Performing security verification</p>')
    // A bot check that clears by itself after a moment, then the sign-in form.
    if (url.pathname === '/bot-clears') return html(`<h1>Verify you are human</h1><script>setTimeout(() => { document.body.innerHTML =
      '<form method="post" action="/pass"><input name="email" type="email" autocomplete="username"><input type="password" name="pw"><button>Sign in</button></form>' }, 2500)</script>`)
    // The submit turned down (a bot check on the button), then the person gets it through: the 2FA step.
    if (url.pathname === '/turned-down') return html(`<input name="email" type="email" autocomplete="username"><input type="password" name="pw"><p id="err"></p>
      <script>document.querySelector('[name=pw]').addEventListener('keydown', e => { if (e.key !== 'Enter') return
        err.textContent = 'Something went wrong'; setTimeout(() => { location.href = '/pass-ok' }, 23000) })</script>`)
    if (url.pathname === '/pass-ok') return html('<form method="post" action="/otp"><input name="code" autocomplete="one-time-code"><button>Verify</button></form>')
    // A 2FA code in one box per digit, sent on the last one (Enter does nothing).
    if (url.pathname === '/boxes') return html(`<form method="post" action="/otp"><input type="hidden" name="code">
      ${'<input class="d" maxlength="1" inputmode="numeric" autocomplete="one-time-code">'.repeat(6)}</form>
      <script>const d = [...document.querySelectorAll('.d')]; d.forEach((b, i) => {
        b.addEventListener('keydown', e => { if (e.key === 'Enter') e.preventDefault() })
        b.addEventListener('input', () => { if (b.value.length === 1 && d[i + 1]) d[i + 1].focus()
          if (d.every(x => x.value.length === 1)) { document.querySelector('[name=code]').value = d.map(x => x.value).join(''); document.forms[0].submit() } }) })</script>`)
    // Boxes that don't move the focus by themselves, with a button to send.
    if (url.pathname === '/boxes-still') return html(`<form method="post" action="/otp" onsubmit="this.code.value = [...document.querySelectorAll('.d')].map(x => x.value).join('')">
      <input type="hidden" name="code">${'<input class="d" maxlength="1" autocomplete="one-time-code">'.repeat(6)}<button>Verify</button></form>`)
    // The username turned down, then the person gets it through: the password page.
    if (url.pathname === '/user-turned-down') return html(`<input name="email" type="email" autocomplete="username"><p id="err"></p>
      <script>document.querySelector('[name=email]').addEventListener('keydown', e => { if (e.key !== 'Enter') return
        err.textContent = 'Something went wrong'; setTimeout(() => { location.href = '/user-ok' }, 23000) })</script>`)
    if (url.pathname === '/user-ok') return html('<form method="post" action="/pass"><input type="password" name="pw"><button>Sign in</button></form>')
    // The code step answers slowly, and only then sets the session cookie.
    if (url.pathname === '/slow') return html('<form method="post" action="/otp-slow"><input name="code" autocomplete="one-time-code"><button>Verify</button></form>')
    if (url.pathname === '/otp-slow') {
      // Checked before the delay: the 30-second window may turn meanwhile.
      const valid = await validCode(form.get('code'))
      await new Promise(r => setTimeout(r, 2500))
      return valid ? html('<h1>Dashboard</h1>', { 'set-cookie': 'session=slow; Path=/' }) : html('bad code')
    }
    // The code field sends itself on the sixth digit, and the answer takes a while.
    if (url.pathname === '/auto') return html(`<form method="post" action="/otp-auto"><input name="code" maxlength="6" autocomplete="one-time-code"></form>
      <script>document.querySelector('[name=code]').addEventListener('input', e => { if (e.target.value.length === 6) document.forms[0].submit() })</script>`)
    if (url.pathname === '/otp-auto') {
      autoSubmits++
      const valid = await validCode(form.get('code'))
      await new Promise(r => setTimeout(r, 1500))
      return valid ? html('<h1>Dashboard</h1>', { 'set-cookie': 'session=auto; Path=/' }) : html('bad code')
    }
    // GitHub-like: after the password, a passkey prompt first; the authenticator
    // app's code is under "More options" (an SMS option beside it).
    if (url.pathname === '/gh') return html('<form method="post" action="/gh-pass"><input name="login" autocomplete="username"><input type="password" name="pw"><button>Sign in</button></form>')
    if (url.pathname === '/gh-pass') return form.get('pw') === 'hunter2-secret'
      ? html(`<h1>Two-factor authentication</h1><p>Use your passkey</p><button type="button">Use passkey</button>
        <details><summary>More options</summary><ul><li><a href="/sessions/two-factor/sms">Send a code via SMS</a></li>
        <li><a href="/sessions/two-factor/app">Use your authenticator app</a></li></ul></details>`)
      : html('<form method="post" action="/gh-pass"><input type="password" name="pw"></form>')
    const passkeyMenus: Record<string, string> = {
      '/passkey-with-methods': '<a href="/methods">Try another way to sign in</a>',
      '/passkey-without-methods': '',
      '/passkey-without-app': '<a href="/other-sign-in">Try another way to sign in</a>',
      '/passkey-verification-code': '<a href="/sessions/two-factor/app">Use a verification code</a>',
      '/passkey-having-trouble': '<a href="/methods">Having trouble?</a>',
      '/passkey-cannot-use': `<a href="/methods">Can't use your passkey?</a>`,
      '/passkey-different-method': '<a href="/sessions/two-factor/sms">More options: SMS</a><a href="/methods">To continue, try a different method.</a>',
      // ALTA 1: prohibited-factor labels that look like navigation menus
      '/passkey-sms-way': '<a href="/sessions/two-factor/sms">Try another way with SMS</a>',
      '/passkey-another-passkey': '<a href="/sessions/two-factor/alternate">Try another passkey</a>',
      '/passkey-email-options': '<a href="/sessions/two-factor/sms">More options - Email</a>',
      '/passkey-recovery-method': '<a href="/sessions/two-factor/sms">Use a different method: a recovery code</a>',
      '/passkey-push-way': '<a href="/sessions/two-factor/sms">Try another way \u00b7 Send push notification</a>',
      // ALTA 1 aria-label: visible text is generic navigation, aria-label names the prohibited factor
      '/passkey-aria-sms': '<a href="/sessions/two-factor/sms" aria-label="Send a code via SMS">Try another way</a>',
    }
    if (Object.hasOwn(passkeyMenus, url.pathname)) {
      return html(`<h1>Use your passkey</h1><a href="/sessions/two-factor/alternate">Use passkey</a>${passkeyMenus[url.pathname]}`)
    }
    if (url.pathname === '/methods' || url.pathname === '/other-sign-in') {
      const app = url.pathname === '/methods' ? '<a href="/sessions/two-factor/app">Authenticator app</a>' : ''
      return html(`<h1>Choose an option</h1><a href="/sessions/two-factor/sms">Text me a code</a>${app}`)
    }
    // ALTA 1 / ALTA 2 fixtures: pages with prohibited-method controls only.
    // After the password, a 2FA page whose only options name forbidden factors.
    if (url.pathname === '/2fa-pass') return form.get('pw') === 'hunter2-secret'
      ? html('<h1>Two-factor authentication</h1>' +
          '<a href="/sessions/two-factor/sms">Try another way with SMS</a>' +
          '<a href="/sessions/two-factor/sms">Try another passkey</a>' +
          '<a href="/sessions/two-factor/sms">More options - Email</a>' +
          '<a href="/sessions/two-factor/sms">Use a different method: a recovery code</a>' +
          '<a href="/sessions/two-factor/sms">Try another way \u00b7 Send push notification</a>')
      : html('<form method="post" action="/2fa-pass"><input type="password" name="pw"></form>')
    // ALTA 2: after the password, 'More options' leads to a methods page with no authenticator.
    if (url.pathname === '/2fa-menu-no-app') return form.get('pw') === 'hunter2-secret'
      ? html('<h1>Two-factor authentication</h1><a href="/methods-no-app">More options</a>')
      : html('<form method="post" action="/2fa-menu-no-app"><input type="password" name="pw"></form>')
    if (url.pathname === '/methods-no-app') return html('<h1>Choose an option</h1><a href="/sessions/two-factor/sms">Text me a code</a>')
    // Vercel-like: 2FA page with a generic TOTP field and a 'Use passkey' button.
    // The passkey is an alternative; the TOTP must be filled without intervention.
    if (url.pathname === '/2fa-code-and-passkey') return form.get('pw') === 'hunter2-secret'
      ? (challengeDelivered++, html('<h1>Two-factor authentication</h1>' +
          '<form method="post" action="/otp"><input name="code" autocomplete="one-time-code"><button>Verify</button></form>' +
          '<button type="button">Use passkey</button>'))
      : html('<form method="post" action="/2fa-code-and-passkey"><input type="password" name="pw"></form>')
    // 2FA page with only a passkey prompt, no code field and no app option.
    if (url.pathname === '/2fa-passkey-only') return form.get('pw') === 'hunter2-secret'
      ? html('<h1>Use your passkey</h1><button type="button">Use passkey</button>')
      : html('<form method="post" action="/2fa-passkey-only"><input type="password" name="pw"></form>')
    // Delivery/recovery fields with isolated signals — each path uses one signal only.
    // With passkey (passkeyWithCode path) and without passkey (plain otp path).
    // Signal: name=sms_code (underscore separator → 'sms code' after norm)
    if (url.pathname === '/2fa-name-sms_code' || url.pathname === '/2fa-name-sms_code-pk') return form.get('pw') === 'hunter2-secret'
      ? (challengeDelivered++, html('<h1>Two-factor authentication</h1>' +
          '<form method="post" action="/otp"><input name="sms_code" autocomplete="one-time-code"><button>Verify</button></form>' +
          (url.pathname.endsWith('-pk') ? '<button type="button">Use passkey</button>' : '')))
      : html(`<form method="post" action="${url.pathname}"><input type="password" name="pw"></form>`)
    // Signal: name=smsOtp (camelCase → 'sms otp' after norm)
    if (url.pathname === '/2fa-name-smsOtp' || url.pathname === '/2fa-name-smsOtp-pk') return form.get('pw') === 'hunter2-secret'
      ? (challengeDelivered++, html('<h1>Two-factor authentication</h1>' +
          '<form method="post" action="/otp"><input name="smsOtp" autocomplete="one-time-code"><button>Verify</button></form>' +
          (url.pathname.endsWith('-pk') ? '<button type="button">Use passkey</button>' : '')))
      : html(`<form method="post" action="${url.pathname}"><input type="password" name="pw"></form>`)
    // Signal: name=emailCode (camelCase → 'email code' after norm)
    if (url.pathname === '/2fa-name-emailCode' || url.pathname === '/2fa-name-emailCode-pk') return form.get('pw') === 'hunter2-secret'
      ? (challengeDelivered++, html('<h1>Two-factor authentication</h1>' +
          '<form method="post" action="/otp"><input name="emailCode" autocomplete="one-time-code"><button>Verify</button></form>' +
          (url.pathname.endsWith('-pk') ? '<button type="button">Use passkey</button>' : '')))
      : html(`<form method="post" action="${url.pathname}"><input type="password" name="pw"></form>`)
    // Signal: name=backupCode (camelCase → 'backup code' → recovery)
    if (url.pathname === '/2fa-name-backupCode' || url.pathname === '/2fa-name-backupCode-pk') return form.get('pw') === 'hunter2-secret'
      ? (challengeDelivered++, html('<h1>Two-factor authentication</h1>' +
          '<form method="post" action="/otp"><input name="backupCode" autocomplete="one-time-code"><button>Verify</button></form>' +
          (url.pathname.endsWith('-pk') ? '<button type="button">Use passkey</button>' : '')))
      : html(`<form method="post" action="${url.pathname}"><input type="password" name="pw"></form>`)
    // Signal: aria-describedby paragraph 'Enter your recovery code' (no ARIA on name alone)
    if (url.pathname === '/2fa-aria-recovery' || url.pathname === '/2fa-aria-recovery-pk') return form.get('pw') === 'hunter2-secret'
      ? (challengeDelivered++, html('<h1>Two-factor authentication</h1>' +
          '<p id="rdesc">Enter your recovery code</p>' +
          '<form method="post" action="/otp"><input name="code" autocomplete="one-time-code" aria-describedby="rdesc"><button>Verify</button></form>' +
          (url.pathname.endsWith('-pk') ? '<button type="button">Use passkey</button>' : '')))
      : html(`<form method="post" action="${url.pathname}"><input type="password" name="pw"></form>`)
    // Signal: nearby paragraph 'Enter the code from the SMS' without ARIA reference
    if (url.pathname === '/2fa-nearby-sms' || url.pathname === '/2fa-nearby-sms-pk') return form.get('pw') === 'hunter2-secret'
      ? (challengeDelivered++, html('<h1>Two-factor authentication</h1>' +
          '<form method="post" action="/otp"><p>Enter the code from the SMS</p><input name="code" autocomplete="one-time-code"><button>Verify</button></form>' +
          (url.pathname.endsWith('-pk') ? '<button type="button">Use passkey</button>' : '')))
      : html(`<form method="post" action="${url.pathname}"><input type="password" name="pw"></form>`)
    // GitHub-like: authenticator code field beside an alternative link/button.
    // The alternative text is not a description of the field — must NOT veto.
    if (url.pathname === '/2fa-alt-link' || url.pathname === '/2fa-alt-btn' || url.pathname === '/2fa-alt-passkey') return form.get('pw') === 'hunter2-secret'
      ? (challengeDelivered++, html('<h1>Two-factor authentication</h1>' +
          '<form method="post" action="/otp"><input name="code" autocomplete="one-time-code"><button>Verify</button></form>' +
          (url.pathname === '/2fa-alt-link' ? '<p><a href="/recovery">Use a recovery code instead</a></p>' : '') +
          (url.pathname === '/2fa-alt-btn' ? '<p><button type="button">Text me a code</button></p>' : '') +
          (url.pathname === '/2fa-alt-passkey' ? '<p><a href="/passkey">Use your passkey</a></p>' : '')))
      : html(`<form method="post" action="${url.pathname}"><input type="password" name="pw"></form>`)
    // NEGATIVE: long "Use …" instruction that starts with "Use" but is not an alt phrase.
    // Contrast: same TOTP field, two siblings — one instruction ("Use the recovery code
    // you saved when you set up 2FA") and one alt ("Use a recovery code instead").
    // /2fa-alt-long-use-neg: only the long instruction → must veto.
    // /2fa-alt-long-use-pos: only the short alt phrase → must fill.
    if (url.pathname === '/2fa-alt-long-use-neg' || url.pathname === '/2fa-alt-long-use-pos') return form.get('pw') === 'hunter2-secret'
      ? (challengeDelivered++, html('<h1>Two-factor authentication</h1>' +
          '<form method="post" action="/otp"><input name="code" autocomplete="one-time-code"><button>Verify</button></form>' +
          (url.pathname === '/2fa-alt-long-use-neg'
            ? '<p><a href="/recovery">Use the recovery code you saved when you set up 2FA</a></p>'
            : '<p><a href="/recovery">Use a recovery code instead</a></p>')))
      : html(`<form method="post" action="${url.pathname}"><input type="password" name="pw"></form>`)
    // NEGATIVE: button aria-pressed="true" "Use your backup code" — active/selected control
    // identifies the current method, never an alternative. Must veto.
    // POSITIVE (contrast): same field, plain link "Use a recovery code instead" — reuses
    // /2fa-alt-long-use-pos which already serves that fixture.
    if (url.pathname === '/2fa-active-backup') return form.get('pw') === 'hunter2-secret'
      ? (challengeDelivered++, html('<h1>Two-factor authentication</h1>' +
          '<form method="post" action="/otp"><input name="code" autocomplete="one-time-code"><button>Verify</button></form>' +
          '<p><button type="button" aria-pressed="true">Use your backup code</button></p>'))
      : html('<form method="post" action="/2fa-active-backup"><input type="password" name="pw"></form>')
    // NEGATIVE: short "Use a recovery code you saved" — matches <=7 words but does NOT
    // end with "instead", so ALT_PHRASES anchor fails and text is kept → veto.
    if (url.pathname === '/2fa-short-recovery-no-instead') return form.get('pw') === 'hunter2-secret'
      ? (challengeDelivered++, html('<h1>Two-factor authentication</h1>' +
          '<form method="post" action="/otp"><input name="code" autocomplete="one-time-code"><button>Verify</button></form>' +
          '<p><a href="/recovery">Use a recovery code you saved</a></p>'))
      : html('<form method="post" action="/2fa-short-recovery-no-instead"><input type="password" name="pw"></form>')
    // name="sms" + autocomplete="one-time-code": delivery channel in identifier — must veto.
    if (url.pathname === '/2fa-name-sms') return form.get('pw') === 'hunter2-secret'
      ? (challengeDelivered++, html('<h1>Two-factor authentication</h1>' +
          '<form method="post" action="/otp"><input name="sms" autocomplete="one-time-code"><button>Verify</button></form>'))
      : html('<form method="post" action="/2fa-name-sms"><input type="password" name="pw"></form>')
    // nearby paragraph "Enter your recovery code" (static text, no ARIA): must still veto.
    if (url.pathname === '/2fa-nearby-recovery') return form.get('pw') === 'hunter2-secret'
      ? (challengeDelivered++, html('<h1>Two-factor authentication</h1>' +
          '<form method="post" action="/otp"><p>Enter your recovery code</p><input name="code" autocomplete="one-time-code"><button>Verify</button></form>'))
      : html('<form method="post" action="/2fa-nearby-recovery"><input type="password" name="pw"></form>')
    // NEGATIVE: link inside instruction text — "Enter your <a>recovery code</a>".
    // Static text ("Enter your") is present around the link → include everything → veto.
    if (url.pathname === '/2fa-inline-link-recovery') return form.get('pw') === 'hunter2-secret'
      ? (challengeDelivered++, html('<h1>Two-factor authentication</h1>' +
          '<form method="post" action="/otp"><p>Enter your <a href="/help">recovery code</a></p><input name="code" autocomplete="one-time-code"><button>Verify</button></form>'))
      : html('<form method="post" action="/2fa-inline-link-recovery"><input type="password" name="pw"></form>')
    // NEGATIVE: button whose text IS the full instruction ("Enter your recovery code").
    // No static text nodes outside the button → isStandaloneAlt=false (long? no; instruction verb? yes) → include → veto.
    if (url.pathname === '/2fa-btn-instruction') return form.get('pw') === 'hunter2-secret'
      ? (challengeDelivered++, html('<h1>Two-factor authentication</h1>' +
          '<form method="post" action="/otp"><p><button type="button">Enter your recovery code</button></p><input name="code" autocomplete="one-time-code"><button>Verify</button></form>'))
      : html('<form method="post" action="/2fa-btn-instruction"><input type="password" name="pw"></form>')
    // NEGATIVE: button/link with phrasing not matching ALT_ACTION — "Please provide your recovery code".
    // The control's text does not match the alt-action regex → fail closed → include → veto.
    if (url.pathname === '/2fa-btn-please-provide') return form.get('pw') === 'hunter2-secret'
      ? (challengeDelivered++, html('<h1>Two-factor authentication</h1>' +
          '<form method="post" action="/otp"><p><button type="button">Please provide your recovery code</button></p><input name="code" autocomplete="one-time-code"><button>Verify</button></form>'))
      : html('<form method="post" action="/2fa-btn-please-provide"><input type="password" name="pw"></form>')
    // POSITIVE (innerText vs textContent): sibling has a hidden "Enter your recovery code"
    // instruction (display:none). innerText skips hidden text → not read → no veto.
    // textContent would include it → would veto → test distinguishes the two.
    if (url.pathname === '/2fa-hidden-recovery-instr') return form.get('pw') === 'hunter2-secret'
      ? (challengeDelivered++, html('<h1>Two-factor authentication</h1>' +
          '<form method="post" action="/otp"><p style="display:none">Enter your recovery code</p><input name="code" autocomplete="one-time-code"><button>Verify</button></form>'))
      : html('<form method="post" action="/2fa-hidden-recovery-instr"><input type="password" name="pw"></form>')
    // NEGATIVE (innerText vs textContent): visible "recovery" and "code" in adjacent blocks.
    // Both innerText and textContent see the text, but the test proves innerText reads it
    // (not some other path like aria-describedby).
    if (url.pathname === '/2fa-visible-recovery-blocks') return form.get('pw') === 'hunter2-secret'
      ? (challengeDelivered++, html('<h1>Two-factor authentication</h1>' +
          '<form method="post" action="/otp"><div><p>Recovery</p><p>code required</p></div><input name="code" autocomplete="one-time-code"><button>Verify</button></form>'))
      : html('<form method="post" action="/2fa-visible-recovery-blocks"><input type="password" name="pw"></form>')
    // POSITIVE: alternative link that is hidden (display:none) — invisible in innerText → not read → no veto.
    if (url.pathname === '/2fa-alt-hidden') return form.get('pw') === 'hunter2-secret'
      ? (challengeDelivered++, html('<h1>Two-factor authentication</h1>' +
          '<form method="post" action="/otp"><input name="code" autocomplete="one-time-code"><button>Verify</button></form>' +
          '<p><a href="/recovery" style="display:none">Use a recovery code instead</a></p>'))
      : html('<form method="post" action="/2fa-alt-hidden"><input type="password" name="pw"></form>')
    // POSITIVE: instruction in multiple lines (innerText preserves newlines as spaces).
    if (url.pathname === '/2fa-multiline-instruction') return form.get('pw') === 'hunter2-secret'
      ? (challengeDelivered++, html('<h1>Two-factor authentication</h1>' +
          '<form method="post" action="/otp"><div><p>Enter the code</p><p>from your authenticator app.</p></div><input name="code" autocomplete="one-time-code"><button>Verify</button></form>'))
      : html('<form method="post" action="/2fa-multiline-instruction"><input type="password" name="pw"></form>')
    // NEGATIVE: aria-describedby pointing to a paragraph deep enough that nearby cannot reach it
    // (the reference element is outside the form, 5 levels up from the input, beyond depth > 3).
    // The aria-describedby path (descText) must still veto even when nearby doesn't find it.
    if (url.pathname === '/2fa-aria-recovery-deep') return form.get('pw') === 'hunter2-secret'
      ? (challengeDelivered++, html('<h1>Two-factor authentication</h1>' +
          '<p id="rdesc-deep">Enter your recovery code</p>' +
          '<section><div><div><div><div>' +
          '<form method="post" action="/otp"><input name="code" autocomplete="one-time-code" aria-describedby="rdesc-deep"><button>Verify</button></form>' +
          '</div></div></div></div></section>'))
      : html('<form method="post" action="/2fa-aria-recovery-deep"><input type="password" name="pw"></form>')
    if (url.pathname === '/visible-app' || url.pathname === '/app-option-loop') return html(req.method === 'POST'
      ? `<h1>Two-factor authentication</h1><p>Use your passkey</p>
        <a href="/sessions/two-factor/sms">SMS or authenticator app</a>
        <a href="/sessions/two-factor/sms" aria-label="Send an SMS">Authenticator</a>
        <a href="/sessions/two-factor/${url.pathname === '/app-option-loop' ? 'repeat-app' : 'app'}">Use your authenticator app</a>`
      : '<form method="post"><input name="pw" type="password"><button>Sign in</button></form>')
    if (url.pathname === '/sessions/two-factor/app') {
      appOptionVisits++
      return html('<form method="post" action="/otp"><input id="app_totp" name="code" autocomplete="one-time-code"><button>Verify</button></form>')
    }
    if (url.pathname === '/sessions/two-factor/repeat-app') {
      appOptionLoopVisits++
      return html('<h1>Two-factor authentication</h1><a href="/sessions/two-factor/repeat-app">Use your authenticator app</a>')
    }
    if (url.pathname === '/sessions/two-factor/sms' || url.pathname === '/sessions/two-factor/alternate') { otherFactorVisits++; return html('unexpected factor') }
    if (url.pathname === '/spa-login') { spaLogins++; res.writeHead(204); return res.end() }
    // A single-page app whose sign-in API is waking up: it answers after
    // longer than a submit's usual wait, then the app shows the dashboard.
    if (url.pathname === '/cold') return html(`<input name="email" type="email" autocomplete="username"><input type="password" name="pw">
      <script>document.querySelector('[name=pw]').addEventListener('keydown', e => { if (e.key !== 'Enter') return
        fetch('/cold-login', { method: 'POST' }).then(r => { if (r.ok) { history.pushState({}, '', '/home'); document.body.innerHTML = '<h1>Dashboard</h1>' } }) })</script>`)
    if (url.pathname === '/cold-login') {
      coldLogins++
      await new Promise(r => setTimeout(r, 3500))
      res.writeHead(200, { 'set-cookie': 'session=cold; Path=/' }); return res.end()
    }
    // The same, never answering.
    if (url.pathname === '/hung') return html(`<input name="email" type="email" autocomplete="username"><input type="password" name="pw">
      <script>document.querySelector('[name=pw]').addEventListener('keydown', e => { if (e.key === 'Enter') fetch('/hung-login', { method: 'POST' }) })</script>`)
    if (url.pathname === '/hung-login') { hungLogins++; return } // never answered
    // The form stays on screen, held (disabled) while the site works on it, and never answers: ?check adds an
    // invisible captcha outside the form, its response empty.
    if (url.pathname === '/held') return html(`<form onsubmit="return false"><input name="email" type="email" autocomplete="username"><input type="password" name="pw" autocomplete="current-password"><button type="button">Sign in</button></form>
      ${url.searchParams.has('check') ? '<textarea name="h-captcha-response" style="display:none"></textarea>' : ''}
      <script>document.querySelector('button').addEventListener('click', () => { document.cookie = 'visitor=1'; for (const e of document.querySelectorAll('form *')) e.disabled = true
        ${url.searchParams.has('moves') ? "history.replaceState({}, '', '/held-working')" : ''}${url.searchParams.has('reload') ? "location.href = '/held-page'" : ''}
        if (!${url.searchParams.has('quiet')}) fetch('/hung-login', { method: 'POST' }) })</script>`)
    if (url.pathname === '/held-page') return html('<form><input name="email" value="x" disabled><input type="password" name="pw" disabled></form>')
    // A page app signing in the session it already had: same address, same cookie, only the server knows (its answer says so).
    if (url.pathname === '/samesession') return html(`<form onsubmit="return false"><input name="email" type="email" autocomplete="username"><input type="password" name="pw"><button type="button">Sign in</button></form>
      <script>document.querySelector('button').addEventListener('click', () => fetch('/samesession-login', { method: 'POST' }).then(r => { if (r.ok) document.body.innerHTML = '<h1>Inbox</h1>' }))</script>`, { 'set-cookie': 'sid=kept; Path=/' })
    if (url.pathname === '/samesession-login') { res.writeHead(200); return res.end('{}') }
    // Sends itself on the last key of the password, and keeps the form on screen while it waits.
    if (url.pathname === '/lastkey') return html(`<form onsubmit="event.preventDefault(); go()"><input name="email" type="email" autocomplete="username"><input type="password" name="pw"><button>Sign in</button></form>
      <script>const go = () => fetch('/lastkey-login', { method: 'POST', body: JSON.stringify({ pw: document.forms[0].pw.value }) }).then(() => { location.href = '/puzzle-home' })
        document.forms[0].pw.addEventListener('keyup', e => { if (e.target.value === 'hunter2-secret') go() })</script>`)
    if (url.pathname === '/lastkey-login') { lastKeyPosts++; await new Promise(r => setTimeout(r, 1200)); res.writeHead(200, { 'set-cookie': 'session=lastkey; Path=/' }); return res.end() }
    // Checks the username with the server while it's typed (its whole value in a POST), and still needs Next.
    if (url.pathname === '/checks-user') return html(`<form method="post" action="/user"><input name="email" type="email" autocomplete="username"><button>Next</button></form>
      <script>document.forms[0].email.addEventListener('input', e => fetch('/check-user', { method: 'POST', body: JSON.stringify({ email: e.target.value }) }))</script>`)
    if (url.pathname === '/check-user') { res.writeHead(200); return res.end('{}') }
    // The form goes away without signing in, while a request from before the submit is answered after it.
    if (url.pathname === '/background') return html(`<form onsubmit="return false"><input name="email" type="email" autocomplete="username"><input type="password" name="pw"><button type="button">Sign in</button></form>
      <script>document.forms[0].pw.addEventListener('input', e => { if (e.target.value.length === 3) fetch('/late-ok${url.searchParams.has('early') ? '?early' : ''}', { method: 'POST' }) })
        document.querySelector('button').addEventListener('click', () => { document.body.innerHTML = '<p>One moment</p>' })</script>`)
    if (url.pathname === '/late-ok') { if (!url.searchParams.has('early')) await new Promise(r => setTimeout(r, 900)); res.writeHead(200); return res.end('{}') }
    // Moves the focus to another field while the password is typed.
    if (url.pathname === '/thief') return html(`<form method="post" action="/thief-login"><input name="email" type="email" autocomplete="username"><input type="password" name="pw"><button>Sign in</button><input name="search"></form>
      <script>document.forms[0].pw.addEventListener('keydown', () => { if (document.forms[0].pw.value.length === 3) document.forms[0].search.focus() })</script>`)
    if (url.pathname === '/thief-login') return html('<h1>Home</h1>', { 'set-cookie': `thief=${encodeURIComponent(form.get('pw') + '|' + form.get('search'))}; Path=/` })
    // Stripe: a submit holds the form, the "invisible" check shows its puzzle, the person clears it (after 3 s here), then the
    // 2FA code (or, with ?refused, a page saying no, with a new cookie). ?never: nobody clears it.
    if (url.pathname === '/puzzle') return html(`<form onsubmit="return false"><input name="email" type="email" autocomplete="username"><input type="password" name="pw" autocomplete="current-password"><button type="button">Sign in</button></form>
      <iframe src="/puzzle-frame?provider=hcaptcha&size=invisible" style="visibility:hidden;position:fixed;top:0;left:0;width:300px;height:400px"></iframe>
      <script>document.querySelector('button').addEventListener('click', () => { for (const e of document.querySelectorAll('form *')) e.disabled = true
        const f = document.querySelector('iframe'); f.style.visibility = 'visible'
        if (!${url.searchParams.has('never')}) setTimeout(() => { f.remove(); ${url.searchParams.has('refused') ? "document.cookie = 'csrf=renewed; path=/'; location.href = '/puzzle-refused'" : "location.href = '/pass-ok'"} }, 3000) })</script>`)
    if (url.pathname === '/puzzle-frame') return html('pick the buses')
    if (url.pathname === '/puzzle-home') return html('<h1>Balance</h1>')
    if (url.pathname === '/puzzle-refused') return html('<h1>Unable to sign in</h1>')
    // The form goes away on a submit, but nothing signs in: same page, no session (?signed: it does sign in, on the same address).
    if (url.pathname === '/vanish') return html(`<form onsubmit="return false"><input name="email" type="email" autocomplete="username"><input type="password" name="pw"><button type="button">Sign in</button></form>
      <script>document.querySelector('button').addEventListener('click', () => { ${url.searchParams.has('signed') ? "document.cookie = 'session=same';" : ''} document.body.innerHTML = '<p>One moment</p>' })</script>`)
    // Signs in only what was typed key by key, with real keys.
    if (url.pathname === '/keys' && req.method === 'POST') return html('<h1>Dashboard</h1>', { 'set-cookie': `typed=${encodeURIComponent([form.get('keys'), form.get('email'), form.get('pw')].join('|'))}; Path=/` })
    if (url.pathname === '/keys') return html(`<form method="post" action="/keys"><input name="email" type="email" autocomplete="username"><input type="password" name="pw"><input type="hidden" name="keys"><button>Sign in</button></form>
      <script>const n = {}; addEventListener('keydown', e => { if (e.isTrusted && e.key.length === 1) n[e.target.name] = (n[e.target.name] || 0) + 1 }, true)
        document.forms[0].addEventListener('submit', () => { document.forms[0].keys.value = n.email + ',' + n.pw })</script>`)
    if (url.pathname === '/nothing') return html('<h1>Welcome</h1><p>No form here.</p>')
    // Slow to answer, then rejects: the form stays filled, with an error.
    if (url.pathname === '/cold-reject') return html(`<input name="email" type="email" autocomplete="username"><input type="password" name="pw"><p id="err"></p>
      <script>document.querySelector('[name=pw]').addEventListener('keydown', e => { if (e.key !== 'Enter') return
        fetch('/cold-reject-login', { method: 'POST' }).then(() => { err.textContent = 'Wrong password' }) })</script>`)
    if (url.pathname === '/cold-reject-login') { await new Promise(r => setTimeout(r, 3500)); res.writeHead(401); return res.end() }
    // A bot check that shows once the password is sent.
    if (url.pathname === '/bot-after') return html(`<input name="email" type="email" autocomplete="username"><input type="password" name="pw">
      <script>document.querySelector('[name=pw]').addEventListener('keydown', e => { if (e.key === 'Enter') document.body.innerHTML = '<h1>Verify you are human</h1>' })</script>`)
    // The 2FA code's page also holds a hidden sign-up form with its submit disabled.
    if (url.pathname === '/code-hidden-signup') return html(`<form method="post" action="/otp"><input name="code" autocomplete="one-time-code"></form>
      <form style="display:none"><input name="new"><button type="submit" disabled>Create account</button></form>`)
    if (url.pathname === '/otp-pin') return (await validCode(form.get('Pin')))
      ? html('<h1>Dashboard</h1>', { 'set-cookie': 'session=pin-ok; Path=/' })
      : html('bad code')
    if (url.pathname === '/otp') { otpPosts++; return (await validCode(form.get('code')))
      ? html('<h1>Dashboard</h1>', { 'set-cookie': 'session=signed-in; Path=/' })
      : html('bad code') }
    res.writeHead(404); res.end()
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/`
  try {
    const { chromium } = await import('playwright-core')
    const b = await chromium.launch({ channel: 'chrome', timeout: 30_000 }).catch(() => chromium.launch({ timeout: 30_000 }))
    await b.close()
  } catch (e) {
    if (process.env.REQUIRE_BROWSER || process.env.OTPILOT_REQUIRE_TEST_BROWSER) throw e
    browserOk = false
  }
}, 90_000) // a cold browser start on a CI runner can take a while
afterAll(async () => {
  try { if (server) await new Promise<void>(r => server.close(() => r())) }
  finally { if (fixtureHome) rmSync(fixtureHome, { recursive: true, force: true }) }
})

describe('browser_login', () => {
  it('signs in through username, password and 2FA, and saves the session', async ctx => {
    if (!browserOk) ctx.skip()
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: base })
    expect(r.status).toBe('signed_in')
    expect(r.title).toBe('Acme')
    // browser_login's handler saves it in the agent's private folder.
    const file = writeSessionAtomic(outDir, r.session)
    expect(dirname(file)).toBe(outDir)
    const state = JSON.parse(readFileSync(file, 'utf8'))
    expect(state.cookies.map((c: { name: string; value: string }) => `${c.name}=${c.value}`)).toContain('session=signed-in')
  })

  it('never sends a password over plain HTTP to a public site', async () => {
    await expect(browserLogin(loginItem({ urls: ['acme.example'] }), { url: 'http://acme.example/login' })).rejects.toThrow(/over HTTPS/)
  })

  it('a username the site doesn\'t take is not a sign-in', async ctx => {
    if (!browserOk) ctx.skip()
    const item = loginItem({ urls: ['127.0.0.1'] })
    item.fields[0].value = 'nobody@acme.io'
    const r = await browserLogin(item, { url: base })
    expect(r.status).toBe('needs_user')
  })

  it('never starts on a site the account doesn\'t cover', async () => {
    await expect(browserLogin(loginItem({ urls: ['acme.example'] }), { url: base })).rejects.toThrow(/only signs in there/)
  })

  it('submits a password once, even when the site is slow to answer', async ctx => {
    if (!browserOk) ctx.skip()
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'] }), { url: `${base}spa` })
    expect(r.status).toBe('needs_user')
    expect(spaLogins).toBe(1)
  }, 60_000)

  it('goes on when the password field shows under the username on the same page', async ctx => {
    if (!browserOk) ctx.skip()
    const started = Date.now()
    passWithoutPassword = 0
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}reveal` })
    expect(r.status).toBe('signed_in')
    // The password showed on the same page: the form was never sent without it.
    expect(passWithoutPassword).toBe(0)
    expect(Date.now() - started).toBeLessThan(15_000) // not after the 20 s wait
  }, 40_000)

  it('opens the password form hidden behind "Continue with email", never another provider', async ctx => {
    if (!browserOk) ctx.skip()
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}choice` })
    expect(r.status).toBe('signed_in')
    expect(googleClicks).toBe(0)
  }, 40_000)

  it.each([null, { secret: SECRET }])('recognizes an emailed code even when no authenticator secret is granted (%j)', async (totp, ctx) => {
    if (!browserOk) ctx.skip()
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp }), { url: `${base}email-first` })
    expect(r).toMatchObject({ status: 'needs_user', why: 'code_sent', intervention: 'email' })
    expect(r.note).toMatch(/do not save it in the vault/)
    expect(r.sent).toEqual([])
    expect(emailedCodePosts).toBe(0)
  }, 40_000)

  it('a recovery field explained by a lost authenticator never gets the TOTP', async ctx => {
    if (!browserOk) ctx.skip()
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}recovery-help`, show: false })
    expect(r).toMatchObject({ status: 'needs_user', why: 'recovery_code_required', sent: [] })
  }, 40_000)

  it('continues to the password and TOTP after the person enters an emailed code', async ctx => {
    if (!browserOk) ctx.skip()
    const launch = chromium.launch.bind(chromium)
    const stub = vi.spyOn(chromium, 'launch').mockImplementation(opts => launch({ ...opts, headless: true }))
    // Run the visible-mode state machine even on CI; the stub always launches headless.
    vi.stubEnv('DISPLAY', ':fixture')
    try {
      const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}email-then-pass`, show: true })
      expect(r.status).toBe('signed_in')
    } finally { stub.mockRestore(); vi.unstubAllEnvs() }
  }, 60_000)

  it('never puts a TOTP into a recovery-code prompt', async ctx => {
    if (!browserOk) ctx.skip()
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}recovery` })
    expect(r).toMatchObject({ status: 'needs_user', why: 'recovery_code_required', sent: [] })
    expect(emailedCodePosts).toBe(0)
  }, 40_000)

  it('classifies a masked one-time recovery field without filling, submitting or requesting a code', async ctx => {
    if (!browserOk) ctx.skip()
    const writesBefore = maskedDeliveryWrites
    const npmRecovery = vi.fn(async () => undefined)
    for (const totp of [{ secret: SECRET }, null]) {
      const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp }), {
        url: `${base}masked-recovery`, npmRecovery,
      })
      expect(r).toMatchObject({ status: 'needs_user', why: 'recovery_code_required', sent: [] })
      expect(r.intervention).toBeUndefined()
      expect(r.needs).toBeUndefined()
      expect(r.session).toBeUndefined()
    }
    expect(npmRecovery).not.toHaveBeenCalled()
    expect(maskedDeliveryWrites).toBe(writesBefore)
  }, 20_000)

  it.each(['success', 'unconfirmed', 'wrong origin', 'manual', 'manual rejected', 'npm no opt-in', 'masked npm no opt-in'] as const)('handles a recovery prompt: %s', async (outcome, ctx) => {
    if (!browserOk) ctx.skip()
    const code = 'synthetic-recovery-value'
    const manual = outcome === 'manual' || outcome === 'manual rejected'
    const masked = outcome === 'masked npm no opt-in'
    const noOptIn = masked || outcome === 'npm no opt-in'
    const host = manual || outcome === 'wrong origin' ? 'https://accounts.example' : NPM_RECOVERY_ORIGIN
    const getCode = vi.fn(async () => code)
    const posted: (string | null)[] = []
    const launch = chromium.launch.bind(chromium)
    const stub = vi.spyOn(chromium, 'launch').mockImplementation(async opts => {
      // Exercise browser_login's visible-mode logic without requiring a display.
      const browser = await launch({ ...opts, headless: true })
      const newContext = browser.newContext.bind(browser)
      vi.spyOn(browser, 'newContext').mockImplementation(async opts => {
        const ctx = await newContext(opts)
        await ctx.route('**/*', async route => {
          const req = route.request()
          const url = new URL(req.url())
          if (url.origin !== host) return route.abort()
          const send = (body: string) => route.fulfill({ contentType: 'text/html', body: page(body) })
          if (url.pathname === '/login') return send('<form method="post" action="/login/otp"><input name="password" type="password"><button>Sign in</button></form>')
          if (url.pathname === '/login/otp') return send(`<h1>Two-Factor Authentication</h1><form method="post" action="${manual ? '/account' : '/verify'}"><label>Recovery code <input ${masked ? 'type="password"' : ''} name="code" autocomplete="one-time-code"></label><button>Verify</button></form>${manual ? `<script>setTimeout(() => { document.querySelector('input').value = ${JSON.stringify(code)}; document.querySelector('form').requestSubmit() }, 1500)</script>` : ''}`)
          if (url.pathname === '/verify' || url.pathname === '/account') {
            posted.push(new URLSearchParams(req.postData() || '').get('code'))
            return send(outcome === 'success' || outcome === 'manual' ? '<a href="/logout">Sign out</a>' : '<h1>Try again later</h1>')
          }
          return route.abort()
        })
        return ctx
      })
      return browser
    })
    if (manual) vi.stubEnv('DISPLAY', ':fixture')
    try {
      const r = await browserLogin(loginItem({ urls: [new URL(host).hostname], totp: { secret: SECRET } }), {
        url: `${host}/login`, show: manual, npmRecovery: manual || noOptIn ? undefined : getCode,
      })
      if (outcome === 'wrong origin' || noOptIn) {
        expect(getCode).not.toHaveBeenCalled()
        expect(posted).toEqual([])
      } else {
        expect(getCode).toHaveBeenCalledTimes(manual ? 0 : 1)
        expect(posted).toEqual([code])
      }
      if (noOptIn) expect(r.note).toMatch(/Custom fields → \+ Recovery code.*Allow once/)
      if (outcome === 'success' || outcome === 'manual') expect(r.status).toBe('signed_in')
      else expect(r).toMatchObject({ status: 'needs_user', why: 'recovery_code_required' })
    } finally { stub.mockRestore(); if (manual) vi.unstubAllEnvs() }
  }, 40_000)

  it('with a provider allowed, uses it before filling a username-first form', async ctx => {
    if (!browserOk) ctx.skip()
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'] }), { url: `${base}choice`, sso: [{ provider: 'google', item: loginItem({ title: 'Google', urls: ['accounts.google.com'] }) }] })
    // /choice shows "Continue with Google" (→ /google-sso, on the site): clicked, nothing filled.
    expect(googleClicks).toBe(1)
    expect(r.status).toBe('needs_user')
  }, 40_000)

  it('finds a username field whose autocomplete lists several tokens (Google: "username webauthn")', async ctx => {
    if (!browserOk) ctx.skip()
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}tokens` })
    expect(r.status).toBe('signed_in')
  }, 40_000)

  it('waits for a form the page draws a moment after loading', async ctx => {
    if (!browserOk) ctx.skip()
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}late` })
    expect(r.status).toBe('signed_in')
  }, 40_000)

  it('finds the code field of a 2FA step by its being the step\'s only number field (Google: type=tel name=Pin)', async ctx => {
    if (!browserOk) ctx.skip()
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}tel-pass` })
    expect(r.status).toBe('signed_in')
    const state = r.session!
    expect(state.cookies.map((c: { name: string; value: string }) => `${c.name}=${c.value}`)).toContain('session=pin-ok')
  }, 40_000)

  it('a lone number field on a page that isn\'t a 2FA step gets no code', async ctx => {
    if (!browserOk) ctx.skip()
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}bank`, show: false })
    expect(r.status).toBe('needs_user')
    expect(bankPosts).toBe(0)
    expect(r.sent).toEqual([])
  }, 40_000)

  it('follows a home page\'s "Log in" link, never "Sign up"', async ctx => {
    if (!browserOk) ctx.skip()
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}home` })
    expect(r.status).toBe('signed_in')
    expect(signups).toBe(0)
  }, 40_000)

  it('never fills a sign-up or newsletter form; a home page\'s "Sign in" link leads to the sign-in', async ctx => {
    if (!browserOk) ctx.skip()
    const octocat = loginItem({ urls: ['127.0.0.1'], totp: null, fields: [{ id: 'username', label: 'Username', value: 'octocat' }, { id: 'password', label: 'Password', value: 'hunter2-secret' }] })
    ghTyped = 0; ghSignupPosts = 0
    const r = await browserLogin(octocat, { url: `${base}gh-home` })
    expect(r.status).toBe('signed_in')
    expect(r.url).toBe(`${base}gh-login`)
    expect(ghTyped).toBe(0)
    expect(ghSignupPosts).toBe(0)
    // No sign-in on the page at all: nothing typed, nothing sent, no sign-in form.
    for (const path of ['gh-only', 'news', 'signup/start', 'gh-continue']) {
      const none = await browserLogin(octocat, { url: `${base}${path}`, show: false })
      expect(none, path).toMatchObject({ status: 'needs_user', why: 'no_form' })
    }
    expect(ghTyped).toBe(0)
    expect(ghSignupPosts).toBe(0)
    // The counters see a sign-up sent on purpose (so 0 above means nothing was sent).
    expect((await fetch(`${base}gh-signup`, { method: 'POST' })).ok).toBe(true)
    await fetch(`${base}gh-typed`)
    expect(ghSignupPosts).toBe(1); expect(ghTyped).toBe(1)
    // A sign-in step whose form also offers to create an account is still a sign-in.
    for (const path of ['next-create', 'anmelden']) {
      const r2 = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}${path}`, show: false })
      expect(r2.status, path).toBe('signed_in')
    }
  }, 120_000)

  it('who sends the form decides: a sign-up\'s second button (a provider\'s, "Already have an account? Sign in"), code-like letters in an id, another language\'s sign-in, a link off the saved sites', async ctx => {
    if (!browserOk) ctx.skip()
    ghTyped = 0; ghSignupPosts = 0; farHits = 0
    const login = loginItem({ urls: ['127.0.0.1'], totp: null })
    for (const name of Object.keys(probePages).filter(n => !n.startsWith('ok-') && !n.startsWith('flip-'))) {
      const r3 = await browserLogin(login, { url: `${base}rp-${name}`, show: false }).catch(e => ({ status: 'error', why: String(e) }))
      expect(r3, name).toMatchObject({ status: 'needs_user', why: 'no_form' })
    }
    expect(ghTyped).toBe(0)
    expect(ghSignupPosts).toBe(0)
    expect(farHits).toBe(0)
    expect(rpProvider).toBe(0)
  }, 400_000)

  it('who sends the form decides, positives: Google\'s "Create account" + "Next" (native, role=button, no form), other languages, a provider\'s submit first', async ctx => {
    if (!browserOk) ctx.skip()
    ghSignupPosts = 0; rpProvider = 0; rpVia.length = 0
    const login = loginItem({ urls: ['127.0.0.1'], totp: null })
    for (const name of Object.keys(probePages).filter(n => n.startsWith('ok-'))) {
      expect((await browserLogin(login, { url: `${base}rp-${name}`, show: false })).status, name).toBe('signed_in')
    }
    expect((await browserLogin(login, { url: `${base}newsletter/login`, show: false })).status).toBe('signed_in')
    // Every Next OTPilot used was the one it chose, clicked (never a key handler, never the provider's submit).
    const nexts = rpVia.filter(Boolean)
    expect(nexts.length).toBeGreaterThanOrEqual(4)
    expect(nexts).toEqual(nexts.map(() => 'click'))
    // No sign-in was sent with a provider's button or a sign-up's.
    expect(rpProvider).toBe(0)
    expect(ghSignupPosts).toBe(0)
    ghTyped = 0
  }, 300_000)

  it('decides again right before each value goes in: a form the user\'s typing turns into a sign-up gets nothing more', async ctx => {
    if (!browserOk) ctx.skip()
    for (const name of ['flip-to-register', 'flip-newpw']) {
      rpPwTyped = 0; ghSignupPosts = 0
      // An answer without a session, or an error (the field it found is no longer one OTPilot fills): never signed in.
      const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: null }), { url: `${base}rp-${name}`, show: false }).catch(() => ({ status: 'error' }))
      expect(r.status, name).not.toBe('signed_in')
      expect(rpPwTyped, name).toBe(0)
      expect(ghSignupPosts, name).toBe(0)
    }
  }, 120_000)

  it('a 2FA code goes only where the password could: never under a sign-up address, and sent with the form\'s own Verify, not a provider\'s submit', async ctx => {
    if (!browserOk) ctx.skip()
    rpOtpPosts = 0; rpProvider = 0
    const reg = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}rp-otp-pass?to=reg`, show: false })
    expect(reg.sent).toEqual([])
    expect(rpOtpPosts).toBe(0)
    const prov = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}rp-otp-pass?to=prov`, show: false })
    expect(prov.status).toBe('signed_in')
    expect(prov.sent).toHaveLength(1)
    expect(rpProvider).toBe(0)
    expect(rpOtpPosts).toBe(1)
    // Decided again before each digit: the first keystroke made it a sign-up's form, nothing more went in or was sent.
    rpCodeTyped = 0; ghSignupPosts = 0; rpOtpPosts = 0
    await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}rp-otp-pass?to=flip`, show: false }).catch(() => null)
    await new Promise(r => setTimeout(r, 300))
    expect(rpCodeTyped).toBe(1)
    expect(ghSignupPosts).toBe(0)
    expect(rpOtpPosts).toBe(0)
  }, 180_000)

  it('sends with the control it chose without depending on it: a banner over it, a disabled one, a slow answer', async ctx => {
    if (!browserOk) ctx.skip()
    const login = loginItem({ urls: ['127.0.0.1'], totp: null })
    r5Posts = 0
    expect(await browserLogin(login, { url: `${base}r5-modal`, show: false })).toMatchObject({ status: 'signed_in' })
    expect(r5Posts).toBe(1)
    // Disabled until a check nobody solves: told as a bot check, nothing sent.
    r5Posts = 0
    expect(await browserLogin(login, { url: `${base}r5-turnstile`, show: false })).toMatchObject({ status: 'needs_user', why: 'bot_check' })
    expect(r5Posts).toBe(0)
    // Answered after 7 s: signed in, sent once.
    r5Posts = 0
    expect(await browserLogin(login, { url: `${base}r5-slow`, show: false })).toMatchObject({ status: 'signed_in' })
    expect(r5Posts).toBe(1)
  }, 120_000)

  it('a code the page sends itself is sent once; one box per digit with one-time-code on the first only gets the whole code', async ctx => {
    if (!browserOk) ctx.skip()
    const login = loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } })
    r5Codes = []
    expect(await browserLogin(login, { url: `${base}r5-pass?kind=fetch`, show: false })).toMatchObject({ status: 'signed_in' })
    expect(r5Codes).toHaveLength(1)
    for (const kind of ['none', 'submit', 'verify']) {
      r5Codes = []
      const r = await browserLogin(login, { url: `${base}r5-pass?kind=${kind}`, show: false })
      expect(r.status, kind).toBe('signed_in')
      expect(r5Codes, kind).toHaveLength(1)
      expect(r5Codes[0], kind).toMatch(/^\d{6}$/)
    }
  }, 180_000)

  it('says what the site said: sign-ins limited for now, or a wrong password', async ctx => {
    if (!browserOk) ctx.skip()
    expect(await browserLogin(loginItem({ urls: ['127.0.0.1'] }), { url: `${base}limit-user`, show: false })).toMatchObject({ status: 'needs_user', why: 'limited', note: expect.stringMatching(/temporarily limited/) })
    expect(await browserLogin(loginItem({ urls: ['127.0.0.1'] }), { url: `${base}wrong-pass`, show: false })).toMatchObject({ status: 'needs_user', why: 'wrong_password' })
  }, 60_000)

  it('a form that comes back unchanged after the password says the password was probably rejected', async ctx => {
    if (!browserOk) ctx.skip()
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: null }), { url: `${base}again`, show: false })
    expect(r).toMatchObject({ status: 'needs_user', why: 'still_asking', still: 'password_form' })
    expect(r.note).toMatch(/still shows the password form \(the password was probably rejected\)/)
  }, 60_000)

  it('a site that refuses the connection names the address tried (no query) and why', async ctx => {
    if (!browserOk) ctx.skip()
    const closed = createServer()
    await new Promise<void>(r => closed.listen(0, '127.0.0.1', () => r()))
    const port = (closed.address() as { port: number }).port
    await new Promise<void>(r => closed.close(() => r()))
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'] }), { url: `http://127.0.0.1:${port}/auth/login?next=%2Fsecret#frag`, show: false })
    expect(r).toMatchObject({ status: 'needs_user', why: 'no_answer', still: 'site_unreachable' })
    expect(r.note).toBe(`Could not open http://127.0.0.1:${port}/auth/login (connection refused). Start the site, or check the saved address in OTPilot. OTPilot did not fill in credentials.`)
  }, 40_000)

  // A sign-in grant's copy holds what the login holds: a login saved without a
  // password (here on a wildcard site, as "*.example.com") has none to fill.
  it('a login saved without a password (wildcard site) says the copy holds no password, not that the grant forbids it', async ctx => {
    if (!browserOk) ctx.skip()
    const item = loginItem({ urls: ['*.127.0.0.1'], totp: { secret: SECRET } })
    item.fields[1].value = ''
    const r = await browserLogin(item, { show: false, url: `${base}` })
    expect(r).toMatchObject({ status: 'needs_user', why: 'password_not_allowed' })
    expect(r.note).toMatch(/this agent's copy of the login holds none/)
    expect(r.note).not.toMatch(/may only use the 2FA code/)
  }, 40_000)

  it('a site refusing the browser with an error status is a check a window may pass, not a crash', async ctx => {
    if (!browserOk) ctx.skip()
    expect(await browserLogin(loginItem({ urls: ['127.0.0.1'] }), { url: `${base}refuse`, show: false })).toMatchObject({ status: 'needs_user', why: 'site_error', blocked: true })
  }, 40_000)

  it('says a sign-in is stuck on a Turnstile check, not that the site is waking up', async ctx => {
    if (!browserOk) ctx.skip()
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'] }), { url: `${base}turnstile`, show: false })
    expect(r).toMatchObject({ status: 'needs_user', why: 'bot_check', note: expect.stringMatching(/Turnstile/) })
    expect(r.note).toMatch(/sign in themselves/)
  }, 60_000)

  it('a captcha in another form on the page doesn\'t hide the sign-in\'s own error', async ctx => {
    if (!browserOk) ctx.skip()
    expect(await browserLogin(loginItem({ urls: ['127.0.0.1'] }), { url: `${base}captcha-beside-signin`, show: false })).toMatchObject({ status: 'needs_user', why: 'wrong_password' })
  }, 60_000)

  it('never clicks a sign-in link sent by email', async ctx => {
    if (!browserOk) ctx.skip()
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'] }), { url: `${base}magic` })
    expect(r).toMatchObject({ status: 'needs_user', why: 'no_form' })
  }, 40_000)

  it('signs in with a provider only on the provider\'s own sign-in host: a "Google" page elsewhere gets nothing', async ctx => {
    if (!browserOk) ctx.skip()
    const site = loginItem({ urls: ['127.0.0.1'], totp: undefined })
    site.fields = site.fields.filter(f => f.id !== 'password')
    // The Google account even covers that fake host: still not Google's sign-in host.
    const google = loginItem({ title: 'Google', urls: ['accounts.google.com', 'localhost'] })
    const r = await browserLogin(site, { url: `${base}sso-only`, sso: [{ provider: 'google', item: google }] })
    expect(r).toMatchObject({ status: 'needs_user', why: 'sso_step' })
    expect(ssoPages).toBe(1)
    expect(ssoPosts).toBe(0)
  }, 40_000)

  it('clicks Cloudflare Access\'s "Google Workspace ・ GSuite" for an account that allows Google', async ctx => {
    if (!browserOk) ctx.skip()
    const site = loginItem({ urls: ['127.0.0.1'], totp: undefined })
    site.fields = site.fields.filter(f => f.id !== 'password')
    const google = loginItem({ title: 'Google', urls: ['accounts.google.com', 'localhost'] })
    const pagesBefore = ssoPages
    const r = await browserLogin(site, { url: `${base}cf-access`, sso: [{ provider: 'google', item: google }] })
    // It got to the provider: the gateway's button was clicked, and nothing typed on a host that
    // isn't Google's sign-in, as on /sso-only.
    expect(ssoPages).toBe(pagesBefore + 1)
    expect(r).toMatchObject({ status: 'needs_user', why: 'sso_step' })
  }, 40_000)

  it('without a provider allowed, a site with no password form isn\'t a sign-in', async ctx => {
    if (!browserOk) ctx.skip()
    const site = loginItem({ urls: ['127.0.0.1'] })
    site.fields = site.fields.filter(f => f.id !== 'password')
    await expect(browserLogin({ ...site, totp: undefined }, { url: `${base}sso-only` })).rejects.toThrow(/nothing to sign in with/)
  })

  it('skips a password field it can\'t type in (inert, as on x.com) for the real one', async ctx => {
    if (!browserOk) ctx.skip()
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}inert` })
    expect(r.status).toBe('signed_in')
  }, 40_000)

  it('fills the 2FA code when it shows beside the password field', async ctx => {
    if (!browserOk) ctx.skip()
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}both` })
    expect(r.status).toBe('signed_in')
  }, 40_000)

  it('stops at a bot check without sending anything, and says so', async ctx => {
    if (!browserOk) ctx.skip()
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'] }), { url: `${base}bot`, show: false })
    expect(r).toMatchObject({ status: 'needs_user', blocked: true })
    expect(r.note).toMatch(/bot check/)
  })

  it('does not reopen the browser automatically for a bot check', async ctx => {
    if (!browserOk) ctx.skip()
    const spy = vi.spyOn(chromium, 'launch')
    try {
      const r = await browserLogin(loginItem({ urls: ['127.0.0.1'] }), { url: `${base}bot` })
      expect(r).toMatchObject({ status: 'needs_user', intervention: 'captcha' })
      expect(spy.mock.calls.filter(([o]) => o?.headless === false)).toHaveLength(0)
    } finally { spy.mockRestore() }
  }, 30_000)

  it('in a visible window, waits for the person to get a turned-down submit through, then fills the code', async ctx => { // after the 20 s a submit gets
    if (!browserOk || !windows || process.platform === 'linux' && !(process.env.DISPLAY || process.env.WAYLAND_DISPLAY)) ctx.skip()
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}turned-down`, show: true })
    expect(r.status).toBe('signed_in')
  }, 90_000)

  it('in a visible window, goes on to the password once the person gets a turned-down username through', async ctx => {
    if (!browserOk || !windows || process.platform === 'linux' && !(process.env.DISPLAY || process.env.WAYLAND_DISPLAY)) ctx.skip()
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}user-turned-down`, show: true })
    expect(r.status).toBe('signed_in')
  }, 90_000)

  it('types a 2FA code into one box per digit', async ctx => {
    if (!browserOk) ctx.skip()
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}boxes` })
    expect(r.status).toBe('signed_in')
  }, 40_000)

  it('puts each digit in its box when the page doesn\'t move the focus', async ctx => {
    if (!browserOk) ctx.skip()
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}boxes-still` })
    expect(r.status).toBe('signed_in')
  }, 40_000)

  it('waits for a slow sign-in response before saving the session (its cookie included)', async ctx => {
    if (!browserOk) ctx.skip()
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}slow` })
    expect(r.status).toBe('signed_in')
    const state = r.session!
    expect(state.cookies.map((c: { name: string; value: string }) => `${c.name}=${c.value}`)).toContain('session=slow')
  }, 40_000)

  it('a code field that sends itself on the last digit gets the code once', async ctx => {
    if (!browserOk) ctx.skip()
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}auto` })
    expect(r.status).toBe('signed_in')
    expect(autoSubmits).toBe(1)
  }, 40_000)

  it.each([
    'gh', 'visible-app', 'passkey-with-methods', 'passkey-verification-code',
    'passkey-having-trouble', 'passkey-cannot-use', 'passkey-different-method',
  ] as const)('switches to the authenticator app, never SMS: %s', async (path, ctx) => {
    if (!browserOk) ctx.skip()
    const app = appOptionVisits, other = otherFactorVisits
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}${path}`, show: false })
    expect(r.status).toBe('signed_in')
    const state = r.session!
    expect(state.cookies).toContainEqual(expect.objectContaining({ name: 'session', value: 'signed-in' }))
    expect(appOptionVisits - app).toBe(1)
    expect(otherFactorVisits).toBe(other)
  }, 20_000)

  // ALTA 1: controls whose text names a prohibited factor must never be clicked
  // as a navigation menu, whether encountered after the password or as a direct
  // SSO challenge. The five labels below each activate a forbidden factor
  // directly (SMS, passkey, email, recovery, push) rather than opening options.
  it.each([
    // After the password: page with 5 prohibited-factor links and no authenticator
    ['after-password-prohibited-factors', '2fa-pass'],
    // Direct challenge (passkey-like page): one prohibited-factor link each
    ['direct-challenge: try another way with SMS', 'passkey-sms-way'],
    ['direct-challenge: try another passkey', 'passkey-another-passkey'],
    ['direct-challenge: more options - email', 'passkey-email-options'],
    ['direct-challenge: use a different method: a recovery code', 'passkey-recovery-method'],
    ['direct-challenge: try another way · send push notification', 'passkey-push-way'],
    ['direct-challenge: aria-label names SMS, visible text is generic', 'passkey-aria-sms'],
  ] as const)('never clicks a prohibited-factor control as a menu: %s', async (_label, path, ctx) => {
    if (!browserOk) ctx.skip()
    const other = otherFactorVisits
    const before = new Set(pathsVisited)
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}${path}`, show: false })
    expect(r.status).toBe('needs_user')
    // The fixture page must have been reached (confirms the path was not truncated).
    expect(pathsVisited.has(`/${path}`)).toBe(true)
    // No click on a prohibited factor (/sessions/two-factor/sms or /alternate).
    expect(otherFactorVisits).toBe(other)
    // No session file saved.
    expect(r.session).toBeUndefined()
    void before // used only to document test isolation intent
  }, 20_000)

  // ALTA 2: after the password, 'More options' leads to a methods page with no
  // authenticator option — the sign-in is still pending, not signed_in.
  it('a methods menu with no authenticator is a pending 2FA step, not a sign-in', async ctx => {
    if (!browserOk) ctx.skip()
    const other = otherFactorVisits
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}2fa-menu-no-app`, show: false })
    expect(r.status).toBe('needs_user')
    expect(r.why).toBe('2fa_step')
    expect(otherFactorVisits).toBe(other) // no click on /sessions/two-factor/sms
    expect(r.session).toBeUndefined()
  }, 20_000)

  // ALTA 2 cross-origin: the methods menu leads to a different origin (both
  // covered by the same account). appMenuLanding is not saved (origin differs),
  // but menuPending must still mark the challenge as unresolved.
  it('a cross-origin methods menu with no authenticator is a pending 2FA step', async ctx => {
    if (!browserOk) ctx.skip()
    const site = 'https://example.test'
    const auth = 'https://auth.example.test'
    const smsVisits: string[] = []
    const launch = chromium.launch.bind(chromium)
    const stub = vi.spyOn(chromium, 'launch').mockImplementation(async opts => {
      const browser = await launch({ ...opts, headless: true })
      const newContext = browser.newContext.bind(browser)
      vi.spyOn(browser, 'newContext').mockImplementation(async opts => {
        const context = await newContext(opts)
        await context.route('**/*', async route => {
          const req = route.request(), url = new URL(req.url())
          const send = (body: string) => route.fulfill({ contentType: 'text/html', body: `<!doctype html><html><body>${body}</body></html>` })
          if (url.origin === site && url.pathname === '/login') {
            if (req.method() === 'POST') {
              const data = req.postData() || ''
              return new URLSearchParams(data).get('pw') === 'hunter2-secret'
                ? send(`<h1>Two-factor authentication</h1><a href="${auth}/methods">More options</a>`)
                : send('<form method="post" action="/login"><input type="password" name="pw"><button>Sign in</button></form>')
            }
            return send('<form method="post" action="/login"><input name="email" type="email" autocomplete="username"><input type="password" name="pw"><button>Sign in</button></form>')
          }
          if (url.origin === auth && url.pathname === '/methods') {
            return send('<h1>Choose an option</h1><a href="/sms">Text me a code</a>')
          }
          if (url.origin === auth && url.pathname === '/sms') {
            smsVisits.push(url.pathname)
            return send('SMS step')
          }
          return route.abort()
        })
        return context
      })
      return browser
    })
    try {
      const r = await browserLogin(
        loginItem({ urls: ['example.test', 'auth.example.test'], totp: { secret: SECRET } }),
        { url: `${site}/login`, show: false },
      )
      expect(r.status).toBe('needs_user')
      expect(r.why).toBe('2fa_step')
      expect(smsVisits).toHaveLength(0) // no click on the SMS link
      expect(r.session).toBeUndefined()
    } finally {
      stub.mockRestore()
    }
  }, 20_000)

  it.each(['after password', 'straight to passkey', 'provider and site OTP', 'late site passkey after SSO', 'site passkey while waiting visibly'] as const)('selects the permitted authenticator during SSO: %s', async (flow, ctx) => {
    if (!browserOk) ctx.skip()
    const app = 'https://app.example'
    const google = 'https://accounts.google.com'
    const appTotp = { secret: 'GEZDGNBVGY3TQOJQ', digits: 8 }
    const visible = flow === 'site passkey while waiting visibly'
    const latePasskey = flow === 'late site passkey after SSO' || visible
    const siteOtp = flow === 'provider and site OTP' || latePasskey
    let appCodeAtLoad: string | undefined
    const appVisits: string[] = []
    const visits: string[] = []
    const launch = chromium.launch.bind(chromium)
    const stub = vi.spyOn(chromium, 'launch').mockImplementation(async opts => {
      const browser = await launch({ ...opts, headless: true })
      const newContext = browser.newContext.bind(browser)
      vi.spyOn(browser, 'newContext').mockImplementation(async opts => {
        const context = await newContext(opts)
        await context.route('**/*', async route => {
          const req = route.request(), url = new URL(req.url())
          const path = url.pathname
          const send = (body: string) => route.fulfill({ contentType: 'text/html', body: page(body) })
          if (url.origin === app) {
            appVisits.push(path)
            if (path === '/login') return send(`<a href="${google}/login">Sign in with Google</a>`)
            if (path === '/login/callback/verify/2fa') {
              const passkey = `<h1>Use your passkey</h1><button onclick="location.href='/passkey'">Use passkey</button>`
              const link = `<a href="${latePasskey ? '/authenticator' : '/methods'}">${latePasskey ? 'Use a verification code' : 'Try a different method'}</a>`
              if (visible) return send(`${passkey}<main></main><script>setTimeout(() => { document.querySelector('main').innerHTML = ${JSON.stringify(link)} }, 6200)</script>`)
              return send(latePasskey ? `<main></main><script>setTimeout(() => { document.querySelector('main').innerHTML = ${JSON.stringify(passkey + link)} }, 1800)</script>` : passkey + link)
            }
            if (path === '/methods') return send(`<h1>Choose an option</h1><a href="/sms">Text me a code</a>
              <a href="/authenticator">Authenticator app</a>`)
            if (path === '/authenticator') {
              appCodeAtLoad = await generateTOTP(appTotp.secret, 30, appTotp.digits)
              return send('<form method="post" action="/verify"><input name="code" autocomplete="one-time-code" aria-label="Authenticator code"><button>Verify</button></form>')
            }
            if (path === '/verify') {
              const code = new URLSearchParams(req.postData() || '').get('code')
              if (code && (code === appCodeAtLoad || code === await generateTOTP(appTotp.secret, 30, appTotp.digits))) {
                return send(`<script>location.replace(${JSON.stringify(`${app}/account?private=FIXTURE_QUERY#FIXTURE_FRAGMENT`)})</script>`)
              }
            }
            if (path === '/account') return send('<script>document.title="FIXTURE_TITLE"</script><a href="/logout">Sign out</a>')
            return route.abort()
          }
          if (url.origin !== google) return route.abort()
          visits.push(path)
          if (path === '/login' && flow === 'after password') return send('<form method="post" action="/challenge/options"><input name="pw" type="password"><button>Sign in</button></form>')
          if (path === '/login' || path === '/challenge/options') return send(`<h1>Use your passkey</h1>
            <a href="/challenge/passkey">Use passkey</a><a href="/methods">Try another way to sign in</a>`)
          if (path === '/methods') return send(`<h1>Choose an option</h1><a href="/challenge/sms">Text me a code</a>
            <a href="/challenge/app">Get a code from Google Authenticator</a>`)
          if (path === '/challenge/app') return send('<form method="post" action="/challenge/verify"><input name="code" autocomplete="one-time-code" aria-label="Authenticator code"><button>Verify</button></form>')
          if (path === '/challenge/verify' && await validCode(new URLSearchParams(req.postData() || '').get('code'))) {
            const landing = siteOtp ? '/login/callback/verify/2fa?private=provider-return' : '/account'
            // Navigate in-page so Playwright intercepts the destination too;
            // only the first URL in a network redirect chain is routed.
            return send(`<script>location.replace(${JSON.stringify(`${app}${landing}`)})</script>`)
          }
          return route.abort()
        })
        return context
      })
      return browser
    })
    const debugOutput = siteOtp ? vi.spyOn(process.stderr, 'write').mockImplementation(() => true) : undefined
    if (debugOutput) vi.stubEnv('OTPILOT_DEBUG', '1')
    if (visible) vi.stubEnv('DISPLAY', ':fixture')
    try {
      const r = await browserLogin(loginItem({ urls: ['app.example'], totp: siteOtp ? appTotp : null }), { url: `${app}/login`, show: visible,
        sso: [{ provider: 'google', item: loginItem({ urls: ['accounts.google.com'], totp: { secret: SECRET } }) }] })
      expect(r).toMatchObject({ status: 'signed_in', url: `${app}/account` })
      expect(visits).toEqual(['/login', ...(flow === 'after password' ? ['/challenge/options'] : []), '/methods', '/challenge/app', '/challenge/verify'])
      expect(appVisits).toEqual(['/login', ...(siteOtp ? ['/login/callback/verify/2fa', ...(!latePasskey ? ['/methods'] : []), '/authenticator', '/verify'] : []), '/account'])
      if (debugOutput) {
        const output = debugOutput.mock.calls.map(([line]) => String(line)).join('')
        expect(output).toContain(`switchToApp: attempting site at ${app}/login/callback/verify/2fa`)
        if (latePasskey) expect(output).toContain(`switchToApp: resuming after render at ${app}/login/callback/verify/2fa`)
        if (visible) expect(output).toContain(`intervention: passkey at ${app}/login/callback/verify/2fa`)
        expect(output).toContain(`done: ${app}/account, still asking false, last step otp`)
        expect(output).not.toMatch(/provider-return|FIXTURE_QUERY|FIXTURE_FRAGMENT|FIXTURE_TITLE/)
      }
    } finally {
      stub.mockRestore()
      debugOutput?.mockRestore()
      if (debugOutput) vi.unstubAllEnvs()
    }
  }, 35_000)

  // Regression: a 2FA page with both a TOTP code field and a 'Use passkey' button
  // (Vercel-like) must fill the TOTP and return signed_in without an intervention.
  it('fills the TOTP when a passkey button co-exists with a code field', async ctx => {
    if (!browserOk) ctx.skip()
    const app = appOptionVisits, other = otherFactorVisits
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}2fa-code-and-passkey`, show: false })
    expect(r.status).toBe('signed_in')
    expect(r.intervention).toBeUndefined()
    const state = r.session!
    expect(state.cookies).toContainEqual(expect.objectContaining({ name: 'session', value: 'signed-in' }))
    expect(appOptionVisits).toBe(app)   // no click on the passkey button via switchToApp
    expect(otherFactorVisits).toBe(other)
  }, 20_000)

  // A pure passkey prompt without a code field or an app option still needs the user.
  it('stops at a passkey-only 2FA page (no code field, no app option)', async ctx => {
    if (!browserOk) ctx.skip()
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}2fa-passkey-only`, show: false })
    expect(r).toMatchObject({ status: 'needs_user', why: '2fa_step', sent: [] })
    expect(r.session).toBeUndefined()
  }, 15_000)

  // Delivery/recovery fields must not receive TOTP. Each row tests one isolated
  // signal in [label, path-with-passkey, path-without-passkey]. The veto must
  // fire in both cases: passkeyWithCode (passkey present) and plain otp fill
  // (no passkey button). challengeDelivered counts the POST that serves the
  // challenge; otpPosts counts POSTs to /otp (must stay 0).
  it.each([
    // name= signals (camelCase / underscore after normalization)
    ['name=sms_code (underscore)', '2fa-name-sms_code-pk', '2fa-name-sms_code'],
    ['name=smsOtp (camelCase)', '2fa-name-smsOtp-pk', '2fa-name-smsOtp'],
    ['name=emailCode (camelCase)', '2fa-name-emailCode-pk', '2fa-name-emailCode'],
    ['name=backupCode (camelCase)', '2fa-name-backupCode-pk', '2fa-name-backupCode'],
    // aria-describedby: nearby paragraph with recovery text (no signal in name)
    ['aria-describedby: recovery', '2fa-aria-recovery-pk', '2fa-aria-recovery'],
    // nearby paragraph without ARIA reference
    ['nearby paragraph: SMS', '2fa-nearby-sms-pk', '2fa-nearby-sms'],
  ] as const)('does not write TOTP into a delivery/recovery field: %s', async (_label, withPk, withoutPk, ctx) => {
    if (!browserOk) ctx.skip()
    for (const path of [withPk, withoutPk]) {
      const beforeChallenge = challengeDelivered
      const beforeOtp = otpPosts
      const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}${path}`, show: false })
      // The challenge page must have been served (password POST reached the fixture).
      expect(challengeDelivered).toBeGreaterThan(beforeChallenge)
      // No TOTP code sent, no /otp POST.
      expect(r.sent).toHaveLength(0)
      expect(otpPosts).toBe(beforeOtp)
      // No session saved.
      expect(r.session).toBeUndefined()
      expect(r.status).toBe('needs_user')
    }
  }, 30_000)


  // FIX: an alternative link/button beside the TOTP field must NOT veto.
  // GitHub shows "Use a recovery code instead" and "Use your passkey" next to
  // the authenticator code field. The nearby text fix strips interactive controls
  // before reading nearby text, so only static text (like a <p> without a link)
  // can trigger the veto.
  //
  // Each path serves a plain TOTP field plus one alternative control:
  //   2fa-alt-link    — <p><a>Use a recovery code instead</a></p> (anchor in <p>)
  //   2fa-alt-btn     — <p><button>Text me a code</button></p> (button in <p>)
  //   2fa-alt-passkey — <p><a>Use your passkey</a></p> (anchor in <p>)
  //
  // Positives: the TOTP is written, submitted (POST /otp), and signed_in.
  // challengeDelivered counts the password POST; otpPosts counts /otp POSTs.
  it.each([
    ['anchor "Use a recovery code instead" in <p>', '2fa-alt-link'],
    ['button "Text me a code" in <p>', '2fa-alt-btn'],
    ['anchor "Use your passkey" in <p>', '2fa-alt-passkey'],
  ] as const)('fills TOTP when only an alternative control mentions recovery/delivery: %s', async (_label, path, ctx) => {
    if (!browserOk) ctx.skip()
    const beforeChallenge = challengeDelivered
    const beforeOtp = otpPosts
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}${path}`, show: false })
    // The challenge page was served (password POST reached the fixture).
    expect(challengeDelivered).toBeGreaterThan(beforeChallenge)
    // A TOTP code was written and POSTed.
    expect(r.sent).toHaveLength(1)
    expect(otpPosts).toBeGreaterThan(beforeOtp)
    // Session saved — signed in.
    expect(r.status).toBe('signed_in')
    expect(r.session).toBeDefined()
  }, 30_000)

  // name="sms" + autocomplete="one-time-code": no "code/otp/pin" keyword
  // elsewhere, but the identifier token "sms" is a delivery channel — must veto.
  // (Regression guard for the idHasDelivery fix.)
  it('does not write TOTP when name="sms" and autocomplete="one-time-code" (delivery in identifier)', async ctx => {
    if (!browserOk) ctx.skip()
    const beforeChallenge = challengeDelivered
    const beforeOtp = otpPosts
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}2fa-name-sms`, show: false })
    expect(challengeDelivered).toBeGreaterThan(beforeChallenge) // challenge was served
    expect(r.sent).toHaveLength(0)                              // no TOTP written
    expect(otpPosts).toBe(beforeOtp)                           // no /otp POST
    expect(r.status).toBe('needs_user')
    expect(r.session).toBeUndefined()
  }, 20_000)

  // A nearby static <p> "Enter your recovery code" (no link, no ARIA) must
  // still veto — exercises the nearby-text path and would fail if isInteractive
  // were accidentally removing static <p> elements.
  it('vetoes when a nearby static paragraph says "Enter your recovery code"', async ctx => {
    if (!browserOk) ctx.skip()
    const beforeChallenge = challengeDelivered
    const beforeOtp = otpPosts
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}2fa-nearby-recovery`, show: false })
    expect(challengeDelivered).toBeGreaterThan(beforeChallenge) // challenge was served
    expect(r.sent).toHaveLength(0)                              // no TOTP written
    expect(otpPosts).toBe(beforeOtp)                           // no /otp POST
    expect(r).toMatchObject({ status: 'needs_user', why: 'recovery_code_required', sent: [] })
    expect(r.session).toBeUndefined()
  }, 20_000)

  // aria-describedby pointing to an off-screen / outside-nearby recovery paragraph
  // must still veto even when the nearby-text fix is applied. This exercises the
  // descText path specifically and would fail if describedby were removed.
  it('vetoes via aria-describedby when the description element is outside nearby reach (deep nesting)', async ctx => {
    if (!browserOk) ctx.skip()
    // /2fa-aria-recovery-deep: <p id="rdesc-deep"> is a sibling of <section>,
    // but the input is nested 4 levels inside <section>. The nearby walk hits
    // depth > 3 before it can reach <p id="rdesc-deep">, so only aria-describedby
    // (descText) sees the recovery text. Removing the reference would let it pass.
    const beforeChallenge = challengeDelivered
    const beforeOtp = otpPosts
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}2fa-aria-recovery-deep`, show: false })
    // The challenge page was served.
    expect(challengeDelivered).toBeGreaterThan(beforeChallenge)
    // No TOTP code written, no /otp POST, no session — veto via aria-describedby.
    expect(r.sent).toHaveLength(0)
    expect(otpPosts).toBe(beforeOtp)
    expect(r).toMatchObject({ status: 'needs_user', why: 'recovery_code_required', sent: [] })
    expect(r.session).toBeUndefined()
  }, 20_000)


  // NEGATIVE: link embedded in instruction text — "Enter your <a>recovery code</a>"
  // Static text ("Enter your") is present around the link, so the whole
  // sibling text is included. The recovery signal fires → veto.
  it('vetoes when a recovery link is embedded inside an instruction sentence', async ctx => {
    if (!browserOk) ctx.skip()
    const beforeChallenge = challengeDelivered
    const beforeOtp = otpPosts
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}2fa-inline-link-recovery`, show: false })
    expect(challengeDelivered).toBeGreaterThan(beforeChallenge)
    expect(r.sent).toHaveLength(0)
    expect(otpPosts).toBe(beforeOtp)
    expect(r).toMatchObject({ status: 'needs_user', why: 'recovery_code_required', sent: [] })
    expect(r.session).toBeUndefined()
  }, 20_000)

  // NEGATIVE: button that contains the full instruction "Enter your recovery code".
  // No static text outside the button → isStandaloneAlt check: starts with "Enter"
  // (instruction verb) → fail closed, include → veto.
  it('vetoes when a button contains the full instruction "Enter your recovery code"', async ctx => {
    if (!browserOk) ctx.skip()
    const beforeChallenge = challengeDelivered
    const beforeOtp = otpPosts
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}2fa-btn-instruction`, show: false })
    expect(challengeDelivered).toBeGreaterThan(beforeChallenge)
    expect(r.sent).toHaveLength(0)
    expect(otpPosts).toBe(beforeOtp)
    expect(r).toMatchObject({ status: 'needs_user', why: 'recovery_code_required', sent: [] })
    expect(r.session).toBeUndefined()
  }, 20_000)

  // NEGATIVE: button/link with phrasing "Please provide your recovery code".
  // "Please provide" does not match ALT_ACTION → fail closed → include → veto.
  it('vetoes when a button says "Please provide your recovery code" (not an alt-action phrase)', async ctx => {
    if (!browserOk) ctx.skip()
    const beforeChallenge = challengeDelivered
    const beforeOtp = otpPosts
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}2fa-btn-please-provide`, show: false })
    expect(challengeDelivered).toBeGreaterThan(beforeChallenge)
    expect(r.sent).toHaveLength(0)
    expect(otpPosts).toBe(beforeOtp)
    expect(r).toMatchObject({ status: 'needs_user', why: 'recovery_code_required', sent: [] })
    expect(r.session).toBeUndefined()
  }, 20_000)

  // Contrast: "Use the recovery code you saved when you set up 2FA" (12 words, > 7)
  // is an instruction on the field, not a navigation alternative. ALT_PHRASES
  // requires a full match of an exact known phrase and rejects anything > 7 words,
  // so this long "Use …" phrase is kept → recovery signal → veto.
  // The sibling in /2fa-alt-long-use-pos has the short "Use a recovery code instead"
  // (5 words, matches ALT_PHRASES) → discarded → no veto → TOTP fills.
  it('vetoes when a link says "Use the recovery code you saved when you set up 2FA" (instruction, not alt)', async ctx => {
    if (!browserOk) ctx.skip()
    const beforeChallenge = challengeDelivered
    const beforeOtp = otpPosts
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}2fa-alt-long-use-neg`, show: false })
    expect(challengeDelivered).toBeGreaterThan(beforeChallenge) // challenge was served
    expect(r.sent).toHaveLength(0)                              // no TOTP written
    expect(otpPosts).toBe(beforeOtp)                           // no /otp POST
    expect(r).toMatchObject({ status: 'needs_user', why: 'recovery_code_required', sent: [] })
    expect(r.session).toBeUndefined()
  }, 20_000)

  it('fills TOTP when a short "Use a recovery code instead" link is the only nearby text (alt phrase)', async ctx => {
    if (!browserOk) ctx.skip()
    const beforeChallenge = challengeDelivered
    const beforeOtp = otpPosts
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}2fa-alt-long-use-pos`, show: false })
    expect(challengeDelivered).toBeGreaterThan(beforeChallenge) // challenge was served
    expect(r.sent).toHaveLength(1)                              // TOTP written
    expect(otpPosts).toBeGreaterThan(beforeOtp)                // /otp POST happened
    expect(r.status).toBe('signed_in')
    expect(r.session).toBeDefined()
  }, 20_000)

  // NEGATIVE: button with aria-pressed="true" and text "Use your backup code".
  // An active/selected control identifies the current method, not an alternative.
  // isAltControl returns false for any aria-pressed/selected/current/checked control,
  // so the text is kept and the recovery signal vetos.
  // Contrast: /2fa-alt-long-use-pos (plain link "Use a recovery code instead") fills.
  it('vetoes when an aria-pressed="true" button says "Use your backup code" (active method)', async ctx => {
    if (!browserOk) ctx.skip()
    const beforeChallenge = challengeDelivered
    const beforeOtp = otpPosts
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}2fa-active-backup`, show: false })
    expect(challengeDelivered).toBeGreaterThan(beforeChallenge)
    expect(r.sent).toHaveLength(0)
    expect(otpPosts).toBe(beforeOtp)
    expect(r).toMatchObject({ status: 'needs_user', why: 'recovery_code_required', sent: [] })
    expect(r.session).toBeUndefined()
  }, 20_000)

  // NEGATIVE: short link "Use a recovery code you saved" — 6 words, passes the <=7
  // word gate, but does NOT end with "instead". ALT_PHRASES requires an exact anchor
  // match; the missing "instead" means it falls through → text kept → veto.
  // This exercises the anchored end of ALT_PHRASES independently of the word-count gate.
  it('vetoes when a short link says "Use a recovery code you saved" (no "instead", fails ALT_PHRASES anchor)', async ctx => {
    if (!browserOk) ctx.skip()
    const beforeChallenge = challengeDelivered
    const beforeOtp = otpPosts
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}2fa-short-recovery-no-instead`, show: false })
    expect(challengeDelivered).toBeGreaterThan(beforeChallenge)
    expect(r.sent).toHaveLength(0)
    expect(otpPosts).toBe(beforeOtp)
    expect(r).toMatchObject({ status: 'needs_user', why: 'recovery_code_required', sent: [] })
    expect(r.session).toBeUndefined()
  }, 20_000)

  // getComputedStyle guard: a sibling with display:none is skipped before nearbyText
  // is called. Without the guard, innerText on a display:none element in a live
  // Chromium document returns its text content (not empty), causing a false veto.
  it('fills TOTP when the recovery instruction sibling is entirely hidden (display:none)', async ctx => {
    if (!browserOk) ctx.skip()
    const beforeChallenge = challengeDelivered
    const beforeOtp = otpPosts
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}2fa-hidden-recovery-instr`, show: false })
    expect(challengeDelivered).toBeGreaterThan(beforeChallenge)
    // No veto — hidden text not read by innerText.
    expect(r.sent).toHaveLength(1)
    expect(otpPosts).toBeGreaterThan(beforeOtp)
    expect(r.status).toBe('signed_in')
    expect(r.session).toBeDefined()
  }, 25_000)

  // innerText vs textContent: visible "recovery" and "code" in adjacent blocks
  // (<div><p>Recovery</p><p>code required</p></div>).
  // innerText joins the blocks with newlines → "Recovery\ncode required" →
  //   replace(/\s+/g,' ') → "Recovery code required" → both keywords present → veto.
  // textContent concatenates without separators → "Recoverycode required" →
  //   the word boundary \b between "Recovery" and "code" is broken → no veto.
  // This test therefore fails if the code uses textContent instead of innerText.
  it('vetoes when visible sibling blocks contain "recovery" and "code" across two paragraphs', async ctx => {
    if (!browserOk) ctx.skip()
    const beforeChallenge = challengeDelivered
    const beforeOtp = otpPosts
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}2fa-visible-recovery-blocks`, show: false })
    expect(challengeDelivered).toBeGreaterThan(beforeChallenge)
    expect(r.sent).toHaveLength(0)
    expect(otpPosts).toBe(beforeOtp)
    expect(r).toMatchObject({ status: 'needs_user', why: 'recovery_code_required', sent: [] })
    expect(r.session).toBeUndefined()
  }, 25_000)

  // POSITIVE: instruction text split across two <p> inside a <div>.
  // innerText from the live element preserves the multi-block text with spacing.
  // The sibling text reads as an authenticator-app instruction — no veto.
  it('fills TOTP when the instruction is split across multiple visible lines (no delivery signal)', async ctx => {
    if (!browserOk) ctx.skip()
    const beforeChallenge = challengeDelivered
    const beforeOtp = otpPosts
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}2fa-multiline-instruction`, show: false })
    expect(challengeDelivered).toBeGreaterThan(beforeChallenge)
    expect(r.sent).toHaveLength(1)
    expect(otpPosts).toBeGreaterThan(beforeOtp)
    expect(r.status).toBe('signed_in')
    expect(r.session).toBeDefined()
  }, 25_000)
  
  // POSITIVE: alternative link that is hidden (display:none).
  // The getComputedStyle guard skips the hidden sibling before nearbyText is called,
  // so the alt phrase is never read and cannot trigger the interaction check.
  // The hidden-recovery-instr test above exercises the same guard for the veto side.
  it('fills TOTP when the only alternative link is hidden (display:none)', async ctx => {
    if (!browserOk) ctx.skip()
    const beforeChallenge = challengeDelivered
    const beforeOtp = otpPosts
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}2fa-alt-hidden`, show: false })
    expect(challengeDelivered).toBeGreaterThan(beforeChallenge)
    expect(r.sent).toHaveLength(1)
    expect(otpPosts).toBeGreaterThan(beforeOtp)
    expect(r.status).toBe('signed_in')
    expect(r.session).toBeDefined()
  }, 25_000)

  it.each(['passkey-without-methods', 'passkey-without-app'])('stops at a passkey when it cannot reach the app: %s', async (path, ctx) => {
    if (!browserOk) ctx.skip()
    const app = appOptionVisits, other = otherFactorVisits
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}${path}`, show: false })
    expect(r).toMatchObject({ status: 'needs_user', intervention: 'passkey', why: '2fa_step', sent: [] })
    expect(r.session).toBeUndefined()
    expect(appOptionVisits).toBe(app)
    expect(otherFactorVisits).toBe(other)
  }, 15_000)

  it('stops after two authenticator choices without retrying a verification submission', async ctx => {
    if (!browserOk) ctx.skip()
    const before = appOptionLoopVisits
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}app-option-loop` })
    expect(r).toMatchObject({ status: 'needs_user', why: '2fa_step', sent: [] })
    expect(appOptionLoopVisits - before).toBe(2)
  }, 20_000)

  it('suggests a visible app and asks for its per-login permission without clicking it', async ctx => {
    if (!browserOk) ctx.skip()
    const before = appOptionVisits
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: null }), { url: `${base}visible-app` })
    expect(r).toMatchObject({ status: 'needs_user', why: 'no_2fa_code', needs: '2fa', appVisible: true, sent: [] })
    expect(r.intervention).toBeUndefined()
    expect(appOptionVisits).toBe(before)
  }, 20_000)

  it('leaves a passkey step and its hidden alternate methods to the user without permitted TOTP', async ctx => {
    if (!browserOk) ctx.skip()
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: null }), { url: `${base}gh`, show: false })
    expect(r).toMatchObject({ status: 'needs_user', intervention: 'passkey', appVisible: false, sent: [] })
    expect(r.note).toMatch(/authenticator app/)
    expect(r.session).toBeUndefined()
  }, 20_000)

  it.each([
    ['manual-sms', 'sms', true], ['title-email', 'email', false],
    ['delivery-label', 'sms', false], ['delivery-aria-label', 'email', false], ['delivery-placeholder', 'sms', false],
  ] as const)(
    'never sends a TOTP or asks for one on %s', async (path, step, appVisible, ctx) => {
      if (!browserOk) ctx.skip()
      for (const totp of [{ secret: SECRET }, null]) {
        const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp }), { url: `${base}${path}` })
        expect(r).toMatchObject({ status: 'needs_user', why: 'code_sent', intervention: step, appVisible, sent: [] })
        expect(r.needs).toBeUndefined()
        expect(r.session).toBeUndefined()
      }
    }, 20_000,
  )

  it.each([
    ['masked-sms', 'sms', 0, 0], ['masked-email-after-username', 'email', 1, 0],
    ['masked-otp-sms', 'sms', 0, 0], ['masked-otp-unlabelled', 'delivered_code', 0, 0],
    ['masked-otp-after-password', 'delivered_code', 0, 1],
  ] as const)(
    'does not fill or submit a masked verification field on %s', async (path, step, usernames, passwords, ctx) => {
      if (!browserOk) ctx.skip()
      const writesBefore = maskedDeliveryWrites
      const usernamesBefore = usernameSteps
      for (const totp of [{ secret: SECRET }, null]) {
        const progress = vi.fn()
        const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp }), { url: `${base}${path}`, progress })
        expect(r).toMatchObject({ status: 'needs_user', why: 'code_sent', intervention: step, sent: [] })
        expect(r.needs).toBeUndefined()
        expect(r.session).toBeUndefined()
        expect(progress.mock.calls.filter(([stage]) => stage === 'password')).toHaveLength(passwords)
        expect(progress.mock.calls.flat()).not.toContain('authenticator')
      }
      expect(usernameSteps - usernamesBefore).toBe(usernames * 2)
      expect(maskedDeliveryWrites).toBe(writesBefore)
    }, 20_000,
  )

  it.each(['phone-app', 'phone-app-label'])('recognizes an authenticator app on a phone as an authenticator, not SMS: %s', async (path, ctx) => {
    if (!browserOk) ctx.skip()
    const opts = { url: `${base}${path}` }
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), opts)
    expect(r.status).toBe('signed_in')
    expect(r.session).toBeDefined()
    const missing = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: null }), opts)
    expect(missing).toMatchObject({ status: 'needs_user', why: 'no_2fa_code', needs: '2fa' })
    expect(missing.intervention).toBeUndefined()
  }, 20_000)

  it.each([['phone-sms', 'sms'], ['phone-ambiguous', 'delivered_code']] as const)(
    'leaves %s to the user even if a TOTP is available', async (path, step, ctx) => {
      if (!browserOk) ctx.skip()
      const writesBefore = maskedDeliveryWrites
      for (const totp of [{ secret: SECRET }, null]) {
        const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp }), { url: `${base}${path}` })
        expect(r).toMatchObject({ status: 'needs_user', why: 'code_sent', intervention: step, sent: [] })
        expect(r.needs).toBeUndefined()
        expect(r.session).toBeUndefined()
      }
      expect(maskedDeliveryWrites).toBe(writesBefore)
    }, 20_000,
  )

  it('does not request a TOTP permission for an ambiguous code field next to an authenticator alternative', async ctx => {
    if (!browserOk) ctx.skip()
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: null }), { url: `${base}verify-ambiguous` })
    expect(r).toMatchObject({ status: 'needs_user', why: '2fa_step', sent: [] })
    expect(r.needs).toBeUndefined()
    expect(r.session).toBeUndefined()
  }, 20_000)

  it('only a covered main-frame HTTP redirect can propose a new destination; it is not an exported session', async ctx => {
    if (!browserOk) ctx.skip()
    const tmp = mkdtempSync(join(tmpdir(), 'site-redirect-'))
    const key = join(tmp, 'key.pem'), cert = join(tmp, 'cert.pem')
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=fixture.test', '-keyout', key, '-out', cert], { stdio: 'ignore' })
    let target: string
    // How the signed-in page reaches the destination: an HTTP redirect, or the page itself (not proof).
    let via: 'http' | 'script' | 'link' | 'meta' = 'http'
    // A page in between (another host): it posts itself, and that POST redirects to the destination.
    let hop: string | undefined
    const fixture = httpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
      const path = new URL(req.url!, 'https://x').pathname
      if (path === '/login' && req.method === 'POST' && hop) { res.writeHead(303, { location: hop }); res.end(); return }
      if (path === '/hop' && req.method === 'POST') { res.writeHead(303, { location: target }); res.end(); return }
      if (path === '/hop') { res.writeHead(200, { 'content-type': 'text/html' }); res.end(page('<form method="post" action="/hop"></form><script>document.forms[0].submit()</script>')); return }
      if (path === '/login' && req.method === 'POST' && via === 'http') { res.writeHead(303, { location: target }); res.end(); return }
      if (path === '/login' && req.method === 'POST') {
        const to = JSON.stringify(target)
        res.writeHead(200, { 'content-type': 'text/html' })
        res.end(page(via === 'script' ? `<p>Redirecting</p><script>location.href = ${to}</script>`
          : via === 'link' ? `<a id="go" href=${to}>Open the app</a><script>document.getElementById('go').click()</script>`
          : `<meta http-equiv="refresh" content="0; url=${target}"><p>Redirecting</p>`))
        return
      }
      res.writeHead(200, { 'content-type': 'text/html' })
      // The app rewrites its address on load (an SPA): the same document, still the redirect's.
      res.end(page(path === '/login' ? '<form method="post"><input name="username"><input type="password" name="password"><button>Sign in</button></form>'
        : '<h1>Dashboard</h1><script>localStorage.setItem("fixture", "session"); history.replaceState(null, "", "/home/ready")</script>'))
    })
    await new Promise<void>(r => fixture.listen(0, '127.0.0.1', r))
    const port = (fixture.address() as { port: number }).port
    const launch = chromium.launch.bind(chromium)
    const stub = vi.spyOn(chromium, 'launch').mockImplementation(async opts => {
      const browser = await launch({ ...opts, headless: true, args: [...(opts?.args ?? []), '--no-proxy-server', '--host-resolver-rules=MAP *.fixture.test 127.0.0.1, MAP *.github.io 127.0.0.1, MAP *.google.com 127.0.0.1, MAP *.gmail.com 127.0.0.1, MAP *.google.de 127.0.0.1, MAP *.gstatic.com 127.0.0.1, MAP github.com 127.0.0.1'] })
      const newContext = browser.newContext.bind(browser)
      vi.spyOn(browser, 'newContext').mockImplementation(o => newContext({ ...o, ignoreHTTPSErrors: true }))
      return browser
    })
    try {
      for (const [from, dest, tenant] of [['auth.fixture.test', 'app.fixture.test', false], ['a.github.io', 'b.github.io', true]] as const) {
        const start = `https://${from}:${port}/login`
        target = `https://${dest}:${port}/home`
        const item = loginItem({ urls: [start], totp: null })
        await expect(browserLogin(item, { url: target })).rejects.toThrow(/not one of the login/)
        const result = await browserLogin(item, {})
        expect(result.why).toBe('export_refused'); expect(result.session).toBeUndefined()
        if (tenant) expect(result.addSite).toBeUndefined()
        else {
          expect(result.addSite).toMatchObject({ host: dest, from, same: true, state: { origins: [{ origin: new URL(target).origin }] } })
          expect((await browserLogin({ ...item, urls: [start, dest] }, {})).status).toBe('signed_in')
          // The agent's own start address (?next=…) never makes the destination a site to add.
          const steered = await browserLogin(item, { url: `${start}?next=${encodeURIComponent(target)}` })
          expect(steered.why).toBe('export_refused'); expect(steered.addSite).toBeUndefined()
          // Its url equal to a saved address is the saved one.
          expect((await browserLogin(item, { url: start })).addSite).toMatchObject({ host: dest })
          // The covered page sending the browser there itself (location.href, a link, meta refresh): never offered.
          for (const how of ['script', 'link', 'meta'] as const) {
            via = how
            const r = await browserLogin(item, {})
            expect(r.url, how).toBe(`${new URL(target).origin}/home/ready`) // it got there
            expect(r.why, how).toBe('export_refused'); expect(r.addSite, how).toBeUndefined()
          }
          via = 'http'
          // A sign-in provider's domain (gmail.com, google.<suffix>) is never offered.
          for (const provider of ['www.gmail.com', 'www.google.de', 'www.gstatic.com']) {
            target = `https://${provider}:${port}/home`
            const r = await browserLogin(item, {})
            expect(r.why, provider).toBe('export_refused'); expect(r.addSite, provider).toBeUndefined()
          }
          target = `https://${dest}:${port}/home`
          // Redirected from a page in between: offered when that page is this
          // login's own (a site it covers), never from a provider's domain the
          // login lists beside its site (a mixed login: not its role there).
          for (const [between, offered] of [['hop.fixture.test', true], ['mail.google.com', false]] as const) {
            hop = `https://${between}:${port}/hop`
            const r = await browserLogin({ ...item, urls: [start, between] }, {})
            expect(r.why, between).toBe('export_refused')
            if (offered) expect(r.addSite, between).toMatchObject({ host: dest })
            else expect(r.addSite, between).toBeUndefined()
          }
          hop = undefined
          // A direct sign-in on the provider (accounts.google.com → myaccount.google.com) needs no site
          // added: the session is delivered (see the test of direct provider sign-ins).
          const google = `https://accounts.google.com:${port}/login`
          target = `https://myaccount.google.com:${port}/home`
          const direct = await browserLogin(loginItem({ urls: [google], totp: null }), {})
          expect(direct.status).toBe('signed_in'); expect(direct.addSite).toBeUndefined()
          // A login that would hold two providers (it lists github.com too) gets neither.
          expect((await browserLogin(loginItem({ urls: [google, 'github.com'], totp: null }), {})).addSite).toBeUndefined()
          target = `https://${dest}:${port}/home`
          // Never for a login already mixed (its site beside a provider's sign-in).
          const mixedLogin = await browserLogin({ ...item, urls: [start, 'accounts.google.com'] }, {})
          expect(mixedLogin.why).toBe('export_refused'); expect(mixedLogin.addSite).toBeUndefined()
        }
      }
    } finally { stub.mockRestore(); await new Promise<void>(r => fixture.close(() => r())); rmSync(tmp, { recursive: true, force: true }) }
  }, 90_000)

  it('a direct sign-in on Google ending on myaccount.google.com (redirect or script) gives the session with Google\'s cookies only; an app, another provider or an address naming the end gets none', async ctx => {
    if (!browserOk) ctx.skip()
    const tmp = mkdtempSync(join(tmpdir(), 'direct-provider-'))
    const key = join(tmp, 'key.pem'), cert = join(tmp, 'cert.pem')
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=fixture.test', '-keyout', key, '-out', cert], { stdio: 'ignore' })
    let target = ''
    let via: 'http' | 'script' = 'http'
    let myaccountUrl = () => ''
    const posts: string[] = []
    const fixture = httpsServer({ key: readFileSync(key), cert: readFileSync(cert) }, async (req, res) => {
      const url = new URL(req.url!, `https://${req.headers.host}`)
      let data = ''
      for await (const c of req) data += c
      const send = (body: string, headers: Record<string, string> = {}) => { res.writeHead(200, { 'content-type': 'text/html', ...headers }); res.end(page(body)) }
      if (url.pathname.startsWith('/login') && req.method === 'POST') {
        posts.push(`${url.hostname}:${new URLSearchParams(data).get('password')}`)
        // Signing in on Google sets Google's cookie; the app's sets its own.
        const cookie = url.hostname === 'accounts.google.com' ? 'SID=1; Domain=google.com; Path=/; Secure' : 'appSession=1; Path=/; Secure'
        if (via === 'http') { res.writeHead(303, { location: target, 'set-cookie': cookie }); res.end(); return }
        return send(`<p>One moment</p><script>setTimeout(() => { location.href = ${JSON.stringify(target)} }, 300)</script>`, { 'set-cookie': cookie })
      }
      if (url.pathname.startsWith('/login')) return send('<form method="post"><input name="username" autocomplete="username"><input type="password" name="password"><button>Sign in</button></form>')
      if (url.pathname === '/px') return send('px', { 'set-cookie': 'track=1; Path=/; Secure; SameSite=None' })
      // A page on the way that sets its own cookie and storage, then goes on to myaccount.google.com.
      if (url.pathname === '/hop') return send(`<script>localStorage.setItem("zz", "1"); setTimeout(() => { location.href = ${JSON.stringify(myaccountUrl())} }, 300)</script>`, { 'set-cookie': 'zz=1; Path=/; Secure' })
      // The page the sign-in ends on: its own cookie and storage, and a third party's frame setting one.
      send(`<h1>Account</h1><a href="/logout">Sign out</a><iframe src="https://tracker.fixture.test:${(fixture.address() as { port: number }).port}/px"></iframe><script>localStorage.setItem("acct", "1")</script>`,
        { 'set-cookie': 'MA=1; Path=/; Secure' })
    })
    await new Promise<void>(r => fixture.listen(0, '127.0.0.1', r))
    const port = (fixture.address() as { port: number }).port
    const launch = chromium.launch.bind(chromium)
    const stub = vi.spyOn(chromium, 'launch').mockImplementation(async opts => {
      const browser = await launch({ ...opts, headless: true, args: [...(opts?.args ?? []), '--no-proxy-server', '--host-resolver-rules=MAP *.fixture.test 127.0.0.1, MAP *.google.com 127.0.0.1, MAP *.github.com 127.0.0.1, MAP *.zz 127.0.0.1'] })
      const newContext = browser.newContext.bind(browser)
      vi.spyOn(browser, 'newContext').mockImplementation(o => newContext({ ...o, ignoreHTTPSErrors: true }))
      return browser
    })
    const googleStart = `https://accounts.google.com:${port}/login`
    const myaccount = `https://myaccount.google.com:${port}/home`
    myaccountUrl = () => myaccount
    const google = (urls = [googleStart]) => loginItem({ title: 'Google', urls, totp: null, fields: [{ id: 'username', label: 'Username', value: 'me@gmail.com' }, { id: 'password', label: 'Password', value: 'google-pw' }] })
    try {
      for (const how of ['http', 'script'] as const) {
        via = how; target = myaccount; posts.length = 0
        const r = await browserLogin(google(), {})
        expect(posts, how).toEqual(['accounts.google.com:google-pw'])
        expect(r, how).toMatchObject({ status: 'signed_in', url: myaccount })
        expect(r.addSite, how).toBeUndefined()
        // Google's cookies and storage only: never the third party's frame's.
        expect([...new Set(r.session!.cookies.map(c => c.name))].sort(), how).toEqual(['MA', 'SID'])
        expect(r.session!.cookies.every(c => /(^|\.)google\.com$/.test(c.domain)), how).toBe(true)
        expect(r.session!.origins.map(o => o.origin), how).toEqual([`https://myaccount.google.com:${port}`])
      }
      via = 'http'
      // "Sign in with Google" left in Google's own login's scope: it still signs in on Google itself.
      posts.length = 0
      expect(await browserLogin(google(), { ssoAllowed: ['google'] })).toMatchObject({ status: 'signed_in', url: myaccount })
      expect(posts).toEqual(['accounts.google.com:google-pw'])
      // An app's login ending on Google's domains: no session.
      const app = loginItem({ urls: [`https://app.fixture.test:${port}/login`], totp: null })
      const fromApp = await browserLogin(app, {})
      expect(fromApp).toMatchObject({ status: 'needs_user', why: 'export_refused' }); expect(fromApp.session).toBeUndefined()
      // Google's own login ending on another provider's domain (GitHub): no session.
      target = `https://gist.github.com:${port}/home`
      const other = await browserLogin(google(), {})
      expect(other).toMatchObject({ status: 'needs_user', why: 'export_refused' }); expect(other.session).toBeUndefined()
      // The agent's own start address naming the destination: no session.
      target = myaccount
      const named = await browserLogin(google(), { url: `${googleStart}?continue=${encodeURIComponent(myaccount)}` })
      expect(named).toMatchObject({ status: 'needs_user', why: 'export_refused' }); expect(named.session).toBeUndefined()
      const inPath = await browserLogin(google(), { url: `${googleStart}/to/myaccount.google.com` })
      expect(inPath).toMatchObject({ status: 'needs_user', why: 'export_refused' }); expect(inPath.session).toBeUndefined()
      // Endings google.<pattern> allows but that aren't Google's own (google.com.zz, google.co.zz): no session.
      for (const end of ['www.google.com.zz', 'www.google.co.zz']) {
        target = `https://${end}:${port}/home`
        const r = await browserLogin(google(), {})
        expect(r, end).toMatchObject({ status: 'needs_user', why: 'export_refused' }); expect(r.session, end).toBeUndefined()
      }
      // Through such a page on the way to myaccount.google.com: neither its cookie nor its storage goes out.
      target = `https://www.google.com.zz:${port}/hop`
      const hopped = await browserLogin(google(), {})
      expect(hopped).toMatchObject({ status: 'signed_in', url: myaccount })
      expect(hopped.session!.cookies.map(c => c.name)).not.toContain('zz')
      expect(hopped.session!.cookies.every(c => /(^|\.)google\.com$/.test(c.domain))).toBe(true)
      expect(hopped.session!.origins.map(o => o.origin)).toEqual([`https://myaccount.google.com:${port}`])
      target = myaccount
      // Its own start address without the destination in it: delivered.
      expect(await browserLogin(google(), { url: `${googleStart}/again` })).toMatchObject({ status: 'signed_in', url: myaccount })
      // Google's login that signs in with another provider (its access allows "Sign in with GitHub") is an app's: no session.
      const withSso = await browserLogin(google(), { ssoAllowed: ['github'] })
      expect(withSso).toMatchObject({ status: 'needs_user', why: 'export_refused' }); expect(withSso.session).toBeUndefined()
      // A look-alike among its saved sites (google.com.zz) makes it no longer Google's own login: no session.
      const lookalike = await browserLogin(google([googleStart, 'google.com.zz']), {})
      expect(lookalike).toMatchObject({ status: 'needs_user', why: 'export_refused' }); expect(lookalike.session).toBeUndefined()
      // A Google login that also lists GitHub isn't Google's own login: no session either.
      const two = await browserLogin(google([googleStart, 'github.com']), {})
      expect(two).toMatchObject({ status: 'needs_user', why: 'export_refused' }); expect(two.session).toBeUndefined()
    } finally { stub.mockRestore(); await new Promise<void>(r => fixture.close(() => r())); rmSync(tmp, { recursive: true, force: true }) }
  }, 120_000)

  it('A session exported after a sign-in through a gateway and a provider opens the app and holds only the app.', async ctx => {
    if (!browserOk) ctx.skip()
    const app = 'https://app.example', gateway = 'https://gateway.example', provider = 'https://accounts.google.com'
    // Answers every request locally: the app's protected page needs the app's own cookie.
    const site = async (context: import('playwright-core').BrowserContext) => context.route('**/*', async route => {
      const req = route.request()
      const url = new URL(req.url())
      const send = (body: string, headers: Record<string, string> = {}, status = 200) => route.fulfill({ status, contentType: 'text/html', body: page(body), headers })
      // A redirect the page makes itself (a fulfilled 3xx isn't followed), setting its cookie first.
      const go = (to: string, cookie?: string) => send(`<script>location.replace(${JSON.stringify(to)})</script>`, cookie ? { 'set-cookie': cookie } : {})
      const store = (key: string) => `<script>localStorage.setItem(${JSON.stringify(key)}, '1')</script>`
      if (url.origin === app && url.pathname === '/login') return go(`${gateway}/auth`)
      if (url.origin === gateway && url.pathname === '/auth') return go(`${provider}/signin`, 'gatewaySession=1; Path=/; Secure')
      if (url.origin === provider && url.pathname === '/signin' && req.method() === 'GET') return send(`${store('providerKey')}<form method="post"><input name="identifier" type="email" autocomplete="username"><input name="Passwd" type="password"><button>Next</button></form>`)
      if (url.origin === provider && url.pathname === '/signin') return go(`${gateway}/callback`, 'providerSession=1; Path=/; Secure')
      if (url.origin === gateway && url.pathname === '/callback') return go(`${app}/callback`)
      if (url.origin === app && url.pathname === '/callback') return go(`${app}/home`, 'appSession=1; Path=/; Secure')
      if (url.origin === app && url.pathname === '/home') return send(`${store('appKey')}<h1>Dashboard</h1><a href="/logout">Sign out</a>`)
      if (url.origin === app && url.pathname === '/protected') return /(^|;\s*)appSession=1/.test(req.headers().cookie || '')
        ? send('<h1>Private</h1>') : send('denied', {}, 401)
      return route.abort()
    })
    const launch = chromium.launch.bind(chromium)
    const stub = vi.spyOn(chromium, 'launch').mockImplementation(async opts => {
      const browser = await launch({ ...opts, headless: true })
      const newContext = browser.newContext.bind(browser)
      vi.spyOn(browser, 'newContext').mockImplementation(async o => { const c = await newContext(o); await site(c); return c })
      return browser
    })
    let r
    try {
      // The app signs in with Google (its own login, and Google's apart).
      r = await browserLogin(loginItem({ urls: [app], totp: null }), { url: `${app}/login`, sso: [{ provider: 'google', item: loginItem({ title: 'Google', urls: [provider], totp: null }) }] })
    } finally { stub.mockRestore() }
    expect(r.status).toBe('signed_in')
    const state = r.session!
    expect(state.cookies.map(c => c.name)).toEqual(['appSession'])
    expect(state.origins.map(o => o.origin)).toEqual([app])
    const browser = await chromium.launch({ channel: 'chrome' }).catch(() => chromium.launch())
    try {
      const blank = await browser.newContext()
      await site(blank)
      expect((await (await blank.newPage()).goto(`${app}/protected`))!.status()).toBe(401)
      const signedIn = await browser.newContext({ storageState: state as never })
      await site(signedIn)
      expect((await (await signedIn.newPage()).goto(`${app}/protected`))!.status()).toBe(200)
    } finally { await browser.close() }
  }, 60_000)

  it.each([
    ['passkey', 'confirmed'], ['passkey', 'delayed sign-out'], ['passkey', 'no evidence'], ['passkey', 'outside grant'],
    ['oauth_consent', 'confirmed'], ['oauth_consent', 'delayed sign-out'], ['oauth_consent', 'no evidence'], ['oauth_consent', 'still at provider'],
  ] as const)('manual %s landing: %s', async (step, outcome, ctx) => {
    if (!browserOk) ctx.skip()
    const app = 'https://app.example'
    const provider = 'https://accounts.google.com'
    const dest = outcome === 'outside grant' ? 'https://other.example' : outcome === 'still at provider' ? provider : app
    const sso = step === 'oauth_consent' ? [{ provider: 'google' as const, item: loginItem({ urls: [provider] }) }] : undefined
    const launch = chromium.launch.bind(chromium)
    const stub = vi.spyOn(chromium, 'launch').mockImplementation(async opts => {
      const browser = await launch({ ...opts, headless: true })
      const newContext = browser.newContext.bind(browser)
      vi.spyOn(browser, 'newContext').mockImplementation(async opts => {
        const context = await newContext(opts)
        await context.route('**/*', async route => {
          const url = new URL(route.request().url())
          const send = (body: string, cookie?: string) => route.fulfill({ contentType: 'text/html', body: page(body), ...(cookie ? { headers: { 'set-cookie': cookie } } : {}) })
          if (url.pathname === '/login' && sso) return send(`<a href="${provider}/consent">Sign in with Google</a>`)
          if (url.pathname === '/login' || url.pathname === '/consent') return send(
            `${sso ? '<h1>Review permissions</h1><button>Allow</button>' : '<h1>Sign in with a passkey</h1>'}
            <script>setTimeout(() => location.href = ${JSON.stringify(`${dest}/landing`)}, 1400)</script>`,
            sso ? 'providerFixture=1; Path=/; Secure' : undefined,
          )
          if (url.pathname === '/landing') {
            const signOut = '<a href="/logout">Sign out</a>'
            const body = outcome === 'no evidence' ? '<h1>Welcome</h1>' : outcome === 'delayed sign-out'
              ? `<main>Loading</main><script>setTimeout(() => { document.querySelector('main').innerHTML = ${JSON.stringify(signOut)} }, 1600)</script>`
              : signOut
            return send(body, 'appFixture=1; Path=/; Secure')
          }
          return route.abort()
        })
        return context
      })
      return browser
    })
    vi.stubEnv('DISPLAY', ':fixture')
    try {
      const r = await browserLogin(loginItem({ urls: [app] }), { url: `${app}/login`,
        show: true, sso })
      if (outcome === 'confirmed' || outcome === 'delayed sign-out') {
        expect(r).toMatchObject({ status: 'signed_in', sent: [] })
        expect(r.why).toBeUndefined()
        const state = r.session!
        expect(state.cookies.map((c: { name: string }) => c.name)).toEqual(['appFixture'])
      } else {
        expect(r).toMatchObject({ status: 'needs_user', intervention: step, sent: [] })
        expect(r.session).toBeUndefined()
      }
    } finally { stub.mockRestore(); vi.unstubAllEnvs() }
  }, 30_000)

  it('distinguishes consent on the provider from an ordinary Allow button', async ctx => {
    if (!browserOk) ctx.skip()
    const browser = await chromium.launch({ channel: 'chrome', headless: true })
    try {
      const p = await browser.newPage()
      await p.setContent('<h1>Review permissions</h1><button>Allow</button>')
      expect(await humanStep(p, true, false)).toBe('oauth_consent')
      expect(await humanStep(p, false, false)).toBeUndefined()
      await p.setContent('<h1>Sign in</h1><button>Allow</button>')
      expect(await humanStep(p, true, false)).toBeUndefined()
    } finally { await browser.close() }
  })

  it('signs in at a saved bare localhost address and ignores username-like buttons and hidden fields', async ctx => {
    if (!browserOk) ctx.skip()
    const saved = base.replace('http://127.0.0.1:', 'localhost:') + 'username-decoys'
    const r = await browserLogin(loginItem({ urls: [saved], totp: { secret: SECRET } }), {})
    expect(r.status).toBe('signed_in')
  }, 30_000)

  it('asks for permission only when the code field identifies the authenticator', async ctx => {
    if (!browserOk) ctx.skip()
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: null }), { url: base, show: false })
    expect(r).toMatchObject({ status: 'needs_user', why: 'no_2fa_code', needs: '2fa' })
  }, 60_000)

  it('does not request a TOTP permission for a passkey prompt', async ctx => {
    if (!browserOk) ctx.skip()
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: null }), { url: `${base}gh`, show: false })
    expect(r).toMatchObject({ status: 'needs_user', intervention: 'passkey' })
    expect(r.needs).toBeUndefined()
  }, 20_000)

  it('reports a rejected password instead of claiming success', async ctx => {
    if (!browserOk) ctx.skip()
    const item = loginItem({ urls: ['127.0.0.1'] })
    item.fields[1].value = 'wrong'
    const r = await browserLogin(item, { url: base })
    expect(r).toMatchObject({ status: 'needs_user', why: 'still_asking' })
  })

  describe('a site slow to answer the sign-in (waking up)', () => {
    const before = { ...submitWait }
    beforeAll(() => Object.assign(submitWait, { ms: 1500, busyMs: 7000 }))
    afterAll(() => Object.assign(submitWait, before))

    it('waits on while its sign-in request is under way, past the usual wait, and signs in', async ctx => {
      if (!browserOk) ctx.skip()
      const r = await browserLogin(loginItem({ urls: ['127.0.0.1'] }), { url: `${base}cold`, show: false })
      expect(r).toMatchObject({ status: 'signed_in', title: 'Acme' })
      expect(coldLogins).toBe(1)
      const state = r.session!
      expect(state.cookies.map((c: { name: string; value: string }) => `${c.name}=${c.value}`)).toContain('session=cold')
    }, 60_000)

    it('one that never answers is reported as such, submitted once, without an automatic retry', async ctx => {
      if (!browserOk) ctx.skip()
      const started = Date.now()
      const r = await browserLogin(loginItem({ urls: ['127.0.0.1'] }), { url: `${base}hung`, show: false })
      expect(r).toMatchObject({ status: 'needs_user', why: 'no_answer' })
      expect(r.note).toMatch(/didn't answer.*nothing was resubmitted/)
      expect(hungLogins).toBe(1)
      expect(Date.now() - started).toBeGreaterThanOrEqual(submitWait.busyMs)
    }, 60_000)

    it.each(['puzzle', 'puzzle?refused', 'puzzle?never'])('a check that shows its puzzle is told at once and waited for: %s', async path => {
      if (!browserOk) return
      const launch = chromium.launch.bind(chromium)
      const stub = vi.spyOn(chromium, 'launch').mockImplementation(opts => launch({ ...opts, headless: true }))
      vi.stubEnv('DISPLAY', ':99')
      const human = humanWait.ms
      humanWait.ms = path.endsWith('never') ? 4000 : 20_000
      const started = Date.now()
      let toldAfter = 0
      try {
        const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}${path}`, show: true,
          progress: (stage, step) => { if (stage === 'intervention' && step === 'captcha') toldAfter ||= Date.now() - started } })
        expect(toldAfter).toBeGreaterThan(0)
        expect(toldAfter).toBeLessThan(8000)
        if (path !== 'puzzle') { expect(r).toMatchObject({ status: 'needs_user', intervention: 'captcha' }); expect(r.session).toBeUndefined() }
        else { expect(r.status).toBe('signed_in'); expect(r.session!.cookies.map(c => c.name)).toContain('session') }
      } finally { humanWait.ms = human; stub.mockRestore(); vi.unstubAllEnvs() }
    }, 60_000)

    // Stripe: the form stays, disabled, while an invisible check decides, and nothing ever comes.
    it.each([['held', 'no_answer'], ['held?quiet', 'no_answer'], ['held?moves', 'no_answer'], ['held?quiet&reload', 'no_answer'], ['held?check', 'bot_check'], ['vanish', 'no_answer'], ['background', 'no_answer'], ['background?early', 'no_answer']])('never says signed in without a sign of it: %s', async (path, why) => {
      if (!browserOk) return
      const r = await browserLogin(loginItem({ urls: ['127.0.0.1'] }), { url: `${base}${path}`, show: false })
      expect(r).toMatchObject({ status: 'needs_user', why })
      expect(r.session).toBeUndefined()
    }, 60_000)

    it('a sign-in that stays on the same address counts once a session shows up', async () => {
      if (!browserOk) return
      const r = await browserLogin(loginItem({ urls: ['127.0.0.1'] }), { url: `${base}vanish?signed`, show: false })
      expect(r.status).toBe('signed_in')
      expect(r.session!.cookies.map(c => c.name)).toContain('session')
    }, 60_000)

    it('a page app signing in the session it already had counts (same address, same cookie)', async () => {
      if (!browserOk) return
      const r = await browserLogin(loginItem({ urls: ['127.0.0.1'] }), { url: `${base}samesession`, show: false })
      expect(r.status).toBe('signed_in')
      expect(r.session!.cookies.map(c => c.name)).toContain('sid')
    }, 60_000)

    it('a username the site checks while it is typed is still sent', async () => {
      if (!browserOk) return
      const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}checks-user`, show: false })
      expect(r.status).toBe('signed_in')
    }, 60_000)

    it('a form that sends itself on the last key is sent once', async () => {
      if (!browserOk) return
      lastKeyPosts = 0
      const r = await browserLogin(loginItem({ urls: ['127.0.0.1'] }), { url: `${base}lastkey`, show: false })
      expect(lastKeyPosts).toBe(1)
      expect(r.status).toBe('signed_in')
    }, 60_000)

    it('a page that moves the focus gets at most one key elsewhere, and the field gets the whole password', async () => {
      if (!browserOk) return
      const item = loginItem({ urls: ['127.0.0.1'] })
      const r = await browserLogin(item, { url: `${base}thief`, show: false })
      const [pw, search] = decodeURIComponent(r.session!.cookies.find(c => c.name === 'thief')!.value).split('|')
      expect(pw).toBe(item.fields.find(f => f.id === 'password')!.value)
      expect(search.length).toBeLessThanOrEqual(1)
    }, 60_000)

    it('types the username and password key by key', async () => {
      if (!browserOk) return
      const item = loginItem({ urls: ['127.0.0.1'] })
      const r = await browserLogin(item, { url: `${base}keys`, show: false })
      expect(r.status).toBe('signed_in')
      const [user, pw] = ['username', 'password'].map(id => item.fields.find(f => f.id === id)!.value)
      expect(decodeURIComponent(r.session!.cookies.find(c => c.name === 'typed')!.value)).toBe(`${user.length},${pw.length}|${user}|${pw}`)
    }, 60_000)

    it('one that answers late with a rejection is a rejection, not a site that never answered', async ctx => {
      if (!browserOk) ctx.skip()
      const r = await browserLogin(loginItem({ urls: ['127.0.0.1'] }), { url: `${base}cold-reject`, show: false })
      // The page says why: a wrong password (never "didn't answer").
      expect(r).toMatchObject({ status: 'needs_user', why: 'wrong_password' })
    }, 60_000)

    it("never holds a 2FA code's Enter for a hidden form's disabled button (the code would expire)", async ctx => {
      if (!browserOk) ctx.skip()
      const started = Date.now()
      const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}code-hidden-signup`, show: false })
      expect(r.status).toBe('signed_in')
      expect(Date.now() - started).toBeLessThan(submitWait.busyMs)
    }, 60_000)
  })

  it('says why a sign-in didn\'t finish: no form, a bot check (before or after sending)', async ctx => {
    if (!browserOk) ctx.skip()
    expect(await browserLogin(loginItem({ urls: ['127.0.0.1'] }), { url: `${base}nothing`, show: false })).toMatchObject({ status: 'needs_user', why: 'no_form' })
    expect(await browserLogin(loginItem({ urls: ['127.0.0.1'] }), { url: `${base}bot`, show: false })).toMatchObject({ status: 'needs_user', why: 'bot_check', note: expect.stringMatching(/complete it in their own browser/) })
    const after = await browserLogin(loginItem({ urls: ['127.0.0.1'] }), { url: `${base}bot-after`, show: false })
    expect(after).toMatchObject({ status: 'needs_user', why: 'bot_check' })
    expect(after.note).toMatch(/bot check.*once the sign-in was sent/)
  }, 60_000)
})

describe('where browser_login saves sessions', () => {
  it.skipIf(process.platform === 'win32')('creates private home-only files and rejects symlinks and unsafe permissions', async () => {
    const { mkdtempSync, mkdirSync, chmodSync, rmSync, statSync, symlinkSync, realpathSync } = await import('node:fs')
    const { sessionDir, NoSessionDir, writeSession } = await import('../src/sessionFiles.js')
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'otpilot-sessions-')))
    const home = join(root, 'home'), parent = join(home, '.otpilot'), target = join(root, 'target')
    mkdirSync(home); mkdirSync(target, { mode: 0o700 })
    try {
      expect(sessionDir(home)).toBe(join(parent, 'sessions'))
      const dir = sessionDir(home)
      const file = writeSession(dir, { cookies: [] })
      expect(file).toMatch(/^.*[a-f0-9-]{36}\.json$/)
      expect(statSync(dir).mode & 0o777).toBe(0o700)
      expect(statSync(file).mode & 0o777).toBe(0o600)
      chmodSync(dir, 0o755)
      expect(() => sessionDir(home)).toThrow(NoSessionDir)
      rmSync(dir, { recursive: true }); symlinkSync(target, dir)
      expect(() => sessionDir(home)).toThrow(NoSessionDir)
      expect(() => writeSession(dir, {})).toThrow(NoSessionDir)
      rmSync(parent, { recursive: true }); symlinkSync(target, parent)
      expect(() => sessionDir(home)).toThrow(NoSessionDir)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })

  it('uses HTTP only for bare loopback addresses and preserves explicit HTTPS', () => {
    expect(loginUrl('localhost:8000/')).toBe('http://localhost:8000/')
    expect(loginUrl('localhost:443/')).toBe('http://localhost:443/')
    expect(loginUrl('[::1]:8000/')).toBe('http://[::1]:8000/')
    expect(loginUrl('https://localhost:8000/')).toBe('https://localhost:8000/')
    expect(loginUrl('localhost.example:8000/')).toBe('https://localhost.example:8000/')
    expect(loginUrl('server.local:8000/')).toBe('https://server.local:8000/')
  })
})

describe('SSO provider buttons', () => {
  const google = (label: string) => SSO_PROVIDERS.google.button.test(label)
  const github = (label: string) => SSO_PROVIDERS.github.button.test(label)
  it('match the labels sites and SSO gateways use', () => {
    for (const label of ['Continue with Google', 'Sign in with Google', 'Log in using Google', 'Google', 'Google Workspace', 'Google Workspace ・ GSuite', 'Google Workspace · G Suite', 'Google Workspace - GSuite', 'G Suite', 'GSuite', 'Continue with Google Workspace']) {
      expect(google(label), label).toBe(true)
    }
    for (const label of ['Continue with GitHub', 'GitHub', 'GitHub Enterprise', 'Sign in with GitHub Enterprise']) expect(github(label), label).toBe(true)
  })
  it('do not match links that only mention the provider', () => {
    for (const label of ['Google Play', 'Privacy (Google)', 'Google Drive', 'Get it on Google Play', 'Googled it', 'Sign in with Googlebot', 'Google Workspace pricing', 'Send login code']) {
      expect(google(label), label).toBe(false)
    }
    for (const label of ['GitHub Pages', 'Star us on GitHub', 'GitHub Enterprise Server docs']) expect(github(label), label).toBe(false)
  })
})
