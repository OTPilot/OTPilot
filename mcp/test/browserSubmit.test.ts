import { createServer, type Server } from 'node:http'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { bodyHoldsCode, browserLogin, fillHooks, humanWait, submitWait } from '../src/browser.js'
import { browserAvailable } from './browserProbe.js'
import { loginItem } from './helpers.js'

// How many times a sign-in or a 2FA code reaches the server: each fixture page
// counts what it receives, so a second send is seen.
const SECRET = 'JBSWY3DPEHPK3PXP'
const browserOk = await browserAvailable()
let server: Server
let base = ''
/** What each fixture received, by its name. */
const got: Record<string, string[]> = {}
const record = (name: string, value = '') => { (got[name] ||= []).push(value) }

const HOME = '<h1>Dashboard</h1><a href="/logout">Sign out</a>'
// The app shown in place (no navigation: a page leaving just as the field is looked at is another matter).
const SHOW_APP = `<script>function showApp() { document.querySelectorAll('form, h1, #w, #host').forEach(e => { e.hidden = true }); document.body.insertAdjacentHTML('beforeend', '<a href="/logout">Sign out</a>') }</script>`
const form = (action: string, button: string) => `<form method="post" action="${action}"><input type="email" name="email" autocomplete="username"><input type="password" name="pw">${button}</form>`
const block = 'const t = Date.now(); while (Date.now() - t < 3500) {}'
// A sign-in sent by the button's click handler (fetch), which then holds the page's thread.
const holds = (name: string, extra = '') => `${form('/never', '<button type="button" id="b">Sign in</button>')}
  <script>b.addEventListener('click', () => { fetch('/sent/${name}', { method: 'POST' }).then(() => { showApp() }); ${extra} ${block} })</script>`
const moving = '<style>@keyframes m { from { margin-left: 0 } to { margin-left: 200px } } #b { animation: m .2s linear infinite alternate }</style>'

const onSix = (js: string) => `<script>code.addEventListener('input', () => { if (code.value.length !== 6) return; ${js} })</script>`
const codeForm = (button = '<button>Verify</button>', attrs = '') =>
  `<h1>Two-factor authentication</h1><form method="post" action="/code" ${attrs}><input name="code" id="code" autocomplete="one-time-code">${button}</form>${onSix("new Image().src = '/sent/typed'")}`
// The page sends the code itself on the sixth digit, and shows the app a while after the answer.
const sendsItself = (body: string, url = `'/sent/code'`) => onSix(`fetch(${url}, { method: 'POST', body: ${body} }).then(r => r.text()).then(() => setTimeout(() => { showApp() }, 3500))`)

const six = `<h1>Two-factor authentication</h1><form method="post" action="/code">${[0, 1, 2, 3, 4, 5].map(i => `<input maxlength="1" inputmode="numeric" name="d${i}"${i === 0 ? ' autocomplete="one-time-code"' : ''}>`).join('')}<button>Verify</button></form>
  <script>const all = [...document.querySelectorAll('[maxlength="1"]')]; all.forEach((b, i) => b.addEventListener('input', () => { all[i + 1]?.focus()
    if (all.map(x => x.value).join('').length !== 6) return; new Image().src = '/sent/typed'
    fetch('/sent/own', { method: 'POST', body: new URLSearchParams(all.map(x => [x.name, x.value])) }) }))</script>`
const rejected = (send: string) => `${codeForm()}${onSix(send)}`
const post = (body: string, query = '') => `fetch('/sent/own${query}', { method: 'POST', body: ${body} })`
// The site's own statistics, sent on the last digit and answered at once. A made-up token.
const stats = (body: string) => `${codeForm()}${onSix(`fetch('/sent/stats', { method: 'POST', body: ${body} })`)}`
const SLASHED = 'abcd/EFGHijkl/mnop/QRSTuvwxyz/abcd'
const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJkZW1vLXZpc2l0b3IiLCJzY29wZSI6InN0YXRzIn0.Zm9yLXRlc3RzLW9ubHktbm90LWEtc2VjcmV0'
// Another site's address for this same server.
const ELSEWHERE = `'http://localhost:' + location.port + '/sent/telemetry'`

const digit = (i: number) => `<div><div><div><div><input maxlength="1" inputmode="numeric" name="d${i}"${i === 0 ? ' autocomplete="one-time-code"' : ''}></div></div></div></div>`
const boxes = (between = '') => `<h1>Two-factor authentication</h1><div id="w" oninput="if (event.target.name === 'd0') new Image().src = '/sent/first-box'">${[0, 1, 2, 3, 4, 5].map(i => (i === 1 ? between : '') + digit(i)).join('')}</div>
  <script>const all = [...document.querySelectorAll('[maxlength="1"]')]; all.forEach((b, i) => b.addEventListener('input', () => { all[i + 1]?.focus()
    const v = all.map(x => x.value).join(''); if (v.length === 6) fetch('/sent/boxes', { method: 'POST', body: v }).then(() => { showApp() }) }))</script>`

// The code field replaced by the page as it's typed into.
const redrawn = (when: string, keep: boolean) => `${codeForm()}
  <script>let done = false; document.forms[0].addEventListener('input', e => { const old = e.target; if (!(${when})) return; done = true
    const n = old.cloneNode(); n.value = ${keep ? 'old.value' : "''"}; old.replaceWith(n); if (document.activeElement === document.body) n.focus() })</script>`

const shadow = `<div id="host"></div><script>const root = host.attachShadow({ mode: 'open' })
  root.innerHTML = '<form><input type="email" name="email" autocomplete="username"><input type="password" name="pw"><button type="button">Sign in</button></form>'
  root.querySelector('button').addEventListener('click', e => fetch('/sent/shadow', { method: 'POST', body: String(e.isTrusted) }).then(() => { showApp() }))</script>`
// The same with the sign-up image submit and the "Sign in" button inside a shadow root.
const shadowImage = `<div id="host"></div><script>const root = host.attachShadow({ mode: 'open' })
  root.innerHTML = '<form method="post" action="/sent/shadow-image"><input type="email" name="email" autocomplete="username"><input type="password" name="pw"><input type="image" alt="" formaction="/register" style="width:24px;height:24px"><button>Sign in</button></form>'
  root.addEventListener('input', () => fetch('/sent/shadow-typed', { method: 'POST' }))
  new Image().src = '/sent/shadow-shown'</script>`

const PAGES: Record<string, string> = {
  home: HOME,
  'block-click': holds('block-click'),
  'block-gone': holds('block-gone', 'b.remove();'),
  'block-native': `${form('/sent/block-native', '<button>Sign in</button>')}<script>document.querySelector('button').addEventListener('click', () => { ${block} })</script>`,
  // Never steady: Playwright's click never goes out.
  moving: `${moving}${form('/sent/moving', '<button id="b">Sign in</button>')}`,
  'moving-disabled': `${moving}${form('/sent/moving-disabled', '<button id="b">Sign in</button>')}
    <script>document.forms[0].pw.addEventListener('input', () => { if (document.forms[0].pw.value === 'hunter2-secret') setTimeout(() => { b.disabled = true }, 700) })</script>`,
  'code-longpoll': `${codeForm()}<script>fetch('/hang')</script>`,
  'code-newpoll': `${codeForm()}${onSix("fetch('/hang')")}`,
  'code-telemetry': `${codeForm()}${onSix("fetch('/slow-telemetry', { method: 'POST', body: 'event=typed' })")}`,
  'code-auto-slow': `${codeForm()}${onSix("document.querySelector('button').disabled = true; fetch('/sent/code?slow', { method: 'POST', body: new URLSearchParams({ code: code.value }) }).then(() => { showApp() })")}`,
  'code-auto-fast': `${codeForm()}${sendsItself('new URLSearchParams({ code: code.value })')}`,
  'code-auto-digits': `${codeForm()}${sendsItself("JSON.stringify({ digits: code.value.split('') })")}`,
  'code-auto-url': `${codeForm()}${sendsItself("''", "'/sent/code?otp=' + code.value")}`,
  'code-disabled-while': `${codeForm()}${onSix("const b = document.querySelector('button'); b.disabled = true; setTimeout(() => { b.disabled = false }, 3500)")}`,
  'code-disabled': `${codeForm()}${onSix("document.querySelector('button').disabled = true")}`,
  'code-busy-elsewhere': `<aside aria-busy="true">Loading news</aside><form><button disabled>Subscribe</button></form>${codeForm()}`,
  'code-busy-while': `${codeForm()}${onSix("document.forms[0].setAttribute('aria-busy', 'true'); setTimeout(() => document.forms[0].removeAttribute('aria-busy'), 3500)")}`,
  // No button: sent by Enter.
  'code-enter-busy': `${codeForm('', 'aria-busy="true"')}`,
  'code-enter-busy-while': `${codeForm('')}${onSix("document.forms[0].setAttribute('aria-busy', 'true'); setTimeout(() => document.forms[0].removeAttribute('aria-busy'), 3500)")}`,
  'own-boxes': six,
  'own-json': rejected(post("JSON.stringify(Object.fromEntries([...code.value].map((d, i) => ['digit' + (i + 1), d])))")),
  'own-dashes': rejected(post("'otp=' + code.value.slice(0, 3) + '-' + code.value.slice(3)")),
  'own-multipart': rejected(`const data = new FormData(); [...code.value].forEach((d, i) => data.append('d' + i, d)); ${post('data')}`),
  'own-binary': rejected(post("new Uint8Array([0, 159, 146, 150, 7, 1, 255, 3])", '?slow')),
  'own-cipher': rejected(post("JSON.stringify({ payload: 'q7Rk2mZp9XvL4tBn8cJdY1sWf6hGaE3u' })", '?slow')),
  'own-empty': rejected("fetch('/sent/own?slow', { method: 'POST' })"),
  // Standard base64 (with `/`), with no digit in it: encrypted, for all OTPilot can tell.
  'own-slash': rejected(post("JSON.stringify({ p: '" + SLASHED + "' })", '?slow')),
  'own-get-cipher': rejected(`fetch('/sent/own?slow&p=${encodeURIComponent(SLASHED)}')`),
  'own-get-digits': rejected("fetch('/sent/own?slow&' + new URLSearchParams([...code.value].map((d, i) => ['d' + i, d])))"),
  'stats-get': `${codeForm()}${onSix(`fetch('/sent/stats?token=${JWT}')`)}`,
  // Busy past the moment after typing, and a request with a token sent meanwhile.
  'stats-late-get': `${codeForm()}${onSix(`document.forms[0].setAttribute('aria-busy', 'true'); setTimeout(() => fetch('/sent/stats?slow&token=${JWT}'), 2800); setTimeout(() => document.forms[0].removeAttribute('aria-busy'), 3200)`)}`,
  // The page polls the same address all along (each answer slow: one is always waiting).
  'code-shortpoll': `${codeForm()}<script>const poll = () => fetch('/slow-telemetry?n=' + Date.now()); poll(); setInterval(poll, 1000)</script>`,
  'stats-token': stats(`JSON.stringify({ event: 'typed', token: '${JWT}' })`),
  'stats-numbers': stats("JSON.stringify({ samples: Array.from({ length: 400 }, (_, i) => 1234567890 + i * 98765) })"),
  'stats-binary': stats("new Uint8Array([0, 159, 146, 150])"),
  // Checked first (slowly, by GET), then sent a moment after the answer.
  'own-after-check': rejected(`fetch('/slow-telemetry').then(() => setTimeout(() => ${post("new Uint8Array([0, 159, 146, 150])")}, 600))`),
  'own-after-busy': rejected(`document.forms[0].setAttribute('aria-busy', 'true'); setTimeout(() => { document.forms[0].removeAttribute('aria-busy'); setTimeout(() => ${post("new Uint8Array([0, 159, 146, 150])")}, 600) }, 3000)`),
  'code-elsewhere': `${codeForm()}<script>fetch('/hang')</script>${onSix(`fetch(${ELSEWHERE}, { method: 'POST', mode: 'no-cors', body: JSON.stringify({ keys: [...code.value], at: 1712345678901 }) })`)}`,
  'code-other-disabled': codeForm('<button type="button" disabled>Trust this device</button><button>Verify</button>'),
  // More than is typed key by key: emptying the field turns the form into a sign-up.
  'long-flip': `${form('/sent/long', '<button>Sign in</button>')}
    <script>const pw = document.forms[0].pw; pw.addEventListener('focus', () => { document.forms[0].action = '/register'; new Image().src = '/sent/flipped' }); pw.addEventListener('input', () => { if (pw.value) new Image().src = '/sent/long-typed' })</script>`,
  // The code step, the code the site emailed, and one that asks to check the inbox and then moves on by itself.
  'race-totp': `<h1>Two-factor authentication</h1>${codeForm()}`,
  'race-emailed': `<h1>Check your email</h1><p>We sent a code to ana@acme.io.</p><form method="post" action="/sent/emailed"><input name="code" autocomplete="one-time-code"><button>Verify</button></form>
    <script>document.querySelector('input').addEventListener('input', () => { new Image().src = '/sent/emailed-typed' })</script>`,
  'boxes-deep': boxes(),
  // Another field between the boxes: not one code widget, so nothing past the first box.
  'boxes-apart': boxes('<input type="text" name="nickname">'),
  'redraw-first': redrawn('!done', false),
  'redraw-every': redrawn('true', true),
  'redraw-password': `${form('/sent/redraw-password', '<button>Sign in</button>')}
    <script>document.forms[0].pw.addEventListener('input', function again(e) { const old = e.target; const n = old.cloneNode(); n.value = old.value; n.addEventListener('input', again); old.replaceWith(n); n.focus() })</script>`,
  shadow,
  'shadow-image': shadowImage,
}

beforeAll(async () => {
  humanWait.ms = 2000
  // A page left busy on purpose isn't waited for a whole minute.
  submitWait.ms = 8000
  submitWait.busyMs = 10_000
  server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://x')
    let data = ''
    for await (const c of req) data += c
    const html = (b: string, headers: Record<string, string> = {}) => { res.writeHead(200, { 'content-type': 'text/html', ...headers }); res.end(`<!doctype html><html><head><title>Acme</title></head><body>${b}</body></html>`) }
    const name = url.pathname.slice(1)
    if (name === 'hang') return // never answered
    if (name === 'slow-telemetry') { await new Promise(r => setTimeout(r, 3500)); res.writeHead(204); return res.end() }
    // The password step before a code page.
    if (name === 'pass') {
      if (req.method === 'POST') { res.writeHead(303, { location: `/${url.searchParams.get('to')}` }); return res.end() }
      return html(`<form method="post" action="/pass?to=${url.searchParams.get('to')}"><input type="password" name="pw"><button>Sign in</button></form>`)
    }
    if (name === 'code' && req.method === 'POST') { record('code', data); return html(HOME, { 'set-cookie': 'session=ok; Path=/' }) }
    if (name.startsWith('sent/')) {
      record(name.slice(5), data || url.search)
      if (url.searchParams.has('slow')) await new Promise(r => setTimeout(r, 3000))
      return html(HOME, { 'set-cookie': 'session=ok; Path=/' })
    }
    if (name === 'home') return html(HOME, { 'set-cookie': 'session=ok; Path=/' })
    if (Object.hasOwn(PAGES, name)) return html(`${SHOW_APP}${PAGES[name]}`)
    res.writeHead(404); res.end()
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}/`
})
afterAll(() => { server.closeAllConnections(); server.close() })
beforeEach(() => { for (const k of Object.keys(got)) delete got[k] })

const signIn = (path: string, totp = false) => browserLogin(loginItem({ urls: ['127.0.0.1'], totp: totp ? { secret: SECRET } : null }), { url: `${base}${path}`, show: false })
const code = (page: string) => signIn(`pass?to=${page}`, true)
// Time for a second send to arrive, when there is one.
const sends = async (name: string) => { await new Promise(r => setTimeout(r, 300)); return got[name] || [] }

describe.skipIf(!browserOk)('a sign-in is sent once', () => {
  it.each(['block-click', 'block-gone', 'block-native'])('a click that holds the page more than 2 s is not repeated: %s', async page => {
    expect((await signIn(page)).status).toBe('signed_in')
    expect(await sends(page)).toHaveLength(1)
  })

  it('a click that never goes out is made once on the control itself', async () => {
    expect((await signIn('moving')).status).toBe('signed_in')
    expect(await sends('moving')).toHaveLength(1)
  })

  it('a control disabled while its click could not go out is not activated', async () => {
    expect((await signIn('moving-disabled')).status).toBe('needs_user')
    expect(await sends('moving-disabled')).toHaveLength(0)
  })

  it('writes nothing more once a long password\'s form turns into a sign-up', async () => {
    const item = loginItem({ urls: ['127.0.0.1'], totp: null })
    item.fields[1].value = 'x'.repeat(200)
    expect(await browserLogin(item, { url: `${base}long-flip`, show: false })).toMatchObject({ status: 'needs_user', why: 'site_error', note: expect.stringMatching(/form changed/) })
    expect(await sends('flipped')).not.toHaveLength(0)
    expect(await sends('long-typed')).toHaveLength(0)
    expect(await sends('long')).toHaveLength(0)
  })

  it('clicks a button in a shadow root for real', async () => {
    expect((await signIn('shadow')).status).toBe('signed_in')
    expect(await sends('shadow')).toEqual(['true'])
  })

  it('sees a sign-up image submit inside a shadow root', async () => {
    expect(await signIn('shadow-image')).toMatchObject({ status: 'needs_user', why: 'no_form' })
    expect(await sends('shadow-shown')).not.toHaveLength(0)
    expect(await sends('shadow-typed')).toHaveLength(0)
    expect(await sends('shadow-image')).toHaveLength(0)
  })
})

describe.skipIf(!browserOk)('a typed 2FA code is sent, once', () => {
  it.each(['code-longpoll', 'code-telemetry', 'code-disabled-while', 'code-busy-elsewhere', 'code-busy-while', 'code-enter-busy-while', 'code-elsewhere', 'code-other-disabled', 'code-shortpoll'])('sent despite what else the page does: %s', async page => {
    expect((await code(page)).status).toBe('signed_in')
    expect(await sends('code')).toHaveLength(1)
  })

  it.each(['code-auto-slow', 'code-auto-fast', 'code-auto-digits', 'code-auto-url'])('a code the page sends itself is not sent again: %s', async page => {
    expect((await code(page)).status).toBe('signed_in')
    expect([...await sends('code')]).toHaveLength(1)
  })

  it.each(['code-newpoll', 'code-disabled', 'code-enter-busy'])('gives up without sending while the page stays busy: %s', async page => {
    expect(await code(page)).toMatchObject({ status: 'needs_user', why: 'no_answer' })
    expect(await sends('typed')).not.toHaveLength(0)
    expect(await sends('code')).toHaveLength(0)
  })

  it.each(['own-boxes', 'own-json', 'own-dashes', 'own-multipart', 'own-binary', 'own-cipher', 'own-empty', 'own-after-check', 'own-after-busy', 'own-slash', 'own-get-cipher', 'own-get-digits'])('never sends again what the page may have sent: %s', async page => {
    expect(await code(page)).toMatchObject({ status: 'needs_user' })
    expect(await sends('typed')).not.toHaveLength(0)
    expect(await sends('own')).toHaveLength(1)
    expect(await sends('code')).toHaveLength(0)
  })

  it.each(['stats-token', 'stats-numbers', 'stats-binary', 'stats-get', 'stats-late-get'])('the site\'s own answered statistics don\'t keep the code back: %s', async page => {
    expect((await code(page)).status).toBe('signed_in')
    expect(await sends('stats')).toHaveLength(1)
    expect(await sends('code')).toHaveLength(1)
  })

  it('types every box of a deeply nested code widget without a form', async () => {
    expect((await code('boxes-deep')).status).toBe('signed_in')
    expect(await sends('boxes')).toEqual([expect.stringMatching(/^\d{6}$/)])
  })

  it('stays out of boxes that are not one widget', async () => {
    expect(await code('boxes-apart')).toMatchObject({ status: 'needs_user', why: 'site_error', note: expect.stringMatching(/form changed/) })
    expect(await sends('first-box')).not.toHaveLength(0)
    expect(await sends('boxes')).toHaveLength(0)
  })

  it('a password field the page draws again on every key still gets it, sent once', async () => {
    expect((await signIn('redraw-password')).status).toBe('signed_in')
    expect(await sends('redraw-password')).toEqual(['email=ops%40acme.io&pw=hunter2-secret'])
  })

  it.each(['redraw-first', 'redraw-every'])('a field the page draws again while typing still gets the code once: %s', async page => {
    expect((await code(page)).status).toBe('signed_in')
    expect(await sends('code')).toEqual([expect.stringMatching(/^code=\d{6}$/)])
  })
})

// The page changes just as OTPilot is about to identify the code field.
describe.skipIf(!browserOk)('a field that changes while it is being identified', () => {
  // Takes the field away and, past the time OTPilot waits for it, brings `next`.
  const change = (every: boolean, next: string) => {
    let done = 0
    fillHooks.beforeIdentify = async page => {
      if (!page.url().endsWith('/race-totp') || (done++ && !every)) return
      await page.evaluate(next => {
        const form = document.forms[0]
        form.remove()
        setTimeout(() => { if (next) location.href = next; else document.body.append(form) }, 1500)
      }, next)
    }
    return () => done
  }
  afterEach(() => { delete fillHooks.beforeIdentify; delete fillHooks.beforeRead; delete fillHooks.beforeCode })

  it('is looked at again, and the code goes in once', async () => {
    const seen = change(false, '')
    expect((await code('race-totp')).status).toBe('signed_in')
    expect(seen()).toBeGreaterThan(1)
    expect(await sends('code')).toHaveLength(1)
  })

  it('never gets the 2FA code once it turns out to be an emailed one', async () => {
    const seen = change(false, '/race-emailed')
    const r = await code('race-totp')
    expect(r).toMatchObject({ status: 'needs_user', why: 'code_sent' })
    expect(seen()).toBeGreaterThan(0)
    expect(await sends('typed')).toHaveLength(0)
    expect(await sends('emailed')).toHaveLength(0)
    expect(await sends('code')).toHaveLength(0)
  })

  // The page leaves for an emailed code while OTPilot reads what it asks, or right before it types.
  const leave = (hook: 'beforeRead' | 'beforeCode', fail: boolean) => {
    let done = 0
    fillHooks[hook] = async page => {
      if (!page.url().endsWith('/race-totp') || done++) return
      await page.goto(`${base}race-emailed`)
      if (fail) throw new Error('Execution context was destroyed')
    }
    return () => done
  }

  it.each([['beforeRead', true], ['beforeCode', false]] as const)('keeps the 2FA code out of the emailed code\'s field: the page left %s', async (hook, fail) => {
    const seen = leave(hook, fail)
    expect(await code('race-totp')).toMatchObject({ status: 'needs_user', why: 'code_sent' })
    expect(seen()).toBeGreaterThan(0)
    expect(await sends('emailed-typed')).toHaveLength(0)
    expect(await sends('emailed')).toHaveLength(0)
  })

  it('stops when the sign-in is cancelled while the page is looked at again', async () => {
    const cancel = new AbortController()
    let seen = 0
    fillHooks.beforeIdentify = async page => {
      if (!page.url().endsWith('/race-totp')) return
      await page.evaluate(() => document.forms[0].remove())
      if (!seen++) setTimeout(() => cancel.abort(), 1500)
    }
    const r = await browserLogin(loginItem({ urls: ['127.0.0.1'], totp: { secret: SECRET } }), { url: `${base}pass?to=race-totp`, show: false, signal: cancel.signal })
    expect(r).toMatchObject({ status: 'needs_user', cancelled: true })
    expect(seen).toBeGreaterThan(0)
    expect(await sends('code')).toHaveLength(0)
  })

  it('is an error only when it still can\'t be identified', async () => {
    const seen = change(true, '')
    await expect(code('race-totp')).rejects.toThrow('changed before OTPilot could identify it')
    expect(seen()).toBeGreaterThan(2)
    expect(await sends('code')).toHaveLength(0)
  })
})

describe('what a request body says about the code', () => {
  const jwt = JWT
  const multipart = [4, 8, 2, 9, 1, 3].map((d, i) => `--b\r\nContent-Disposition: form-data; name="d${i}"\r\n\r\n${d}\r\n`).join('') + '--b--\r\n'
  it.each([
    ['the code as it is', 'code=482913', 'sent'],
    ['apart', 'otp=482-913', 'sent'],
    ['one per field', 'd0=4&d1=8&d2=2&d3=9&d4=1&d5=3', 'sent'],
    ['one per JSON key', '{"digit1":"4","digit2":"8","digit3":"2","digit4":"9","digit5":"1","digit6":"3"}', 'sent'],
    ['a list', '{"d":["4","8","2","9","1","3"]}', 'sent'],
    ['multipart', multipart, 'sent'],
    ['standard base64, no digit', '{"p":"abcd/EFGHijkl/mnop/QRSTuvwxyz/abcd"}', 'maybe'],
    ['the same, its slashes escaped', '{"p":"abcd\\/EFGHijkl\\/mnop\\/QRSTuvwxyz\\/abcd"}', 'maybe'],
    ['the same in a form field', 'p=abcd%2FEFGHijkl%2Fmnop%2FQRSTuvwxyz%2Fabcd', 'maybe'],
    ['a token', `{"token":"${jwt}"}`, 'maybe'],
    ['hex', `{"h":"${'ab0f'.repeat(10)}"}`, 'maybe'],
    ['the digits in order among numbers', '{"a":14,"b":88,"c":2,"d":9,"e":1,"f":3}', 'maybe'],
    ['plain words', '{"event":"typed"}', 'no'],
    ['a UUID and a time', '{"id":"123e4567-e89b-12d3-a456-426614174000","ok":true}', 'no'],
    ['other digits', 'page=7&n=100', 'no'],
  ] as const)('%s', (_name, body, want) => {
    expect(bodyHoldsCode(Buffer.from(body), '482913')).toBe(want)
  })

  it('can\'t rule out what there is no reading', () => {
    expect(bodyHoldsCode(null, '482913')).toBe('maybe')
    expect(bodyHoldsCode(Buffer.from([0, 159, 146, 150]), '482913')).toBe('maybe')
  })
})
