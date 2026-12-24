// A browser_login the site never answered — ended before the credentials
// opened, or in OTPilot or the browser — is in the activity log too: once,
// under a fixed sentence, named by the login's host. MCP over
// InMemoryTransport, a stand-in API and browser.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeAll, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Api, ApiError } from '../src/api.js'
import { NoBrowser, type LoginResult } from '../src/browser.js'
import { generateKeyPair } from '../src/ecies.js'
import { openRetry, pollEvery } from '../src/grants.js'
import { jobTimes } from '../src/loginJobs.js'
import { buildServer, shutdownServer, wait, whenIdle } from '../src/server.js'
import { NoSessionDir } from '../src/sessionStore.js'
import { grantRow, loginItem, openFrom } from './helpers.js'

type Reply = { status?: number; body: unknown } | undefined
type Handler = (method: string, path: string, body: any) => Reply | Promise<Reply>

const times = { ...jobTimes }
const waitMs = wait.ms
const poll = pollEvery.ms
beforeAll(() => { openRetry.ms = 1 })
let homes: string[] = []
afterEach(() => {
  Object.assign(jobTimes, times)
  wait.ms = waitMs
  pollEvery.ms = poll
  for (const h of homes) rmSync(h, { recursive: true, force: true })
  homes = []
})

const SESSION = { cookies: [{ name: 'session', value: 'signed-in', domain: 'app.example', path: '/', expires: -1, httpOnly: true, secure: true, sameSite: 'Lax' as const }], origins: [] }
const signedIn = async (): Promise<LoginResult> => ({ status: 'signed_in', url: 'https://app.example/', title: 'Acme', session: SESSION }) as LoginResult

type Opts = {
  api?: Handler
  signIn?: () => Promise<LoginResult>
  askEveryTime?: boolean
  /** The login only allows its 2FA code: signing in is asked for. */
  codeOnly?: boolean
  sessionDir?: () => string
  writeSession?: () => string
  /** Answers POST /agent/uses (default: at once). */
  uses?: () => Promise<Reply> | Reply
}

async function setup(opts: Opts = {}) {
  const home = mkdtempSync(join(tmpdir(), 'otpilot-unseen-'))
  homes.push(home)
  const keys = await generateKeyPair()
  // A title and a path that must never reach the log: only the host does.
  const item = loginItem({ title: 'Acme Payroll', urls: ['https://app.example/private/path'], totp: undefined })
  const other = loginItem({ title: 'Acme Wiki', urls: ['wiki.example'], totp: undefined })
  const rows = [
    await grantRow(item, keys.publicKey, { askEveryTime: opts.askEveryTime, scope: opts.codeOnly ? { kind: '2fa' } : { kind: 'login' } }),
    await grantRow(other, keys.publicKey),
  ]
  /** Every POST /agent/uses sent, answered or not. */
  const uses: any[] = []
  class Stand extends Api {
    calls: string[] = []
    async call<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
      this.calls.push(`${method} ${path}`)
      let r: Reply
      if (path === '/agent/uses') { uses.push(body); r = await (opts.uses?.() ?? { body: {} }) }
      else {
        r = await opts.api?.(method, path, body)
        if (!r && path === '/agent/grants') r = { body: { grants: rows } }
        if (!r && path === '/agent/grants/open') r = openFrom(rows, body as { item_ids: string[] })
        if (!r && (path === '/agent/client' || path === '/agent/events')) r = { body: {} }
      }
      if (!r) throw new ApiError(404, { error: 'not found' })
      if ((r.status ?? 200) >= 400) throw new ApiError(r.status!, r.body)
      return { status: r.status ?? 200, body: r.body as T }
    }
  }
  const api = new Stand('http://fake')
  const server = buildServer({
    api, creds: { apiUrl: '', agentId: 'unseen-test', name: 'Claude', token: 't', publicKey: keys.publicKey, privateJwk: keys.privateJwk },
    sessionHome: home, signIn: (opts.signIn ?? signedIn) as any,
    ...(opts.sessionDir ? { sessionDir: opts.sessionDir } : {}),
    ...(opts.writeSession ? { writeSession: opts.writeSession } : {}),
  })
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test', version: '1' })
  await Promise.all([server.connect(a), client.connect(b)])
  const call = (name: string, args: object, signal?: AbortSignal) =>
    client.callTool({ name, arguments: args }, undefined, { signal }) as Promise<{ isError?: boolean; content: { text: string }[]; structuredContent?: any }>
  const login = async (account = 'Acme Payroll') => {
    const r = await call('browser_login', { account })
    await whenIdle(server)
    return r
  }
  return { server, client, call, login, uses, api, item }
}

const attempt = (item: { id: string } | null, why: string) =>
  ({ item_id: item?.id ?? null, action: 'login_attempt', detail: `${item ? 'app.example' : 'Sign-in'} · ${why}` })

/** A server that answers every approval request with `status`. */
const approvals = (status: 'pending' | 'denied'): Handler => (m, p) => {
  if (m === 'POST' && p === '/agent/requests') return { body: { id: 'req-1' } }
  if (p === '/agent/requests/req-1') return { body: { status } }
}

const noFolder = () => { throw new NoSessionDir() }

describe.skipIf(process.platform === 'win32')('sign-ins that never reached the site', () => {
  it('session_error: no private folder, before anything is opened', async () => {
    const t = await setup({ sessionDir: noFolder })
    expect((await t.login()).structuredContent).toMatchObject({ reason: 'session_error' })
    await expect.poll(() => t.uses).toEqual([attempt(t.item, 'no private folder for the session')])
    expect(t.api.calls).not.toContain('POST /agent/grants/open')
  })

  it('session_error without a login to name: "Sign-in", no item, nothing the agent typed', async () => {
    const t = await setup({ sessionDir: noFolder })
    await t.login('https://typed.example/secret?token=1')
    await expect.poll(() => t.uses).toEqual([attempt(null, 'no private folder for the session')])
  })

  it('session_error: the session can\'t be saved after signing in', async () => {
    const t = await setup({ writeSession: noFolder })
    await t.login()
    expect(t.uses).toEqual([attempt(t.item, 'no private folder for the session')])
  })

  it('browser_missing', async () => {
    const t = await setup({ signIn: async () => { throw new NoBrowser() } })
    await t.login()
    expect(t.uses).toEqual([attempt(t.item, 'no browser to sign in with')])
    expect(t.api.calls).not.toContain('POST /agent/events')
  })

  it('browser_error: an unexpected Playwright exception, the support event kept', async () => {
    const t = await setup({ signIn: async () => { throw new Error('page.goto: private https://app.example/x') } })
    await t.login()
    expect(t.uses).toEqual([attempt(t.item, 'the browser failed')])
    expect(t.api.calls).toContain('POST /agent/events')
  })

  it('an answer of OTPilot\'s from the browser step (a bad url) is not logged', async () => {
    const t = await setup({ signIn: async () => { throw new Error('The address is not one of the login’s saved sites over HTTPS.') } })
    await t.login()
    expect(t.uses).toEqual([])
  })

  it('approval_pending: once per request, however often it is waited for', async () => {
    wait.ms = 0
    const t = await setup({ askEveryTime: true, api: approvals('pending') })
    expect((await t.login()).content[0].text).toMatch(/^Waiting for approval/)
    await t.login()
    expect(t.uses).toEqual([attempt(t.item, 'the user hasn\'t approved it yet')])
  })

  it('approval_pending for a login that doesn\'t allow signing in', async () => {
    wait.ms = 0
    const t = await setup({ codeOnly: true, api: approvals('pending') })
    await t.login()
    await t.login()
    expect(t.uses).toEqual([attempt(t.item, 'the user hasn\'t approved it yet')])
  })

  it('approval_pending for an account not allowed yet: "Sign-in", no item', async () => {
    wait.ms = 0
    const t = await setup({ api: approvals('pending') })
    await t.login('Payments console')
    expect(t.uses).toEqual([attempt(null, 'the user hasn\'t approved it yet')])
  })

  it.each([
    ['one use', { askEveryTime: true }],
    ['the account', { codeOnly: true }],
  ] as const)('approval_denied: %s', async (_, opts) => {
    const t = await setup({ ...opts, api: approvals('denied') })
    await t.login()
    expect(t.uses).toEqual([attempt(t.item, 'the user denied it')])
  })

  it.each(['/agent/grants', '/agent/grants/open'])('api_error: a 5xx from %s', async path => {
    const t = await setup({ api: (_, p) => (p === path ? { status: 503, body: {} } : undefined) })
    await t.login()
    // With the list down there is no login to name.
    expect(t.uses).toEqual([attempt(path === '/agent/grants' ? null : t.item, 'OTPilot couldn\'t be reached')])
  })

  it('api_error: the network, and the report failing too is sent once', async () => {
    const offline = () => new Api('http://127.0.0.1:9').get<Reply>('/x')
    const t = await setup({ api: (_, p) => (p === '/agent/grants' ? offline() : undefined), uses: offline })
    await t.login()
    await new Promise(r => setTimeout(r, 50))
    expect(t.uses).toEqual([attempt(null, 'OTPilot couldn\'t be reached')])
  })

  /** A sign-in left waiting for the user's approval, past the first call's answer. */
  async function waiting(opts: Opts = {}) {
    jobTimes.answerMs = 100
    pollEvery.ms = 20
    const t = await setup({ askEveryTime: true, api: approvals('pending'), ...opts })
    const r = await t.call('browser_login', { account: 'Acme Payroll' })
    expect(r.structuredContent).toMatchObject({ status: 'pending' })
    return { t, id: r.structuredContent.login_id as string }
  }

  it('not_started: cancelled by the agent while waiting for the approval', async () => {
    const { t, id } = await waiting()
    await t.call('cancel_browser_login', { login_id: id })
    await whenIdle(t.server)
    expect(t.uses).toEqual([attempt(t.item, 'ended before it started')])
  })

  it('not_started: nobody checks it', async () => {
    jobTimes.idleMs = 100
    const { t } = await waiting()
    await expect.poll(() => t.uses).toEqual([attempt(t.item, 'ended before it started')])
    await whenIdle(t.server)
    expect(t.uses).toHaveLength(1)
  })

  it('not_started: the client closes', async () => {
    const { t } = await waiting()
    await t.client.close()
    await whenIdle(t.server)
    expect(t.uses).toEqual([attempt(t.item, 'ended before it started')])
  })

  it('not_started: the call is cancelled before it answers', async () => {
    pollEvery.ms = 20
    const t = await setup({ askEveryTime: true, api: approvals('pending') })
    const abort = new AbortController()
    const call = t.call('browser_login', { account: 'Acme Payroll' }, abort.signal).catch(e => e)
    await expect.poll(() => t.api.calls).toContain('GET /agent/requests/req-1')
    abort.abort()
    await call
    await expect.poll(() => t.uses).toEqual([attempt(t.item, 'ended before it started')])
    await whenIdle(t.server)
    expect(t.uses).toHaveLength(1)
  })

  it('shutdown waits for a use still being recorded', async () => {
    let release!: () => void
    const held = new Promise<Reply>(r => { release = () => r({ body: {} }) })
    const t = await setup({ uses: () => held })
    expect((await t.call('browser_login', { account: 'Acme Payroll' })).structuredContent).toMatchObject({ status: 'signed_in' })
    let stopped = false
    const stopping = shutdownServer(t.server, 5_000).then(() => { stopped = true })
    await new Promise(r => setTimeout(r, 100))
    expect(stopped).toBe(false)
    release()
    await stopping
    expect(t.uses).toMatchObject([{ action: 'browser_login' }])
  })

  it.each([
    ['an ambiguous account', { account: 'Acme' }],
    ['invalid arguments', { account: '' }],
  ])('not logged: %s', async (_, args) => {
    const t = await setup()
    await t.login(args.account).catch(() => {})
    expect(t.uses).toEqual([])
  })

  it.each([
    [402, '/agent/grants/open'],
    [426, '/agent/grants/open'],
    [401, '/agent/grants'],
    [401, '/agent/grants/open'],
  ] as const)('not logged: %i from %s', async (status, path) => {
    const t = await setup({ api: (_, p) => (p === path ? { status, body: { error: 'no' } } : undefined) })
    expect((await t.login()).isError).toBe(true)
    expect(t.uses).toEqual([])
  })
})
