// browser_login as a job: a long sign-in reaches the agent through
// check_browser_login, a session is saved only for a live check, and a
// sign-in nobody follows ends without saving anything. Fake clock, the MCP
// over InMemoryTransport, and a stand-in browser (the real one is in
// cancellation.test.ts).
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Api, ApiError } from '../src/api.js'
import type { LoginResult } from '../src/browser.js'
import { generateKeyPair } from '../src/ecies.js'
import { jobTimes, LoginJobs } from '../src/loginJobs.js'
import { buildServer, whenIdle } from '../src/server.js'
import { agentSessionDir } from '../src/sessionStore.js'
import { grantRow, loginItem, openFrom } from './helpers.js'

type Reply = { status?: number; body: unknown } | undefined
/** An Api answered by an async handler, so a call can be held open. */
class HeldApi extends Api {
  calls: string[] = []
  constructor(private handler: (method: string, path: string, body: any) => Promise<Reply> | Reply) { super('http://fake') }
  async call<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
    this.calls.push(`${method} ${path}`)
    const r = await this.handler(method, path, body)
    if (!r) throw new ApiError(404, { error: 'not found' })
    if ((r.status ?? 200) >= 400) throw new ApiError(r.status!, r.body)
    return { status: r.status ?? 200, body: r.body as T }
  }
}

type Run = { finish(r?: Partial<LoginResult>): void; closed: boolean }

const SESSION = { cookies: [{ name: 'session', value: 'signed-in', domain: 'app.example', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' as const }], origins: [] }

let homes: string[] = []
beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] }) })
afterEach(() => {
  vi.useRealTimers()
  for (const h of homes) rmSync(h, { recursive: true, force: true })
  homes = []
})

async function setup(opts: { revisionAtExport?: number; revokedAtExport?: boolean; expiredAtExport?: boolean; holdGrants?: () => Promise<void>; extra?: (m: string, p: string, b: any) => Reply } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'otpilot-jobs-'))
  homes.push(home)
  const agentId = 'jobs-test'
  const dir = agentSessionDir(agentId, home)
  const keys = await generateKeyPair()
  const item = loginItem({ title: 'Acme', urls: ['app.example'], totp: undefined })
  const row = await grantRow(item, keys.publicKey, { revision: 7, scope: { kind: 'login' } })
  const opens: any[] = []
  const uses: any[] = []
  let exporting = false
  let exportChecks = 0
  const api = new HeldApi(async (m, p, b) => {
    if (p === '/agent/grants') {
      if (!exporting) return { body: { grants: [row] } }
      exportChecks++
      await opts.holdGrants?.()
      if (opts.revokedAtExport) return { body: { grants: [] } }
      return { body: { grants: [{ ...row, revision: opts.revisionAtExport ?? row.revision, ...(opts.expiredAtExport ? { expires_at: new Date(Date.now() - 1_000).toISOString() } : {}) }] } }
    }
    if (m === 'POST' && p === '/agent/grants/open') { opens.push(b); exporting = true; return openFrom([row], b) }
    if (m === 'POST' && p === '/agent/uses') { uses.push(b); return { body: {} } }
    if (m === 'POST' && p === '/agent/client') return { body: {} }
    return opts.extra?.(m, p, b)
  })
  const runs: Run[] = []
  const recovery: (() => Promise<string | null>)[] = []
  const signIn = (_item: unknown, o: { signal?: AbortSignal; npmRecovery?: () => Promise<string | null> }) => new Promise<LoginResult>(resolve => {
    if (o.npmRecovery) recovery.push(o.npmRecovery)
    const run: Run = {
      closed: false,
      finish: (r = {}) => { run.closed = true; resolve({ status: 'signed_in', url: 'https://app.example/', title: 'Acme', session: SESSION, ...r } as LoginResult) },
    }
    runs.push(run)
    o.signal?.addEventListener('abort', () => { run.closed = true; resolve({ status: 'needs_user', url: '', title: '', cancelled: true }) }, { once: true })
  })
  const server = buildServer({ api, creds: { apiUrl: '', agentId, name: 'Claude', token: 't', publicKey: keys.publicKey, privateJwk: keys.privateJwk }, sessionHome: home, signIn: signIn as any })
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test', version: '1' })
  await Promise.all([server.connect(a), client.connect(b)])
  const call = (name: string, args: object, signal?: AbortSignal) =>
    client.callTool({ name, arguments: args }, undefined, { signal, timeout: 60 * 60_000 }) as Promise<{ isError?: boolean; content: { text: string }[]; structuredContent?: any }>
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
  return { server, client, call, files, runs, opens, uses, api, item, flush, started, checking, recovery }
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
    expect(t.api.calls.filter(c => c === 'GET /agent/grants')).toHaveLength(2) // before the open, and once to export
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

  it('race: the 2-minute expiry doesn\'t cut a check that is already saving', async () => {
    let release!: () => void
    const held = new Promise<void>(r => { release = r })
    const t = await setup({ holdGrants: () => held })
    const id = await pending(t)
    t.runs[0].finish()
    await vi.advanceTimersByTimeAsync(jobTimes.readyMs - 1_000)
    const c = t.call('check_browser_login', { login_id: id })
    await t.checking()
    // The access check before saving takes longer than the whole 2 minutes.
    await vi.advanceTimersByTimeAsync(jobTimes.readyMs + 5_000)
    release()
    expect((await c).structuredContent).toMatchObject({ status: 'signed_in' })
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
    expect(busy.structuredContent).toMatchObject({ status: 'busy', login_id: id })
    expect(t.opens).toHaveLength(1)
    t.runs[0].finish()
    await t.call('check_browser_login', { login_id: id })
    const next = t.call('browser_login', { account: 'Acme' })
    await t.started(2)
    t.runs[1].finish()
    expect((await next).structuredContent).toMatchObject({ status: 'signed_in' })
  })

  it('a login_id it never gave (or from before a restart) is unknown', async () => {
    const t = await setup()
    const r = await t.call('check_browser_login', { login_id: '00000000-0000-4000-8000-000000000000' })
    expect(r.isError).toBe(true)
    expect(r.structuredContent).toMatchObject({ status: 'unknown' })
  })

  it('the job list itself refuses a second active sign-in', () => {
    const jobs = new LoginJobs<string, string>(async () => null, () => 'crashed')
    jobs.start(() => new Promise(() => {}))
    expect(() => jobs.start(async () => ({ answer: 'x' }))).toThrow(/already running/)
    jobs.closeAll()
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
})
