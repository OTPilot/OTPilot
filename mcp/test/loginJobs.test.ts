// browser_login as a job: a long sign-in reaches the agent through
// check_browser_login, a session is saved only for a live check, and a
// sign-in nobody follows ends without saving anything. Fake clock, the MCP
// over InMemoryTransport, and a stand-in browser (the real one is in
// cancellation.test.ts).
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Api, ApiError } from '../src/api.js'
import type { LoginResult } from '../src/browser.js'
import { generateKeyPair } from '../src/ecies.js'
import { fromThisProcess, jobTimes, LoginJobs, PROCESS_MARK } from '../src/loginJobs.js'
import { buildServer, SAVE_ATTEMPTS, shutdownServer, whenIdle } from '../src/server.js'
import { agentSessionDir, retireSession, writeSessionAtomic } from '../src/sessionStore.js'
import { saveError, type SaveCode } from '../src/sessionFiles.js'
import { grantRow, loginItem, openFrom } from './helpers.js'

/** Makes preparing the answer fail (a formatting error), for one test. */
const redactFails = vi.hoisted(() => ({ on: false, /** Runs once, the next time the answer is prepared. */ once: undefined as undefined | (() => void) }))
vi.mock('../src/redact.js', async real => {
  const mod = await real<typeof import('../src/redact.js')>()
  return { ...mod, redact: (text: string, secrets: string[]) => {
    if (redactFails.on) throw new URIError('URI malformed')
    const once = redactFails.once
    redactFails.once = undefined
    once?.()
    return mod.redact(text, secrets)
  } }
})

type Reply = { status?: number; body: unknown } | undefined
/** An Api answered by an async handler, so a call can be held open. */
class HeldApi extends Api {
  calls: string[] = []
  constructor(private handler: (method: string, path: string, body: any, signal?: AbortSignal) => Promise<Reply> | Reply) { super('http://fake') }
  async call<T>(method: string, path: string, body?: unknown, _timeoutMs?: number, signal?: AbortSignal): Promise<{ status: number; body: T }> {
    this.calls.push(`${method} ${path}`)
    const r = await this.handler(method, path, body, signal)
    if (!r) throw new ApiError(404, { error: 'not found' })
    if ((r.status ?? 200) >= 400) throw new ApiError(r.status!, r.body)
    return { status: r.status ?? 200, body: r.body as T }
  }
}

type Run = { finish(r?: Partial<LoginResult>): void; closed: boolean; title: string; progress?: (stage: any, step?: any) => void }

const SESSION = { cookies: [{ name: 'session', value: 'signed-in', domain: 'app.example', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' as const }], origins: [] }

let homes: string[] = []
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }) })
afterEach(() => {
  vi.useRealTimers()
  for (const h of homes) rmSync(h, { recursive: true, force: true })
  homes = []
})

type SetupOpts = {
  revisionAtExport?: number
  siteAtExport?: string
  /** What the label adds once the site is added (an extension that writes hasPassword republishing an older label). */
  labelAtExport?: object
  /** The grant's scope / the item's title once the site is added (another access). */
  scopeAtExport?: object
  titleAtExport?: string
  revokedAtExport?: boolean
  expiredAtExport?: boolean
  /** The grant's expiry, as the check before saving lists it. */
  expiresAtExport?: () => string
  /** Each access check before saving waits for this (per attempt). */
  holdGrants?: () => Promise<void>
  extra?: (m: string, p: string, b: any) => Reply
  /** The revision in the list before the open / in the open / in the check before saving (null: missing). */
  revisions?: { list?: number | null; open?: number | null; check?: number | null }
  /** A second login, the provider ("Sign in with Google") the first may use. */
  provider?: { revisionAtExport?: number }
  /** A password whose value can't be URL-encoded (a lone UTF-16 surrogate). */
  oddSecret?: boolean
  /** The stand-in browser takes this long to close once cancelled (ms of the fake clock). */
  closeMs?: number
  /** The login's username. */
  username?: string
  /** Finding the session folder blocks this long (ms of the fake clock moved synchronously: PowerShell on Windows). */
  slowDirMs?: number
  /** Sees every access-check request's signal before saving. */
  onCheckSignal?: (s: AbortSignal | undefined) => void
  /** Holds the n-th access check before saving (0-based) until its gate opens; the others answer at once. */
  holdCheck?: (n: number) => Promise<void> | undefined
  /** Each activity report waits for this (the browser is closed, only the report is left). */
  holdUses?: () => Promise<void>
  /** Runs right before each session write, synchronously (a blocking write: PowerShell on Windows). */
  onWrite?: () => void
}

async function setup(opts: SetupOpts = {}) {
  const home = mkdtempSync(join(tmpdir(), 'otpilot-jobs-'))
  homes.push(home)
  const agentId = 'jobs-test'
  const dir = agentSessionDir(agentId, home)
  const keys = await generateKeyPair()
  const item = loginItem({ title: 'Acme', urls: ['app.example'], totp: undefined,
    ...(opts.oddSecret ? { fields: [{ id: 'username', label: 'Username', value: 'ops@acme.io' }, { id: 'password', label: 'Password', value: 'pw-\uD800-odd' }] } : {}),
    ...(opts.username ? { fields: [{ id: 'username', label: 'Username', value: opts.username }, { id: 'password', label: 'Password', value: 'hunter2-secret' }] } : {}) })
  const other = loginItem({ title: 'Other', urls: ['other.example'], totp: undefined })
  const google = loginItem({ title: 'Google', urls: ['accounts.google.com'], totp: undefined })
  const withRev = (r: any, v: number | null | undefined) => {
    const out = { ...r }
    if (v === null) delete out.revision
    else if (v !== undefined) out.revision = v
    return out
  }
  const row = await grantRow(item, keys.publicKey, { revision: 7, scope: { kind: 'login', ...(opts.provider ? { sso: ['google'] } : {}) } })
  const amended = opts.siteAtExport ? await grantRow({ ...item, title: opts.titleAtExport ?? item.title, urls: [...item.urls, opts.siteAtExport] }, keys.publicKey, { scope: opts.scopeAtExport ?? row.scope, revision: 8, label: opts.labelAtExport }) : undefined
  const otherRow = await grantRow(other, keys.publicKey, { revision: 3 })
  const googleRow = opts.provider ? await grantRow(google, keys.publicKey, { revision: 11 }) : null
  const rows = () => [row, otherRow, ...(googleRow ? [googleRow] : [])]
  const opens: any[] = []
  const uses: any[] = []
  const events: any[] = []
  let exporting = false
  let exportChecks = 0
  const api = new HeldApi(async (m, p, b, signal) => {
    if (p === '/agent/grants') {
      if (!exporting) return { body: { grants: [withRev(row, opts.revisions?.list), otherRow, ...(googleRow ? [googleRow] : [])] } }
      exportChecks++
      opts.onCheckSignal?.(signal)
      await opts.holdCheck?.(exportChecks - 1)
      await opts.holdGrants?.()
      if (opts.revokedAtExport) return { body: { grants: [] } }
      const app = withRev({ ...(amended ?? row), revision: opts.revisionAtExport ?? amended?.revision ?? row.revision, ...(opts.expiredAtExport ? { expires_at: new Date(Date.now() - 1_000).toISOString() } : {}), ...(opts.expiresAtExport ? { expires_at: opts.expiresAtExport() } : {}) }, opts.revisions?.check)
      const prov = googleRow ? [{ ...googleRow, revision: opts.provider?.revisionAtExport ?? googleRow.revision }] : []
      return { body: { grants: [app, otherRow, ...prov] } }
    }
    if (m === 'POST' && p === '/agent/grants/open') {
      opens.push(b); exporting = true
      const r = openFrom(rows(), b) as { status?: number; body: any }
      if (!r.status) r.body.grants = r.body.grants.map((g: any) => g.item_id === row.item_id ? withRev(g, opts.revisions?.open) : g)
      return r
    }
    if (m === 'POST' && p === '/agent/uses') { await opts.holdUses?.(); uses.push(b); return { body: {} } }
    if (m === 'POST' && p === '/agent/client') return { body: {} }
    if (m === 'POST' && p === '/agent/events') { events.push(b); return { body: {} } }
    return opts.extra?.(m, p, b)
  })
  const runs: Run[] = []
  const recovery: (() => Promise<string | null>)[] = []
  const signIn = (signed: { title: string }, o: { signal?: AbortSignal; npmRecovery?: () => Promise<string | null>; sso?: { provider: string }[]; progress?: (stage: any, step?: any) => void }) => new Promise<LoginResult>(resolve => {
    if (o.npmRecovery) recovery.push(o.npmRecovery)
    const run: Run = {
      closed: false,
      title: signed.title,
      progress: o.progress,
      finish: (r = {}) => { run.closed = true; resolve({ status: 'signed_in', url: 'https://app.example/', title: 'Acme', session: SESSION, ...r } as LoginResult) },
    }
    runs.push(run)
    o.signal?.addEventListener('abort', () => {
      const close = () => { run.closed = true; resolve({ status: 'needs_user', url: '', title: '', cancelled: true }) }
      if (opts.closeMs) setTimeout(close, opts.closeMs)
      else close()
    }, { once: true })
  })
  const server = buildServer({ api, creds: { apiUrl: '', agentId, name: 'Claude', token: 't', publicKey: keys.publicKey, privateJwk: keys.privateJwk }, sessionHome: home, signIn: signIn as any,
    ...(opts.onWrite ? { writeSession: (d: string, st: unknown) => { opts.onWrite!(); return writeSessionAtomic(d, st) } } : {}),
    ...(opts.slowDirMs ? { sessionDir: (id: string, h?: string) => { vi.setSystemTime(Date.now() + opts.slowDirMs!); return agentSessionDir(id, h) } } : {}) })
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test', version: '1' })
  await Promise.all([server.connect(a), client.connect(b)])
  const call = (name: string, args: object, signal?: AbortSignal) =>
    // A new sign-in lists the grants as they are before it, not as the last save saw them.
    (name === 'browser_login' && (exporting = false), client.callTool({ name, arguments: args }, undefined, { signal, timeout: 60 * 60_000 })) as Promise<{ isError?: boolean; content: { text: string }[]; structuredContent?: any }>
  const files = () => readdirSync(dir).filter(n => n.endsWith('.json') || n.endsWith('.staging'))
  /** Lets the server run what's ready (no clock change), crypto included (it runs off the event loop). */
  const flush = async () => {
    for (let i = 0; i < 50; i++) {
      await vi.advanceTimersByTimeAsync(0)
      await new Promise(r => setImmediate(r))
    }
  }
  /** Waits (without moving the clock) until `ok()`: the server's crypto runs off the event loop, at its own pace. */
  const until = async (ok: () => boolean, what: string) => {
    const deadline = performance.now() + 20_000
    while (!ok()) {
      if (performance.now() > deadline) throw new Error(`timed out waiting: ${what}`)
      await flush()
    }
  }
  /** Until the stand-in browser was started `n` times. */
  const started = (n = 1) => until(() => runs.length >= n, `browser started ${n} time(s)`)
  /** Until `n` checks before saving reached the API. */
  const checking = (n = 1) => until(() => exportChecks >= n, `${n} access check(s) before saving`)
  return { server, client, call, files, runs, opens, uses, events, api, item, other, flush, until, started, checking, recovery, dir, checks: () => exportChecks }
}

/** A hold on the access check before saving: each call to `hold` waits until `release`. */
function gate() {
  let release!: () => void
  let held = new Promise<void>(r => { release = r })
  return {
    hold: () => held,
    release: () => release(),
    /** From now on, checks go through. */
    open: () => { release(); held = Promise.resolve() },
  }
}

/** browser_login, past its 45 s: pending with a login_id. */
async function pending(t: Awaited<ReturnType<typeof setup>>) {
  const call = t.call('browser_login', { account: 'Acme' })
  await t.started(t.runs.length + 1)
  await vi.advanceTimersByTimeAsync(jobTimes.answerMs)
  const r = await call
  expect(r.structuredContent).toMatchObject({ status: 'pending', note: 'call check_browser_login' })
  expect(r.content[0].text).toMatch(/Call check_browser_login with this login_id/)
  return r.structuredContent.login_id as string
}

describe.skipIf(process.platform === 'win32')('browser_login jobs', () => {
  it('answers like before when the sign-in ends within 45 s', async () => {
    const t = await setup()
    const call = t.call('browser_login', { account: 'Acme' })
    await t.started()
    await vi.advanceTimersByTimeAsync(10_000)
    t.runs[0].finish()
    const r = await call
    expect(r.isError).toBeFalsy()
    expect(r.content[0].text).toMatch(/^Signed in to the website\.\nSession: /)
    expect(r.structuredContent).toMatchObject({ status: 'signed_in', storage_state: expect.stringMatching(/\.json$/), expires_at: expect.any(String) })
    expect(t.files()).toHaveLength(1)
    expect(t.uses).toEqual([{ item_id: t.item.id, action: 'browser_login', detail: 'app.example' }])
  })

  it('before saving, sweeps another agent\'s expired session too', async () => {
    const t = await setup()
    const call = t.call('browser_login', { account: 'Acme' })
    await t.started()
    // Put there once the sign-in is under way: only the save's sweep can reach it.
    const old = join(agentSessionDir('earlier', join(t.dir, '..', '..', '..')), `${crypto.randomUUID()}.json`)
    writeFileSync(old, '{}', { mode: 0o600 })
    utimesSync(old, 0, 0)
    t.runs[0].finish()
    expect((await call).structuredContent).toMatchObject({ status: 'signed_in' })
    expect(existsSync(old)).toBe(false)
  })

  it('pending → check → the session path; a second check returns the same export', async () => {
    const t = await setup()
    const id = await pending(t)
    expect(t.files()).toHaveLength(0)
    const check = t.call('check_browser_login', { login_id: id })
    await t.flush()
    await vi.advanceTimersByTimeAsync(20_000)
    t.runs[0].finish()
    const first = await check
    expect(first.structuredContent).toMatchObject({ status: 'signed_in' })
    const again = await t.call('check_browser_login', { login_id: id })
    expect(again.structuredContent.storage_state).toBe(first.structuredContent.storage_state)
    expect(again.content[0].text).toBe(first.content[0].text)
    expect(t.files()).toHaveLength(1)
    expect(t.uses.filter(u => u.action === 'browser_login')).toHaveLength(1)
  })

  it('a sign-in nobody checks for 90 s expires: browser closed, no file, reported as expired', async () => {
    const t = await setup()
    const id = await pending(t)
    await vi.advanceTimersByTimeAsync(jobTimes.idleMs - 1_000)
    expect(t.runs[0].closed).toBe(false)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(t.runs[0].closed).toBe(true)
    t.runs[0].finish() // the browser finishing late changes nothing
    await whenIdle(t.server)
    expect(t.files()).toHaveLength(0)
    const r = await t.call('check_browser_login', { login_id: id })
    expect(r.structuredContent).toMatchObject({ status: 'expired', reason: 'expired' })
    expect(t.uses).toEqual([{ item_id: t.item.id, action: 'login_attempt', detail: 'app.example · the agent didn\'t check back in time' }])
  })

  it('checking keeps it alive past 90 s; it still ends at the 10-minute cap', async () => {
    const t = await setup()
    const id = await pending(t)
    let checks = 0
    for (let i = 0; i < 20; i++) {
      checks++
      const c = t.call('check_browser_login', { login_id: id })
      await t.flush()
      await vi.advanceTimersByTimeAsync(jobTimes.answerMs)
      const r = await c
      if (r.structuredContent.status !== 'pending') {
        expect(r.structuredContent).toMatchObject({ status: 'expired' })
        break
      }
    }
    expect(checks).toBeGreaterThan(Math.ceil(jobTimes.idleMs / jobTimes.answerMs)) // alive well past 90 s
    expect(checks).toBeLessThanOrEqual(Math.ceil(jobTimes.capMs / jobTimes.answerMs)) // never past the cap
    expect(t.runs[0].closed).toBe(true)
    expect(t.files()).toHaveLength(0)
  })

  it('browser_login cancelled before it answers pending: the sign-in stops, unreported', async () => {
    const t = await setup()
    const abort = new AbortController()
    const call = t.call('browser_login', { account: 'Acme' }, abort.signal).catch(e => e)
    await t.started()
    await vi.advanceTimersByTimeAsync(5_000)
    abort.abort()
    await call
    await t.flush()
    expect(t.runs[0].closed).toBe(true)
    await whenIdle(t.server)
    expect(t.files()).toHaveLength(0)
    expect(t.uses).toEqual([])
    // Not left running: a new sign-in may start.
    const next = t.call('browser_login', { account: 'Acme' })
    await t.started(2)
    t.runs[1].finish()
    expect((await next).structuredContent).toMatchObject({ status: 'signed_in' })
  })

  it('a check cancelled after pending doesn\'t stop the sign-in', async () => {
    const t = await setup()
    const id = await pending(t)
    const abort = new AbortController()
    const c = t.call('check_browser_login', { login_id: id }, abort.signal).catch(e => e)
    await t.flush()
    await vi.advanceTimersByTimeAsync(5_000)
    abort.abort()
    await c
    await t.flush()
    expect(t.runs[0].closed).toBe(false)
    t.runs[0].finish()
    await t.flush()
    expect(t.files()).toHaveLength(0) // ready, but nobody's check is live: not saved yet
    const r = await t.call('check_browser_login', { login_id: id })
    expect(r.structuredContent).toMatchObject({ status: 'signed_in' })
    expect(t.files()).toHaveLength(1)
  })

  it('race: cancel against ready (before a check, and while a check saves)', async () => {
    const t = await setup()
    const id = await pending(t)
    t.runs[0].finish()
    await t.flush()
    const c = await t.call('cancel_browser_login', { login_id: id })
    expect(c.structuredContent).toMatchObject({ status: 'cancelled' })
    expect((await t.call('check_browser_login', { login_id: id })).structuredContent).toMatchObject({ status: 'cancelled' })
    expect(t.files()).toHaveLength(0)
    expect(t.uses).toMatchObject([{ action: 'login_attempt', detail: 'app.example · cancelled before it finished' }])

    let release!: () => void
    const held = new Promise<void>(r => { release = r })
    const u = await setup({ holdGrants: () => held })
    const id2 = await pending(u)
    u.runs[0].finish()
    const check = u.call('check_browser_login', { login_id: id2 })
    await u.checking()
    expect((await u.call('cancel_browser_login', { login_id: id2 })).structuredContent).toMatchObject({ status: 'cancelled' })
    release()
    expect((await check).structuredContent).toMatchObject({ status: 'cancelled' })
    await whenIdle(u.server) // the held attempt has finished too
    expect(u.files()).toHaveLength(0)
  })

  it('race: two checks at once save one file and give both the same answer', async () => {
    let release!: () => void
    const held = new Promise<void>(r => { release = r })
    const t = await setup({ holdGrants: () => held })
    const id = await pending(t)
    t.runs[0].finish()
    const a = t.call('check_browser_login', { login_id: id })
    const b = t.call('check_browser_login', { login_id: id })
    await t.checking()
    await t.flush()
    release()
    const [ra, rb] = await Promise.all([a, b])
    expect(ra.structuredContent.status).toBe('signed_in')
    expect(rb.structuredContent.storage_state).toBe(ra.structuredContent.storage_state)
    expect(t.files()).toHaveLength(1)
    expect(t.api.calls.filter(c => c === 'GET /agent/grants')).toHaveLength(3) // before the open, and once to export
  })

  it('race: a ready result nobody collects expires at 2 min; a check before then gets it', async () => {
    const t = await setup()
    const id = await pending(t)
    t.runs[0].finish()
    await vi.advanceTimersByTimeAsync(jobTimes.readyMs - 1_000)
    expect((await t.call('check_browser_login', { login_id: id })).structuredContent).toMatchObject({ status: 'signed_in' })

    const u = await setup()
    const id2 = await pending(u)
    u.runs[0].finish()
    await vi.advanceTimersByTimeAsync(jobTimes.readyMs)
    expect((await u.call('check_browser_login', { login_id: id2 })).structuredContent).toMatchObject({ status: 'expired' })
    expect(u.files()).toHaveLength(0)
  })

  it('a ready result checked within 2 min, by a check shorter than 45 s, is saved', async () => {
    const g = gate()
    const t = await setup({ holdGrants: g.hold })
    const id = await pending(t)
    t.runs[0].finish()
    await vi.advanceTimersByTimeAsync(jobTimes.readyMs - 1_000)
    const c = t.call('check_browser_login', { login_id: id })
    await t.checking()
    await vi.advanceTimersByTimeAsync(10_000) // past the 2 minutes, well within this check's 45 s
    g.release()
    expect((await c).structuredContent).toMatchObject({ status: 'signed_in' })
    expect(t.files()).toHaveLength(1)
  })

  it.each(['browser_login', 'check_browser_login'] as const)('%s: the 45 s include saving; past them the call answers pending and writes nothing, the next check saves once', async tool => {
    const g = gate()
    const t = await setup({ holdGrants: g.hold })
    let first: Promise<any>
    let id: string
    if (tool === 'browser_login') {
      first = t.call('browser_login', { account: 'Acme' })
      await t.started()
      await vi.advanceTimersByTimeAsync(40_000)
      t.runs[0].finish()
    } else {
      id = await pending(t)
      first = t.call('check_browser_login', { login_id: id })
      await t.flush()
      await vi.advanceTimersByTimeAsync(40_000)
      t.runs[0].finish()
    }
    await t.checking()
    await vi.advanceTimersByTimeAsync(5_000) // this call's 45 s run out while the access check is held
    const r = await first
    expect(r.structuredContent).toMatchObject({ status: 'pending' })
    id ??= r.structuredContent.login_id
    g.release() // the held check answers after the call ended: nothing is written for it
    await t.flush()
    await whenIdle(t.server)
    expect(t.files()).toHaveLength(0)
    g.open()
    const again = await t.call('check_browser_login', { login_id: id! })
    expect(again.structuredContent).toMatchObject({ status: 'signed_in' })
    expect(t.files()).toHaveLength(1)
    const third = await t.call('check_browser_login', { login_id: id! })
    expect(third.structuredContent.storage_state).toBe(again.structuredContent.storage_state)
    expect(t.files()).toHaveLength(1)
  })

  it('a check cancelled while saving leaves another live check to save once', async () => {
    const g = gate()
    const t = await setup({ holdGrants: g.hold })
    const id = await pending(t)
    t.runs[0].finish()
    const abort = new AbortController()
    const a = t.call('check_browser_login', { login_id: id }, abort.signal).catch(e => e)
    await t.checking()
    const b = t.call('check_browser_login', { login_id: id })
    await t.flush()
    abort.abort()
    await a
    // The live check doesn't wait on the cancelled one's attempt: it checks the access itself.
    await t.checking(2)
    g.open()
    const rb = await b
    expect(rb.structuredContent).toMatchObject({ status: 'signed_in' })
    await whenIdle(t.server)
    expect(t.files()).toHaveLength(1)
  })

  it('an answer that can\'t be prepared ends the sign-in once: no file, no retry, no orphan', async () => {
    const t = await setup()
    const id = await pending(t)
    t.runs[0].finish({ note: 'The site showed a notice.' }) // a note: redacted while the answer is prepared
    await t.flush()
    redactFails.on = true
    try {
      const [a, b] = await Promise.all([
        t.call('check_browser_login', { login_id: id }),
        t.call('check_browser_login', { login_id: id }),
      ])
      expect(a.structuredContent).toMatchObject({ status: 'failed', reason: 'session_save_error' })
      expect(b.structuredContent).toEqual(a.structuredContent)
      await vi.advanceTimersByTimeAsync(10_000)
      const c = await t.call('check_browser_login', { login_id: id })
      expect(c.structuredContent).toEqual(a.structuredContent)
    } finally { redactFails.on = false }
    await whenIdle(t.server)
    expect(t.files()).toHaveLength(0)
    expect(t.checks()).toBe(1) // never tried again
  })

  it('a password that can\'t be URL-encoded (a lone surrogate) still gives the session', async () => {
    const t = await setup({ oddSecret: true })
    const call = t.call('browser_login', { account: 'Acme' })
    await t.started()
    t.runs[0].finish({ note: 'The site showed a notice.' }) // the note is redacted with that password
    const r = await call
    expect(r.structuredContent).toMatchObject({ status: 'signed_in' })
    expect(t.files()).toHaveLength(1)
  })

  it.each([
    ['revoked', { revokedAtExport: true }],
    ['edited (another revision)', { revisionAtExport: 8 }],
    ['expired', { expiredAtExport: true }],
  ] as const)('a grant %s before the export: no file, grant_changed', async (_name, opts) => {
    const t = await setup(opts)
    const call = t.call('browser_login', { account: 'Acme' })
    await t.started()
    t.runs[0].finish()
    const r = await call
    expect(r.isError).toBe(true)
    expect(r.structuredContent).toMatchObject({ status: 'failed', reason: 'grant_changed' })
    expect(t.files()).toHaveLength(0)
    expect(t.uses).toEqual([{ item_id: t.item.id, action: 'login_attempt', detail: 'app.example · the access changed during sign-in' }])
  })

  it.each([
    ['missing in the open', { revisions: { open: null } }],
    ['missing in the check before saving', { revisions: { check: null } }],
    ['missing everywhere', { revisions: { list: null, open: null, check: null } }],
  ] as const)('a grant revision %s: no file, grant_changed', async (_name, opts) => {
    const t = await setup(opts)
    const call = t.call('browser_login', { account: 'Acme' })
    await t.started()
    t.runs[0].finish()
    const r = await call
    expect(r.structuredContent).toMatchObject({ status: 'failed', reason: 'grant_changed' })
    expect(t.files()).toHaveLength(0)
  })

  it('a grant revision changed between the list and the open: no browser, grant_changed', async () => {
    const t = await setup({ revisions: { list: 7, open: 8, check: 7 } })
    const r = await t.call('browser_login', { account: 'Acme' })
    expect(r.structuredContent).toMatchObject({ status: 'failed', reason: 'grant_changed' })
    expect(t.runs).toHaveLength(0)
    expect(t.files()).toHaveLength(0)
  })

  it('a change only in the provider\'s grant ("Sign in with Google") stops the export too', async () => {
    const t = await setup({ provider: { revisionAtExport: 12 } })
    const call = t.call('browser_login', { account: 'Acme' })
    await t.started()
    t.runs[0].finish({ provider: 'google' })
    const r = await call
    expect(r.structuredContent).toMatchObject({ status: 'failed', reason: 'grant_changed' })
    expect(t.files()).toHaveLength(0)
    // The same provider unchanged: saved.
    const u = await setup({ provider: {} })
    const ok = u.call('browser_login', { account: 'Acme' })
    await u.started()
    u.runs[0].finish({ provider: 'google' })
    expect((await ok).structuredContent).toMatchObject({ status: 'signed_in' })
    expect(u.opens[0].item_ids).toHaveLength(2) // the login and its provider: one open, one use
  })

  it('opens the account once per sign-in, however many checks', async () => {
    const t = await setup()
    const id = await pending(t)
    for (let i = 0; i < 3; i++) {
      const c = t.call('check_browser_login', { login_id: id })
      await t.flush()
      await vi.advanceTimersByTimeAsync(jobTimes.answerMs)
      expect((await c).structuredContent.status).toBe('pending')
    }
    t.runs[0].finish()
    await t.call('check_browser_login', { login_id: id })
    await t.call('cancel_browser_login', { login_id: id })
    expect(t.opens).toHaveLength(1)
    expect(t.runs).toHaveLength(1)
  })

  it('one sign-in at a time per server', async () => {
    const t = await setup()
    const id = await pending(t)
    const busy = await t.call('browser_login', { account: 'Acme' })
    expect(busy.isError).toBe(true)
    expect(busy.structuredContent).toEqual({ status: 'busy', login_id: id }) // same account, its id already handed out
    const other = await t.call('browser_login', { account: 'Other' })
    expect(other.structuredContent).toEqual({ status: 'busy' }) // another account: never this sign-in's id
    expect(other.content[0].text).not.toContain(id)
    expect(t.opens).toHaveLength(1)
    t.runs[0].finish()
    await t.call('check_browser_login', { login_id: id })
    const next = t.call('browser_login', { account: 'Acme' })
    await t.started(2)
    t.runs[1].finish()
    expect((await next).structuredContent).toMatchObject({ status: 'signed_in' })
  })

  it('busy before the first answer: no login_id, and cancelling the first call stops only its own sign-in', async () => {
    const t = await setup()
    const first = new AbortController()
    const call1 = t.call('browser_login', { account: 'Acme' }, first.signal).catch(e => e)
    await t.started()
    await vi.advanceTimersByTimeAsync(5_000)
    const same = await t.call('browser_login', { account: 'Acme' })
    const other = await t.call('browser_login', { account: 'Other' })
    // Before the first call handed out its id: no id to anyone, whatever the account.
    expect(same.structuredContent).toEqual({ status: 'busy' })
    expect(other.structuredContent).toEqual({ status: 'busy' })
    first.abort()
    await call1
    await t.flush()
    expect(t.runs[0].closed).toBe(true)
    await whenIdle(t.server)
    // The other account's sign-in starts on its own, and gets its own session.
    const next = t.call('browser_login', { account: 'Other' })
    await t.started(2)
    expect(t.runs[1].title).toBe('Other')
    t.runs[1].finish()
    const r = await next
    expect(r.structuredContent).toMatchObject({ status: 'signed_in' })
    expect(t.opens.map(o => o.item_ids)).toEqual([[t.item.id], [t.other.id]])
  })

  it('keeps the slot until the browser has closed', async () => {
    const t = await setup({ closeMs: 4_000 })
    const id = await pending(t)
    await t.call('cancel_browser_login', { login_id: id })
    await t.flush()
    expect(t.runs[0].closed).toBe(false) // still closing
    const meanwhile = await t.call('browser_login', { account: 'Acme' })
    expect(meanwhile.structuredContent).toEqual({ status: 'busy' })
    expect(t.runs).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(4_000)
    await whenIdle(t.server)
    expect(t.runs[0].closed).toBe(true)
    const next = t.call('browser_login', { account: 'Acme' })
    await t.started(2)
    t.runs[1].finish()
    expect((await next).structuredContent).toMatchObject({ status: 'signed_in' })
  })

  it('the 10-minute cap holds during a held access check, even if its timer is late', async () => {
    const g = gate()
    const t = await setup({ holdGrants: g.hold })
    const id = await pending(t)
    // Kept alive by checks until just before the cap.
    for (let left = jobTimes.capMs - jobTimes.answerMs - 1_000; left > jobTimes.answerMs; left -= jobTimes.answerMs) {
      const c = t.call('check_browser_login', { login_id: id })
      await t.flush()
      await vi.advanceTimersByTimeAsync(jobTimes.answerMs)
      expect((await c).structuredContent.status).toBe('pending')
    }
    t.runs[0].finish()
    const c = t.call('check_browser_login', { login_id: id })
    await t.checking()
    // The clock passes the cap without its timer running (a stalled event
    // loop), still within this check's own 45 s.
    vi.setSystemTime(Date.now() + 20_000)
    g.open()
    const r = await c
    expect(r.structuredContent).toMatchObject({ status: 'expired' })
    await whenIdle(t.server)
    expect(t.files()).toHaveLength(0)
  })

  it('a grant that expires while the access check is under way is not used to save', async () => {
    const g = gate()
    let expiry = ''
    const t = await setup({ holdGrants: g.hold, expiresAtExport: () => expiry })
    const call = t.call('browser_login', { account: 'Acme' })
    await t.started()
    t.runs[0].finish({ note: 'The site showed a notice.' })
    await t.checking()
    expiry = new Date(Date.now() + 1_000).toISOString() // listed as still valid…
    // …and past by the time the file would be written: the clock moves while
    // the answer is prepared, after the list was read.
    redactFails.once = () => vi.setSystemTime(Date.now() + 2_000)
    g.release()
    const r = await call
    expect(r.structuredContent).toMatchObject({ status: 'failed', reason: 'grant_changed' })
    expect(t.files()).toHaveLength(0)
  })

  it('a call\'s 45 s start when it\'s received: a slow start counts, and the next check saves once', async () => {
    const t = await setup({ slowDirMs: 40_000 }) // the session folder took 40 s to check (synchronously)
    const call = t.call('browser_login', { account: 'Acme' })
    await t.started()
    await vi.advanceTimersByTimeAsync(5_000) // 45 s since the call came in
    t.runs[0].finish()
    const r = await call
    expect(r.structuredContent).toMatchObject({ status: 'pending' })
    await whenIdle(t.server)
    expect(t.files()).toHaveLength(0)
    const again = await t.call('check_browser_login', { login_id: r.structuredContent.login_id })
    expect(again.structuredContent).toMatchObject({ status: 'signed_in' })
    expect(t.files()).toHaveLength(1)
  })

  it.each(['before the result is ready', 'during the access check'] as const)('the clock past 45 s %s without the timer running: pending, no file, then one save', async when => {
    const g = gate()
    const t = await setup({ holdGrants: g.hold })
    const call = t.call('browser_login', { account: 'Acme' })
    await t.started()
    // The clock moves without the call's timer firing (a stalled event loop); the 10-minute cap is far off.
    if (when === 'before the result is ready') {
      vi.setSystemTime(Date.now() + jobTimes.answerMs + 1_000)
      g.open()
      t.runs[0].finish()
    } else {
      t.runs[0].finish()
      await t.checking()
      vi.setSystemTime(Date.now() + jobTimes.answerMs + 1_000)
      g.open()
    }
    const r = await call
    expect(r.structuredContent).toMatchObject({ status: 'pending' })
    await whenIdle(t.server)
    expect(t.files()).toHaveLength(0)
    const again = await t.call('check_browser_login', { login_id: r.structuredContent.login_id })
    expect(again.structuredContent).toMatchObject({ status: 'signed_in' })
    expect((await t.call('check_browser_login', { login_id: r.structuredContent.login_id })).structuredContent.storage_state).toBe(again.structuredContent.storage_state)
    expect(t.files()).toHaveLength(1)
  })

  it('a call without time left to write (a slow write on Windows) doesn\'t start saving; the next check does', async () => {
    const writeMs = jobTimes.writeMs
    jobTimes.writeMs = 15_000
    try {
      const t = await setup()
      const call = t.call('browser_login', { account: 'Acme' })
      await t.started()
      await vi.advanceTimersByTimeAsync(35_000) // 10 s left: less than a write may take
      t.runs[0].finish()
      const r = await call
      expect(r.structuredContent).toMatchObject({ status: 'pending' })
      expect(t.checks()).toBe(0) // not even the access check was started
      expect(t.files()).toHaveLength(0)
      const again = await t.call('check_browser_login', { login_id: r.structuredContent.login_id })
      expect(again.structuredContent).toMatchObject({ status: 'signed_in' })
      expect(t.files()).toHaveLength(1)
    } finally { jobTimes.writeMs = writeMs }
  })

  it('a one-character username (in every UUID) never hides the session path in the text', async () => {
    const t = await setup({ username: '4' })
    const id = await pending(t)
    t.runs[0].finish()
    for (const r of [await t.call('check_browser_login', { login_id: id }), await t.call('check_browser_login', { login_id: id })]) {
      const path = r.structuredContent.storage_state as string
      expect(path).toMatch(/\.json$/)
      expect(r.content[0].text).toContain(`Session: ${path}\n`)
      expect(r.content[0].text).toContain(`storageState: ${JSON.stringify(path)} })`)
      expect(r.content[0].text).not.toContain('\u0000')
    }
  })

  it('a check taking over another\'s save never holds the earlier one past its 45 s (a blocking write)', async () => {
    const writeMs = jobTimes.writeMs
    jobTimes.writeMs = 15_000 // as on Windows, where the write blocks everything
    const g = gate()
    const answered: { who: string; at: number; status: string }[] = []
    let writeAt = -1
    const t = await setup({
      holdCheck: n => (n === 0 ? g.hold() : undefined), // A's access check hangs; B's answers at once
      onWrite: () => { writeAt = Date.now(); vi.setSystemTime(Date.now() + 2_000) }, // a 2 s synchronous write
    })
    try {
      const id = await pending(t)
      t.runs[0].finish()
      const start = Date.now()
      const a = t.call('check_browser_login', { login_id: id }).then(r => { answered.push({ who: 'A', at: Date.now(), status: r.structuredContent.status }); return r })
      await t.checking()
      await vi.advanceTimersByTimeAsync(31_000) // A has 14 s left: less than a write may take, so B takes over the save
      const b = t.call('check_browser_login', { login_id: id }).then(r => { answered.push({ who: 'B', at: Date.now(), status: r.structuredContent.status }); return r })
      // Time goes on (in steps, as timers fire) until both have answered.
      for (let i = 0; i < 60 && answered.length < 2; i++) { await t.flush(); await vi.advanceTimersByTimeAsync(1_000) }
      const rb = await b
      const ra = await a
      expect(ra.structuredContent.status).toBe('pending')
      const atA = answered.find(x => x.who === 'A')!.at
      expect(atA - start).toBeLessThanOrEqual(jobTimes.answerMs) // within its own 45 s…
      expect(writeAt).toBeGreaterThanOrEqual(0)
      expect(atA).toBeLessThanOrEqual(writeAt) // …answered before B's write started
      expect(rb.structuredContent).toMatchObject({ status: 'signed_in' })
      expect(t.files()).toHaveLength(1)
      const uses = t.uses.length
      g.open() // A's access check answers late: nothing more is written or recorded
      await whenIdle(t.server)
      expect(t.files()).toHaveLength(1)
      expect(t.uses).toHaveLength(uses)
      expect((await t.call('check_browser_login', { login_id: id })).structuredContent.storage_state).toBe(rb.structuredContent.storage_state)
    } finally { jobTimes.writeMs = writeMs }
  })

  /** A writer that fails with `codes`, one per attempt, then writes. */
  const failing = (...codes: SaveCode[]) => { let n = 0; return { onWrite: () => { const code = codes[n++]; if (code) throw saveError(code) }, attempts: () => n } }
  const saveEvent = (code: string, n: number) => ({ kind: 'error', tool: 'browser_login', detail: `Session save: ${code} (attempt ${n} of ${SAVE_ATTEMPTS})` })
  const saveFailedUse = (t: { item: { id: string } }) => ({ item_id: t.item.id, action: 'login_attempt', detail: 'app.example · the session couldn\'t be saved' })
  /** browser_login whose sign-in ends at once. */
  async function signedIn(t: Awaited<ReturnType<typeof setup>>) {
    const call = t.call('browser_login', { account: 'Acme' })
    await t.started()
    t.runs[0].finish()
    return call
  }
  /** Waits for a call that may need the clock (the delay before trying again). */
  async function settle<T>(t: Awaited<ReturnType<typeof setup>>, p: Promise<T>): Promise<T> {
    let done = false
    void p.finally(() => { done = true })
    for (let i = 0; i < 60 && !done; i++) { await t.flush(); await vi.advanceTimersByTimeAsync(1_000) }
    return p
  }

  it.each(['timeout', 'no_start', 'busy', 'denied', 'other'] as const)('a save that fails once (%s) is tried again: one sign-in, one open, one file', async code => {
    const w = failing(code)
    const t = await setup({ onWrite: w.onWrite })
    const r = await settle(t, signedIn(t))
    expect(r.structuredContent).toMatchObject({ status: 'signed_in' })
    await whenIdle(t.server)
    expect(w.attempts()).toBe(2)
    expect(t.runs).toHaveLength(1)
    expect(t.opens).toHaveLength(1)
    expect(t.checks()).toBe(2) // the access is checked again before each write
    expect(t.files()).toHaveLength(1)
    expect(t.uses).toEqual([{ item_id: t.item.id, action: 'browser_login', detail: 'app.example' }])
    expect(t.events).toEqual([saveEvent(code, 1)])
  })

  it('a save that keeps failing ends after the last attempt, reported once', async () => {
    const w = failing('timeout', 'timeout', 'timeout', 'timeout')
    const t = await setup({ onWrite: w.onWrite })
    const r = await settle(t, signedIn(t))
    expect(r.structuredContent).toMatchObject({ status: 'failed', reason: 'session_save_error' })
    expect(r.content[0].text).toContain('took too long')
    expect(r.content[0].text).not.toContain('private home session folder')
    await whenIdle(t.server)
    expect(w.attempts()).toBe(SAVE_ATTEMPTS)
    expect(t.files()).toHaveLength(0)
    expect(t.uses).toEqual([saveFailedUse(t)])
    expect(t.events).toEqual([1, 2, 3].map(n => saveEvent('timeout', n)))
  })

  it.each([
    ['unsafe', 'session_error', 'could not verify a private home session folder'],
    ['disk_full', 'session_save_error', 'the disk is full'],
    ['content', 'session_save_error', 'too large'],
  ] as const)('a save that fails as %s is final at once', async (code, reason, text) => {
    const w = failing(code, code)
    const t = await setup({ onWrite: w.onWrite })
    const r = await signedIn(t)
    expect(r.structuredContent).toMatchObject({ status: 'failed', reason })
    expect(r.content[0].text).toContain(text)
    await vi.advanceTimersByTimeAsync(10_000)
    await whenIdle(t.server)
    expect(w.attempts()).toBe(1)
    expect(t.files()).toHaveLength(0)
    expect(t.uses).toEqual([saveFailedUse(t)])
    expect(t.events).toEqual([saveEvent(code, 1)])
  })

  it('an error of the writer\'s own never reaches the agent or support', async () => {
    let n = 0
    const t = await setup({ onWrite: () => { if (n++ < SAVE_ATTEMPTS) throw new Error('C:\\Users\\ana\\.otpilot private stderr') } })
    const r = await settle(t, signedIn(t))
    await whenIdle(t.server)
    expect(JSON.stringify([r, t.events, t.uses])).not.toMatch(/Users|stderr/)
  })

  it.each(['cancelled', 'expired'] as const)('%s between attempts: nothing more is written', async how => {
    let attempts = 0
    // The failed write takes the whole call, so the next attempt is another check's.
    const t = await setup({ onWrite: () => { attempts++; vi.setSystemTime(Date.now() + jobTimes.answerMs); throw saveError('busy') } })
    const id = await pending(t)
    t.runs[0].finish()
    await t.flush()
    expect((await t.call('check_browser_login', { login_id: id })).structuredContent).toMatchObject({ status: 'pending' })
    if (how === 'cancelled') await t.call('cancel_browser_login', { login_id: id })
    else await vi.advanceTimersByTimeAsync(jobTimes.readyMs)
    expect((await t.call('check_browser_login', { login_id: id })).structuredContent).toMatchObject({ status: how })
    await whenIdle(t.server)
    expect(attempts).toBe(1)
    expect(t.files()).toHaveLength(0)
    expect(t.uses).toEqual([how === 'cancelled'
      ? { item_id: t.item.id, action: 'login_attempt', detail: 'app.example · cancelled before it finished' }
      : saveFailedUse(t)])
  })

  it('the 3 attempts are the job\'s, spread over calls; a later check gets the same answer without writing', async () => {
    let attempts = 0
    // The first two take their whole call.
    const t = await setup({ onWrite: () => { if (++attempts < 3) vi.setSystemTime(Date.now() + jobTimes.answerMs); throw saveError('busy') } })
    const id = await pending(t)
    t.runs[0].finish()
    await t.flush()
    for (let i = 0; i < 2; i++) expect((await settle(t, t.call('check_browser_login', { login_id: id }))).structuredContent).toMatchObject({ status: 'pending' })
    const third = await settle(t, t.call('check_browser_login', { login_id: id }))
    expect(third.structuredContent).toMatchObject({ status: 'failed', reason: 'session_save_error' })
    const again = await t.call('check_browser_login', { login_id: id })
    expect(again.structuredContent).toEqual(third.structuredContent)
    await whenIdle(t.server)
    expect(attempts).toBe(SAVE_ATTEMPTS)
    expect(t.uses).toEqual([saveFailedUse(t)])
  })

  it.each([
    ['then saved', ['busy'], 'signed_in', 2, 1],
    ['every time', ['busy', 'busy', 'busy'], 'failed', 3, 0],
  ] as const)('two checks at once during a save that fails (%s) share the attempts and the answer', async (_name, codes, status, attempts, files) => {
    const g = gate()
    const w = failing(...codes)
    const t = await setup({ onWrite: w.onWrite, holdGrants: g.hold })
    const id = await pending(t)
    t.runs[0].finish()
    const a = t.call('check_browser_login', { login_id: id })
    const b = t.call('check_browser_login', { login_id: id })
    await t.checking()
    await t.flush() // the second check has joined by now
    g.open()
    const [ra, rb] = await settle(t, Promise.all([a, b]))
    expect(t.checks()).toBe(attempts) // one access check per attempt: both shared each
    expect(ra.structuredContent).toMatchObject({ status })
    expect(rb.structuredContent).toEqual(ra.structuredContent)
    await whenIdle(t.server)
    expect(w.attempts()).toBe(attempts)
    expect(t.files()).toHaveLength(files)
    expect(t.uses).toHaveLength(1)
  })

  it('stopping the server removes at once what couldn\'t be deleted earlier', async () => {
    const t = await setup()
    const file = writeSessionAtomic(t.dir, {})
    chmodSync(t.dir, 0o755) // the folder doesn't validate: the file stays, remembered
    retireSession(file)
    chmodSync(t.dir, 0o700)
    expect(t.files()).toHaveLength(1)
    const stopping = shutdownServer(t.server, 1_000)
    expect(t.files()).toHaveLength(0) // before any of the shutdown's waits
    await settle(t, stopping)
  })

  it('the 10-minute cap between attempts: no other write', async () => {
    let attempts = 0
    const t = await setup({ onWrite: () => { attempts++; vi.setSystemTime(Date.now() + jobTimes.answerMs); throw saveError('busy') } })
    const id = await pending(t)
    t.runs[0].finish()
    await t.flush()
    expect((await t.call('check_browser_login', { login_id: id })).structuredContent).toMatchObject({ status: 'pending' })
    vi.setSystemTime(Date.now() + jobTimes.capMs)
    expect((await t.call('check_browser_login', { login_id: id })).structuredContent).toMatchObject({ status: 'expired' })
    await whenIdle(t.server)
    expect(attempts).toBe(1)
    expect(t.files()).toHaveLength(0)
    expect(t.uses).toEqual([saveFailedUse(t)])
  })

  it('a grant that changes between attempts stops the save', async () => {
    let revoked = false
    let n = 0
    const t = await setup({
      onWrite: () => { if (n++ === 0) { revoked = true; throw saveError('busy') } },
      expiresAtExport: () => new Date(Date.now() + (revoked ? -1_000 : 60 * 60_000)).toISOString(),
    })
    const r = await settle(t, signedIn(t))
    expect(r.structuredContent).toMatchObject({ status: 'failed', reason: 'grant_changed' })
    await whenIdle(t.server)
    expect(n).toBe(1)
    expect(t.files()).toHaveLength(0)
    expect(t.uses).toEqual([{ item_id: t.item.id, action: 'login_attempt', detail: 'app.example · the access changed during sign-in' }])
  })

  it('a failed save without time for another answers pending; the next check saves', async () => {
    const writeMs = jobTimes.writeMs
    jobTimes.writeMs = 15_000
    try {
      let n = 0
      // As on Windows: the failed write blocks for its whole timeout.
      const t = await setup({ onWrite: () => { if (n++ === 0) { vi.setSystemTime(Date.now() + 15_000); throw saveError('timeout') } } })
      const call = t.call('browser_login', { account: 'Acme' })
      await t.started()
      await vi.advanceTimersByTimeAsync(20_000) // 25 s left: one write fits, not two
      t.runs[0].finish()
      const r = await call
      expect(r.structuredContent).toMatchObject({ status: 'pending' })
      expect(n).toBe(1)
      const again = await settle(t, t.call('check_browser_login', { login_id: r.structuredContent.login_id }))
      expect(again.structuredContent).toMatchObject({ status: 'signed_in' })
      expect(t.opens).toHaveLength(1)
      expect(t.files()).toHaveLength(1)
    } finally { jobTimes.writeMs = writeMs }
  })

  it('the job list: an answer that arrives after the call\'s deadline is the next check\'s', async () => {
    let finish!: () => void
    const jobs = new LoginJobs<string, string>(async () => {}, () => 'crashed')
    const job = jobs.start(() => new Promise(r => { finish = () => r({ answer: 'done' }) }))
    const waiting = jobs.wait(job.id, new AbortController().signal, Date.now() + 10_000)
    await vi.advanceTimersByTimeAsync(0)
    vi.setSystemTime(Date.now() + 11_000) // past this call's deadline, its timer not run yet
    finish()
    expect(await waiting).toEqual({ kind: 'pending', id: job.id })
    expect(await jobs.wait(job.id, new AbortController().signal, Date.now() + 10_000)).toEqual({ kind: 'answer', answer: 'done' })
  })

  it.each([
    ['a live check then collects it once', true],
    ['nobody checks: nothing stays (expires at 2 min)', false],
  ] as const)('a write that ends past the call\'s 45 s is removed and not reported: %s', async (_name, again) => {
    let crossing = true
    const t = await setup({
      // The write starts 1 ms before this call's deadline and takes 2 ms (no write margin on POSIX).
      onWrite: () => { if (crossing) { crossing = false; vi.setSystemTime(Date.now() + 2) } },
    })
    const call = t.call('browser_login', { account: 'Acme' })
    await t.started()
    await vi.advanceTimersByTimeAsync(jobTimes.answerMs - 1)
    t.runs[0].finish()
    const r = await call
    expect(r.structuredContent).toMatchObject({ status: 'pending' })
    await whenIdle(t.server)
    expect(t.files()).toHaveLength(0) // the file written too late was removed
    expect(t.uses.filter(u => u.action === 'browser_login')).toHaveLength(0)
    const id = r.structuredContent.login_id as string
    if (again) {
      const c = await t.call('check_browser_login', { login_id: id })
      expect(c.structuredContent).toMatchObject({ status: 'signed_in' })
      expect(t.files()).toHaveLength(1)
      expect(t.files()[0]).toBe(String(c.structuredContent.storage_state).split(/[\\/]/).pop())
      expect(t.opens).toHaveLength(1) // no second open
      expect((await t.call('check_browser_login', { login_id: id })).structuredContent.storage_state).toBe(c.structuredContent.storage_state)
      await t.flush()
      expect(t.uses.filter(u => u.action === 'browser_login')).toHaveLength(1)
    } else {
      await vi.advanceTimersByTimeAsync(jobTimes.readyMs)
      expect((await t.call('check_browser_login', { login_id: id })).structuredContent).toMatchObject({ status: 'expired' })
      expect(t.files()).toHaveLength(0)
    }
  })

  it('a save delivered within the 45 s is returned even if the call resumes a moment after them', async () => {
    const t = await setup({
      // The write ends exactly within the deadline; then the clock moves on before the call resumes.
      onWrite: () => { queueMicrotask(() => vi.setSystemTime(Date.now() + 5)) },
    })
    const call = t.call('browser_login', { account: 'Acme' })
    await t.started()
    await vi.advanceTimersByTimeAsync(jobTimes.answerMs - 2)
    t.runs[0].finish()
    const r = await call
    expect(r.structuredContent).toMatchObject({ status: 'signed_in' })
    expect(t.files()).toHaveLength(1)
  })

  it('a short secret (a one-letter username) never alters OTPilot\'s own text', async () => {
    const t = await setup({ username: 'a' })
    const call = t.call('browser_login', { account: 'Acme' })
    await t.started()
    t.runs[0].finish({ note: 'Note: a page asked again.' })
    const r = await call
    const path = r.structuredContent.storage_state as string
    expect(r.content[0].text).toBe([
      'Signed in to the website.',
      `Session: ${path}`,
      'The session is a credential: it lasts until the site ends it. OTPilot deletes the file about an hour after creating it, while its server is running, or the next time it starts; deleting the file does not close the session.',
      `Load it with Playwright: browser.newContext({ storageState: ${JSON.stringify(path)} })`,
      'Note: [REDACTED] p[REDACTED]ge [REDACTED]sked [REDACTED]g[REDACTED]in.', // only the site's note is redacted
    ].join('\n'))
  })

  it('cancel_browser_login cuts the access check a save is waiting on', async () => {
    const g = gate()
    const signals: (AbortSignal | undefined)[] = []
    const t = await setup({ holdGrants: g.hold, onCheckSignal: s => signals.push(s) })
    const id = await pending(t)
    t.runs[0].finish()
    const check = t.call('check_browser_login', { login_id: id })
    await t.checking()
    expect(signals[0]?.aborted).toBe(false)
    // The check's access request stops inside the cancel itself (before the
    // cancel records its use), not later when the waiting call notices.
    let recordedFirst: boolean | undefined
    signals[0]!.addEventListener('abort', () => { recordedFirst = t.api.calls.includes('POST /agent/uses') }, { once: true })
    await t.call('cancel_browser_login', { login_id: id })
    expect(recordedFirst).toBe(false)
    expect((await check).structuredContent).toMatchObject({ status: 'cancelled' })
    g.open()
    await whenIdle(t.server)
    expect(t.files()).toHaveLength(0)
  })

  it('the job list: cancelling a sign-in cuts the access check of the save under way at once', async () => {
    let seen: AbortSignal | undefined
    const jobs = new LoginJobs<string, string>((_ready, signal) => { seen = signal; return new Promise(() => {}) }, () => 'crashed')
    const job = jobs.start(async () => ({ ready: 'r' }))
    await job.done
    const waiting = jobs.wait(job.id, new AbortController().signal, Date.now() + 30_000)
    await vi.advanceTimersByTimeAsync(0)
    expect(seen?.aborted).toBe(false)
    jobs.cancel(job.id)
    expect(seen?.aborted).toBe(true) // right away, not when the waiting call leaves
    expect((await waiting).kind).toBe('cancelled')
  })

  it('the job list: a publisher that throws ends the result once (no retry loop)', async () => {
    let calls = 0
    const jobs = new LoginJobs<string, string>(async () => { calls++; throw new Error('broken') }, () => 'crashed')
    const job = jobs.start(async () => ({ ready: 'r' }))
    await job.done
    const live = new AbortController().signal
    expect(await jobs.wait(job.id, live, Date.now() + 10_000)).toEqual({ kind: 'answer', answer: 'crashed' })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await jobs.wait(job.id, live, Date.now() + 10_000)).toEqual({ kind: 'answer', answer: 'crashed' })
    expect(calls).toBe(1)
  })

  it('the job list: a sign-in whose login_id was handed out is not abandoned', () => {
    const jobs = new LoginJobs<string, string>(async () => {}, () => 'crashed')
    const job = jobs.start(() => new Promise(() => {}))
    job.delivered = true
    jobs.abandon(job.id)
    expect(job.state).toBe('running')
    const fresh = new LoginJobs<string, string>(async () => {}, () => 'crashed')
    const j2 = fresh.start(() => new Promise(() => {}))
    fresh.abandon(j2.id)
    expect(j2.state).toBe('cancelled')
  })

  it('the job list: closing while a ready result is being published writes nothing, even if that call stays live', async () => {
    let release!: () => void
    const held = new Promise<void>(r => { release = r })
    const written: string[] = []
    const jobs = new LoginJobs<string, string>(async (ready, _signal, step) => {
      await held
      if (step.wanted()) { written.push(ready); step.commit('saved') }
    }, () => 'crashed')
    const job = jobs.start(async () => ({ ready: 'r' }))
    await job.done
    const live = new AbortController().signal // the waiting call itself stays live
    const waiting = jobs.wait(job.id, live, Date.now() + 30_000)
    await vi.advanceTimersByTimeAsync(0)
    jobs.closeAll()
    release()
    await Promise.allSettled(jobs.running())
    expect((await waiting).kind).toBe('cancelled')
    expect(written).toEqual([])
  })

  it('credentials opened after the sign-in was cancelled start no cap and report nothing', () => {
    const jobs = new LoginJobs<string, string>(async () => {}, () => 'crashed')
    const job = jobs.start(() => new Promise(() => {}))
    jobs.cancel(job.id)
    const ended = vi.fn()
    job.opened(ended)
    expect(job.cap).toBeUndefined()
    expect(job.onEnd).toBeUndefined()
    jobs.expire(job)
    expect(ended).not.toHaveBeenCalled()
  })

  it.each([
    ['running, nobody waiting', false],
    ['ready, a check saving', true],
  ] as const)('the server closing (%s) writes nothing, even when the held check answers later', async (_name, saving) => {
    const g = gate()
    const t = await setup({ holdGrants: g.hold })
    const id = await pending(t)
    let c: Promise<unknown> | undefined
    if (saving) {
      t.runs[0].finish()
      c = t.call('check_browser_login', { login_id: id }).catch(e => e)
      await t.checking()
    }
    await t.client.close()
    await t.flush()
    g.open()
    await c
    await whenIdle(t.server)
    expect(t.runs[0].closed).toBe(true)
    expect(t.files()).toHaveLength(0)
  })

  it('an answer no longer kept is "forgotten", not "expired"', async () => {
    const t = await setup()
    const ids: string[] = []
    for (let i = 0; i < 12; i++) {
      const id = await pending(t)
      t.runs[i].finish()
      expect((await t.call('check_browser_login', { login_id: id })).structuredContent.status).toBe('signed_in')
      await whenIdle(t.server)
      ids.push(id)
    }
    const old = await t.call('check_browser_login', { login_id: ids[0] })
    expect(old.structuredContent).toEqual({ status: 'forgotten', login_id: ids[0] })
    expect(old.content[0].text).not.toMatch(/no session was saved/)
    expect((await t.call('check_browser_login', { login_id: ids[11] })).structuredContent.status).toBe('signed_in')
  })

  it('a login_id another OTPilot process gave (a restart, a second server) is unknown, and says so', async () => {
    const t = await setup()
    const other = `${PROCESS_MARK === '00000000' ? '11111111' : '00000000'}-0000-4000-8000-000000000000`
    const r = await t.call('check_browser_login', { login_id: other })
    expect(r.isError).toBe(true)
    expect(r.structuredContent).toMatchObject({ status: 'unknown' })
    expect(r.content[0].text).toMatch(/another OTPilot server process started it/)
  })

  it('a login_id of this process that it no longer has never says it may have restarted', async () => {
    const t = await setup()
    // Started in this process (its mark), by another server in it: not this server's.
    const r = await t.call('check_browser_login', { login_id: `${PROCESS_MARK}-0000-4000-8000-000000000000` })
    expect(r.structuredContent).toMatchObject({ status: 'unknown' })
    expect(r.content[0].text).toMatch(/did not restart/)
    expect(r.content[0].text).not.toMatch(/restarted/)
    // It may have saved a session before it was forgotten: never claimed otherwise.
    expect(r.content[0].text).not.toMatch(/no session/)
    // Every login_id this process hands out carries its mark.
    const id = await pending(t)
    expect(fromThisProcess(id)).toBe(true)
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    t.runs[0].finish()
    await t.call('check_browser_login', { login_id: id })
  })

  it('the job list itself refuses a second active sign-in', () => {
    const jobs = new LoginJobs<string, string>(async () => null, () => 'crashed')
    jobs.start(() => new Promise(() => {}))
    expect(() => jobs.start(async () => ({ answer: 'x' }))).toThrow(/already running/)
    jobs.closeAll()
  })

  const destination = 'workspace.example'
  const redirect = { status: 'needs_user' as const, why: 'export_refused' as const, note: 'Not a saved site.', session: undefined,
    addSite: { from: 'app.example', host: destination, same: false, state: SESSION } }
  /** Answers /agent/requests/site and the request's status as given. */
  const siteApi = (o: { status?: () => any; site?: (b: any) => any; deleted?: string[]; asked?: any[] }) => (m: string, p: string, b: any) => {
    if (p === '/agent/requests/site') {
      const r = o.site?.(b); if (r) return r
      if (b.check_only) return { body: { editable: true } }
      o.asked?.push(b); return { body: { id: 'request' } }
    }
    if (m === 'GET' && p === '/agent/requests/request') return o.status ? o.status() : { body: { status: 'pending' } }
    if (m === 'DELETE') { o.deleted?.push(p); return { body: { withdrawn: true } } }
  }
  /** browser_login ending on the new site: its pending answer. */
  const redirected = async (t: Awaited<ReturnType<typeof setup>>, args: object = {}) => {
    const start = t.call('browser_login', { account: 'Acme', ...args })
    await t.started(t.runs.length + 1); t.runs.at(-1)!.finish(redirect)
    return start
  }

  it('asks for a host-specific reason before the user sees a request; approval publishes one session via check', async () => {
    const asked: any[] = []
    const t = await setup({ siteAtExport: destination, extra: siteApi({ asked, status: () => ({ body: { status: 'allowed', site_revision: 8 } }) }) })
    // browser_login without a reason: asked once the destination is known.
    const pending = await redirected(t)
    expect(pending.content[0].text).toContain(`why you need ${destination}`)
    const login_id = pending.structuredContent.login_id
    expect(asked).toEqual([]); expect(t.files()).toEqual([])
    await vi.advanceTimersByTimeAsync(jobTimes.idleMs - 1000)
    const check = t.call('check_browser_login', { login_id, reason: 'Read my workspace' })
    await t.flush(); await vi.advanceTimersByTimeAsync(500)
    const saved = await check
    expect(asked).toMatchObject([{ host: destination, revision: 7, reason: 'Read my workspace' }])
    expect(saved.structuredContent.status).toBe('signed_in')
    expect((await t.call('check_browser_login', { login_id })).structuredContent).toEqual(saved.structuredContent)
    expect(t.files()).toHaveLength(1); expect(t.opens).toHaveLength(1)
  })

  it('browser_login\'s reason goes with the request, marked as given when starting; the check doesn\'t ask for one again', async () => {
    const asked: any[] = []
    const t = await setup({ siteAtExport: destination, extra: siteApi({ asked, status: () => ({ body: { status: 'allowed', site_revision: 8 } }) }) })
    const pending = await redirected(t, { reason: 'Sign in to Acme' })
    await t.until(() => asked.length === 1, 'request sent')
    expect(asked).toMatchObject([{ host: destination, revision: 7, reason: 'Given when starting: Sign in to Acme' }])
    expect(pending.content[0].text).not.toMatch(/Call check_browser_login with reason/)
    const login_id = pending.structuredContent.login_id
    // A check's reason doesn't replace it, and nothing is asked twice.
    const check = t.call('check_browser_login', { login_id, reason: 'Something else' })
    await t.flush(); await vi.advanceTimersByTimeAsync(500)
    const saved = await check
    expect(saved.structuredContent.status).toBe('signed_in')
    expect(asked).toHaveLength(1)
    expect(t.files()).toHaveLength(1)
  })

  it('an older label republished with hasPassword when the site is added is the same access: the session is saved', async () => {
    const t = await setup({ siteAtExport: destination, labelAtExport: { hasPassword: true }, extra: siteApi({ status: () => ({ body: { status: 'allowed', site_revision: 8 } }) }) })
    const login_id = (await redirected(t, { reason: 'Read it' })).structuredContent.login_id
    const check = t.call('check_browser_login', { login_id })
    await t.flush(); await vi.advanceTimersByTimeAsync(500)
    expect((await check).structuredContent.status).toBe('signed_in')
    expect(t.files()).toHaveLength(1)
    // Its revision changed as well: not the same access.
    const u = await setup({ siteAtExport: destination, labelAtExport: { hasPassword: true }, revisionAtExport: 9, extra: siteApi({ status: () => ({ body: { status: 'allowed', site_revision: 8 } }) }) })
    const id = (await redirected(u, { reason: 'Read it' })).structuredContent.login_id
    const c2 = u.call('check_browser_login', { login_id: id })
    await u.flush(); await vi.advanceTimersByTimeAsync(500)
    expect((await c2).structuredContent.reason).toBe('grant_changed')
  })

  it.each([
    ['its scope', { scopeAtExport: { kind: '2fa' } }],
    ['its identity', { titleAtExport: 'Another account' }],
  ] as const)('hasPassword appearing together with a change of %s is another access: grant_changed, no file', async (_, change) => {
    const t = await setup({ siteAtExport: destination, labelAtExport: { hasPassword: true }, ...change, extra: siteApi({ status: () => ({ body: { status: 'allowed', site_revision: 8 } }) }) })
    const login_id = (await redirected(t, { reason: 'Read it' })).structuredContent.login_id
    const check = t.call('check_browser_login', { login_id })
    await t.flush(); await vi.advanceTimersByTimeAsync(500)
    expect((await check).structuredContent.reason).toBe('grant_changed')
    expect(t.files()).toEqual([])
  })

  it('an agent that never explains the new site frees the slot after 90 s without checks', async () => {
    const asked: any[] = []
    const t = await setup({ siteAtExport: destination, extra: siteApi({ asked }) })
    const { login_id } = (await redirected(t)).structuredContent
    // A check without a reason keeps it alive; it doesn't ask anybody.
    await vi.advanceTimersByTimeAsync(jobTimes.idleMs - 1000)
    await t.call('check_browser_login', { login_id })
    await vi.advanceTimersByTimeAsync(jobTimes.idleMs - 1000)
    expect(t.server && (await t.call('check_browser_login', { login_id })).structuredContent.status).toBe('pending')
    await vi.advanceTimersByTimeAsync(jobTimes.idleMs + 1)
    await whenIdle(t.server)
    const r = await t.call('check_browser_login', { login_id })
    expect(r.structuredContent).toMatchObject({ status: 'expired', reason: 'export_refused' })
    expect(r.content[0].text).toMatch(/Nobody explained why workspace\.example is needed/)
    expect(asked).toEqual([]); expect(t.files()).toEqual([])
    expect(t.uses).toMatchObject([{ action: 'login_attempt', detail: expect.stringMatching(/^app\.example · /) }])
    // The slot is free again: a new sign-in starts.
    const next = t.call('browser_login', { account: 'Acme' })
    await t.started(2); t.runs[1].finish()
    expect((await next).structuredContent.status).not.toBe('busy')
  })

  it('a site request that answers after its check ended still waits on the user, past 90 s without checks', async () => {
    let release!: () => void
    const held = new Promise<void>(r => { release = r })
    const asked: any[] = []
    const t = await setup({ siteAtExport: destination, extra: siteApi({ asked, site: b => b.check_only ? undefined : held.then(() => { asked.push(b); return { body: { id: 'request' } } }) }) })
    const { login_id } = (await redirected(t)).structuredContent
    // The check bringing the reason ends (cancelled) before the request is created.
    const abort = new AbortController()
    const check = t.call('check_browser_login', { login_id, reason: 'Read it' }, abort.signal).catch(e => e)
    await t.flush()
    abort.abort(); await check; await t.flush()
    release()
    await t.until(() => asked.length === 1, 'request sent')
    await t.flush()
    // Nobody checks for longer than 90 s: the user may still be deciding.
    await vi.advanceTimersByTimeAsync(jobTimes.idleMs + 1)
    const r = t.call('check_browser_login', { login_id })
    await t.flush(); await vi.advanceTimersByTimeAsync(jobTimes.answerMs)
    expect((await r).structuredContent).toMatchObject({ status: 'pending' })
    expect(t.files()).toEqual([])
  })

  it('a passing failure of the poll is retried; a request no longer waited for is withdrawn', async () => {
    const deleted: string[] = []
    let polls = 0
    const t = await setup({ siteAtExport: destination, extra: siteApi({ deleted, status: () => ++polls === 1 ? { status: 503, body: {} } : { body: { status: 'allowed', site_revision: 8 } } }) })
    const { login_id } = (await redirected(t)).structuredContent
    const check = t.call('check_browser_login', { login_id, reason: 'Read it' })
    await t.flush(); await vi.advanceTimersByTimeAsync(6000)
    expect((await check).structuredContent.status).toBe('signed_in')
    expect(polls).toBe(2); expect(deleted).toEqual([])

    // Cancelled while the user hasn't answered: withdrawn, nothing saved.
    const u = await setup({ siteAtExport: destination, extra: siteApi({ deleted }) })
    const id = (await redirected(u)).structuredContent.login_id
    const c = u.call('check_browser_login', { login_id: id, reason: 'Read it' })
    await u.flush(); await vi.advanceTimersByTimeAsync(3000)
    await u.call('cancel_browser_login', { login_id: id })
    await c; await u.flush()
    expect(deleted).toEqual(['/agent/requests/request']); expect(u.files()).toEqual([])
  })

  it('a reason sent before the destination was known is not used for the request', async () => {
    const asked: any[] = []
    const t = await setup({ siteAtExport: destination, extra: siteApi({ asked }) })
    const id = await pending(t)
    const early = t.call('check_browser_login', { login_id: id, reason: 'Open Acme' })
    await t.flush()
    t.runs[0].finish(redirect)
    await t.flush(); await vi.advanceTimersByTimeAsync(jobTimes.answerMs)
    expect((await early).structuredContent.note).toMatch(/why you need workspace\.example/)
    expect(asked).toEqual([])
    const later = t.call('check_browser_login', { login_id: id, reason: 'Open my workspace' })
    await t.until(() => asked.length === 1, 'request sent')
    expect(asked[0]).toMatchObject({ host: destination, reason: 'Open my workspace' })
    await vi.advanceTimersByTimeAsync(jobTimes.answerMs)
    expect((await later).structuredContent.note).toMatch(/Waiting for the user to approve adding workspace\.example/)
    expect(t.files()).toEqual([])
  })

  it.each([
    // The API says the grant isn't the one opened any more.
    ['gone', 404, 'grant_changed'],
    ['view_only', 403, 'export_refused'],
    // An API without this request: /agent/requests/{uuid} answers 400, a missing method 405.
    ['old_api', 400, 'export_refused'],
    ['old_api_method', 405, 'export_refused'],
  ] as const)('the request refused (%s, %i) ends with %s and nothing saved', async (_, code, why) => {
    const asked: any[] = []
    const t = await setup({ siteAtExport: destination, extra: siteApi({ asked, site: () => ({ status: code, body: {} }) }) })
    const r = await redirected(t)
    expect(r.structuredContent.reason).toBe(why)
    expect(asked).toEqual([]); expect(t.files()).toEqual([])
    expect(t.uses).toMatchObject([{ action: 'login_attempt', detail: expect.stringContaining(why === 'grant_changed' ? 'access changed' : 'app.example') }])
  })

  it.each(['denied', 'changed', 'relabeled', 'expired'] as const)('add-site %s never saves a session', async outcome => {
    const posted: any[] = []
    const t = await setup({ siteAtExport: outcome === 'relabeled' ? 'elsewhere.example' : destination, revisionAtExport: outcome === 'changed' ? 9 : 8,
      extra: siteApi({ asked: posted, status: () => ({ body: { status: outcome === 'denied' ? 'denied' : outcome === 'expired' ? 'pending' : 'allowed', site_revision: 8 } }) }) })
    const initial = await redirected(t, { reason: 'Read it' })
    const login_id = initial.structuredContent.login_id
    expect(initial.structuredContent.status).toBe('pending')
    const check = t.call('check_browser_login', { login_id, reason: 'Read it' })
    await t.flush(); await vi.advanceTimersByTimeAsync(outcome === 'expired' ? jobTimes.answerMs : 2000)
    let done = await check
    if (outcome === 'expired') {
      expect(done.structuredContent.status).toBe('pending')
      // Waiting on the user: no 90 s idle limit (nobody checks meanwhile), only the original 10 minutes.
      await vi.advanceTimersByTimeAsync(jobTimes.idleMs + 1)
      const still = t.call('check_browser_login', { login_id })
      await t.flush(); await vi.advanceTimersByTimeAsync(jobTimes.answerMs)
      expect((await still).structuredContent).toMatchObject({ status: 'pending' })
      await vi.advanceTimersByTimeAsync(jobTimes.capMs)
      done = await t.call('check_browser_login', { login_id })
      expect(done.content[0].text).toMatch(/didn't approve adding workspace\.example/)
    }
    expect(done.structuredContent.reason).toBe(outcome === 'changed' || outcome === 'relabeled' ? 'grant_changed' : 'export_refused')
    expect(posted).toHaveLength(1)
    expect(t.files()).toEqual([])
  })

  it('an npm recovery code is asked for at most once per sign-in', async () => {
    const posted: any[] = []
    const t = await setup({ extra: (m, p, b) => {
      if (m === 'POST' && p === '/agent/requests') { posted.push(b); return { body: { id: '00000000-0000-4000-8000-000000000401' } } }
      if (m === 'GET' && p.startsWith('/agent/requests/')) return { body: { status: 'denied' } }
      return undefined
    } })
    const call = t.call('browser_login', { account: 'Acme', request_npm_recovery: true })
    await t.started()
    expect(await t.recovery[0]()).toBeNull()
    expect(await t.recovery[0]()).toBeNull()
    expect(posted).toHaveLength(1)
    expect(posted[0]).toMatchObject({ tool: 'npm_recovery', recovery_use_id: t.opens[0].use_id })
    t.runs[0].finish()
    await call
  })

  // Some clients (Claude Code) show the agent only the text of a failed call:
  // the diagnostic and the step the person must do are in the text too.
  it('a pending sign-in waiting on the person says so, and the final answer names the step', async () => {
    const t = await setup()
    const call = t.call('browser_login', { account: 'Acme' })
    await t.started()
    t.runs[0].progress!('intervention', 'captcha')
    await vi.advanceTimersByTimeAsync(jobTimes.answerMs)
    const r = await call
    expect(r.structuredContent).toMatchObject({ status: 'pending', stage: 'intervention', intervention: 'captcha', user_action_needed: true })
    expect(r.content[0].text).toMatch(/The user must act in the open browser window now: a bot check \(captcha\)\. Tell them right away/)
    const check = t.call('check_browser_login', { login_id: r.structuredContent.login_id })
    await t.flush()
    t.runs[0].finish({ status: 'needs_user', session: undefined, why: 'bot_check', intervention: 'captcha', note: 'The site showed a bot check (captcha).' })
    const done = await check
    expect(done.isError).toBe(true)
    expect(done.structuredContent).toMatchObject({ status: 'needs_user', stage: 'intervention', reason: 'captcha', visible_state: 'captcha' })
    const lines = done.content[0].text.split('\n')
    expect(lines[0]).toMatch(/^Could not finish signing in: the page asks for a bot check \(captcha\), which the user must complete themselves\./)
    expect(lines.at(-1)).toMatch(/^\[stage=intervention reason=captcha visible_state=captcha\] Next: Complete the human check yourself/)
  })

  it('a pending sign-in waiting on a step OTPilot can\'t name still says what the person does', async () => {
    const t = await setup()
    const call = t.call('browser_login', { account: 'Acme' })
    await t.started()
    t.runs[0].progress!('intervention')
    await vi.advanceTimersByTimeAsync(jobTimes.answerMs)
    const r = await call
    expect(r.structuredContent).toMatchObject({ status: 'pending', stage: 'intervention', user_action_needed: true,
      user_action: 'complete the step the browser window shows (for example a CAPTCHA, a device check or a code)' })
    expect(r.structuredContent.intervention).toBeUndefined()
    expect(r.content[0].text).toMatch(/must act in the open browser window now: complete the step the browser window shows \(for example a CAPTCHA, a device check or a code\)\. Tell them/)
    t.runs[0].finish()
    await t.call('check_browser_login', { login_id: r.structuredContent.login_id })
  })

  it.each([
    ['a site the user denied adding', { why: 'export_refused' }, 'login_attempt', 'app.example · sign-in ended on an uncovered host'],
    ['stopped at the provider', { why: 'sso_step', note: 'Stopped.' }, 'login_attempt', 'app.example · stopped at the sign-in provider'],
    ['still asking', { why: 'still_asking', still: 'username_form' }, 'login_attempt', 'app.example · still asking (wrong password?)'],
  ] as const)('Activity: %s is reported with its host and reason', async (_, result, action, detail) => {
    const t = await setup({ extra: siteApi({ status: () => ({ body: { status: 'denied' } }) }) })
    const call = t.call('browser_login', { account: 'Acme', reason: 'Read it' })
    await t.started()
    t.runs[0].finish({ status: 'needs_user', session: undefined, note: 'Not done.', ...(result.why === 'export_refused' ? redirect : {}), ...result } as never)
    await t.flush(); await vi.advanceTimersByTimeAsync(3000)
    let r = await call
    if (r.structuredContent.status === 'pending') {
      const check = t.call('check_browser_login', { login_id: r.structuredContent.login_id })
      await t.flush(); await vi.advanceTimersByTimeAsync(3000)
      r = await check
    }
    expect(r.structuredContent.reason).toBe(result.why)
    expect(t.uses).toEqual([{ item_id: t.item.id, action, detail }])
  })

  it('Activity: a site the user approved adding is reported as a sign-in, once', async () => {
    const t = await setup({ siteAtExport: destination, extra: siteApi({ status: () => ({ body: { status: 'allowed', site_revision: 8 } }) }) })
    const login_id = (await redirected(t, { reason: 'Read it' })).structuredContent.login_id
    const check = t.call('check_browser_login', { login_id })
    await t.flush(); await vi.advanceTimersByTimeAsync(500)
    expect((await check).structuredContent.status).toBe('signed_in')
    await t.flush()
    expect(t.uses).toEqual([{ item_id: t.item.id, action: 'browser_login', detail: 'app.example' }])
  })

  it('once the browser closed, a pending answer no longer asks the user to act in it', async () => {
    let release!: () => void
    const held = new Promise<void>(r => { release = r })
    const t = await setup({ holdUses: () => held })
    const call = t.call('browser_login', { account: 'Acme' })
    await t.started()
    t.runs[0].progress!('intervention', 'captcha')
    t.runs[0].finish({ status: 'needs_user', session: undefined, why: 'bot_check', intervention: 'captcha', note: 'The site showed a bot check (captcha).' })
    await vi.advanceTimersByTimeAsync(jobTimes.answerMs)
    const r = await call
    expect(r.structuredContent).toMatchObject({ status: 'pending', stage: 'finishing' })
    expect(r.structuredContent.user_action_needed).toBeUndefined()
    expect(r.content[0].text).not.toMatch(/must act in the open browser window/)
    release()
    const done = await t.call('check_browser_login', { login_id: r.structuredContent.login_id })
    expect(done.structuredContent).toMatchObject({ status: 'needs_user', stage: 'intervention', reason: 'captcha' })
  })

  it.each([
    ['email', /a device verification: a code or link the site sent by email/],
    ['sms', /a device verification: a code the site sent by text message/],
    ['delivered_code', /a device verification: a code or approval the site sent/],
    ['passkey', /a passkey or security key/],
    ['oauth_consent', /the sign-in provider's consent screen/],
  ] as const)('the final answer after a %s step names it, with the diagnostic line', async (step, named) => {
    const t = await setup()
    const call = t.call('browser_login', { account: 'Acme' })
    await t.started()
    t.runs[0].progress!('intervention', step)
    t.runs[0].finish({ status: 'needs_user', session: undefined, why: step === 'passkey' ? '2fa_step' : step === 'oauth_consent' ? 'sso_step' : 'code_sent', intervention: step, note: 'Stopped.' })
    const r = await call
    expect(r.isError).toBe(true)
    expect(r.content[0].text).toMatch(new RegExp(`^Could not finish signing in: the page asks for ${named.source}`))
    expect(r.content[0].text).toMatch(new RegExp(`\\n\\[stage=intervention reason=${step} visible_state=${step}\\] Next: \\S`))
  })

  it('a form still asking for the password after the window waited says so (probably a wrong password), in the text', async () => {
    const t = await setup()
    const call = t.call('browser_login', { account: 'Acme' })
    await t.started()
    t.runs[0].progress!('intervention')
    t.runs[0].finish({ status: 'needs_user', session: undefined, why: 'still_asking', still: 'password_form', note: 'The site still shows the password form (the password was probably rejected) after the window OTPilot opened waited for the user.' })
    const r = await call
    expect(r.structuredContent).toMatchObject({ status: 'needs_user', reason: 'still_asking', visible_state: 'password_form' })
    expect(r.content[0].text).toMatch(/password was probably rejected/)
    expect(r.content[0].text.split('\n').at(-1)).toMatch(/^\[stage=intervention reason=still_asking visible_state=password_form\] Next: Ask the user to check the saved password/)
  })

  it('a failed check (cancelled, expired) carries the diagnostic line too; a signed-in answer has none', async () => {
    const t = await setup()
    const id = await pending(t)
    await t.call('cancel_browser_login', { login_id: id })
    const r = await t.call('check_browser_login', { login_id: id })
    expect(r.content[0].text).toMatch(/\n\[stage=\w+ reason=cancelled visible_state=unknown\] Next: /)
    const u = await setup()
    const call = u.call('browser_login', { account: 'Acme' })
    await u.started()
    u.runs[0].finish()
    expect((await call).content[0].text).not.toMatch(/\[stage=/)
  })

  it('a site the browser could not open: the address and the cause first, then the diagnostic line', async () => {
    const t = await setup()
    const call = t.call('browser_login', { account: 'Acme' })
    await t.started()
    t.runs[0].finish({ status: 'needs_user', session: undefined, why: 'no_answer', still: 'site_unreachable', note: 'Could not open http://localhost:8000/ (connection refused). Start the site, or check the saved address in OTPilot. OTPilot did not fill in credentials.' })
    const r = await call
    expect(r.structuredContent).toMatchObject({ status: 'needs_user', reason: 'no_answer', visible_state: 'site_unreachable' })
    expect(r.content[0].text).toBe('Could not open http://localhost:8000/ (connection refused). Start the site, or check the saved address in OTPilot. OTPilot did not fill in credentials.\n'
      + '[stage=open_page reason=no_answer visible_state=site_unreachable] Next: Check that the site is running and that the saved address is right. Do not retry automatically.')
  })
})
