// The real CLI (`serve` over stdio): when its client goes away (stdin ends),
// it stops within a limit, closes the browser it opened and saves nothing.
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { generateKeyPair } from '../src/ecies.js'
import { SHUTDOWN_WAIT_MS } from '../src/server.js'
import { grantRow, loginItem, openFrom } from './helpers.js'
import { browserAvailable } from './browserProbe.js'
import { signInFixture } from './signInFixture.js'

const browserOk = process.platform !== 'win32' && await browserAvailable()
const root = join(__dirname, '..')
const cli = join(root, 'dist', 'cli.js')

let site: { base: string; server: Server }
let waiting: () => void = () => {}
beforeAll(async () => {
  if (!browserOk) return
  execFileSync(process.execPath, [createRequire(import.meta.url).resolve('typescript/bin/tsc'), '-p', 'tsconfig.json'], { cwd: root })
  site = await signInFixture(() => waiting())
}, 120_000)
afterAll(async () => { if (site) await new Promise<void>(r => site.server.close(() => r())) })

/** A local OTPilot API whose access check before saving a session (GET /agent/grants after the open) is held until released. */
async function fakeApi(grant: object, onExport: () => void) {
  let release!: () => void
  const released = new Promise<void>(r => { release = r })
  let opened = false
  const server = createServer(async (req, res) => {
    let data = ''
    for await (const c of req) data += c
    const body = data ? JSON.parse(data) : {}
    const send = (r: { status?: number; body: unknown }) => { res.writeHead(r.status ?? 200, { 'content-type': 'application/json' }); res.end(JSON.stringify(r.body)) }
    if (req.url === '/agent/grants') {
      if (opened) { onExport(); await released }
      return send({ body: { grants: [grant] } })
    }
    if (req.url === '/agent/grants/open') { opened = true; return send(openFrom([grant as never], body)) }
    send({ body: {} })
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, release, close: () => { release(); server.closeAllConnections(); server.close() } }
}

/** `otpilot-mcp serve` in a temporary home, with a test profile pointing at `apiUrl`. */
async function startCli(apiUrl: string, keys: Awaited<ReturnType<typeof generateKeyPair>>) {
  const home = mkdtempSync(join(tmpdir(), 'otpilot-cli-'))
  const agentId = 'cli-test'
  const profile = `test-${randomUUID().slice(0, 8)}`
  const config = join(home, '.config', 'otpilot')
  mkdirSync(config, { recursive: true, mode: 0o700 })
  writeFileSync(join(config, `mcp-${profile}.json`), JSON.stringify({ apiUrl, agentId, name: 'Test', token: 't', publicKey: keys.publicKey, privateJwk: keys.privateJwk }), { mode: 0o600 })
  const child = spawn(process.execPath, [cli, 'serve'], { cwd: home, env: { ...process.env, HOME: home, OTPILOT_PROFILE: profile }, stdio: ['pipe', 'pipe', 'pipe'] })
  const exited = new Promise<number | null>(r => child.once('exit', code => r(code)))
  const send = (msg: object) => child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`)
  send({ id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })
  await new Promise<void>((resolve, reject) => {
    let out = ''
    child.stdout!.on('data', d => { out += d; if (out.includes('"id":1')) resolve() })
    child.once('exit', () => reject(new Error('the CLI exited before answering')))
  })
  send({ method: 'notifications/initialized' })
  const store = join(home, '.otpilot', 'sessions', agentId)
  return { child, exited, send, home, store }
}

const stillRunning = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
const within = <T>(p: Promise<T>, ms: number) => Promise.race([p, new Promise<never>((_, j) => setTimeout(() => j(new Error(`not within ${ms} ms`)), ms))])
const children = (pid: number) => { try { return execFileSync('pgrep', ['-P', String(pid)], { encoding: 'utf8' }).split('\n').filter(Boolean).map(Number) } catch { return [] } }

describe.skipIf(!browserOk)('otpilot-mcp serve: stdin closed', () => {
  let child: ChildProcess | undefined
  let cleanup: (() => void)[] = []
  afterAll(() => { child?.kill('SIGKILL'); cleanup.forEach(f => f()) })

  it('No session is saved when stdin closes while the access is checked before saving.', async () => {
    const keys = await generateKeyPair()
    let used!: () => void
    const use = new Promise<void>(r => { used = r })
    const api = await fakeApi(await grantRow(loginItem({ urls: ['127.0.0.1'], totp: undefined }), keys.publicKey), used)
    const cli = await startCli(api.url, keys)
    child = cli.child
    cleanup.push(api.close, () => rmSync(cli.home, { recursive: true, force: true }))
    cli.send({ id: 2, method: 'tools/call', params: { name: 'browser_login', arguments: { account: 'Staging', url: site.base } } })
    await within(use, 60_000)
    cli.child.stdin!.end()
    // The check stays unanswered well past the CLI's shutdown limit (8 s).
    const code = await within(cli.exited, 12_000)
    expect(code).toBe(0)
    api.release()
    const left = existsSync(cli.store) ? readdirSync(cli.store) : []
    expect(left.filter(n => n.endsWith('.json') || n.endsWith('.staging'))).toEqual([])
  }, 90_000)

  it('The browser it opened is gone once the CLI exits.', async () => {
    const keys = await generateKeyPair()
    const api = await fakeApi(await grantRow(loginItem({ urls: ['127.0.0.1'], totp: undefined }), keys.publicKey), () => {})
    const cli = await startCli(api.url, keys)
    child = cli.child
    cleanup.push(api.close, () => rmSync(cli.home, { recursive: true, force: true }))
    const asked = new Promise<void>(r => { waiting = r })
    cli.send({ id: 2, method: 'tools/call', params: { name: 'browser_login', arguments: { account: 'Staging', url: `${site.base}wait` } } })
    await within(asked, 60_000)
    const browsers = children(cli.child.pid!)
    expect(browsers.length).toBeGreaterThan(0)
    expect(browsers.every(stillRunning)).toBe(true)
    cli.child.stdin!.end()
    expect(SHUTDOWN_WAIT_MS).toBeGreaterThan(6_000)
    // Before the shutdown limit (8 s): the cancelled sign-in closed its browser and ended.
    expect(await within(cli.exited, 6_000)).toBe(0)
    await expect.poll(() => browsers.filter(stillRunning), { timeout: 5_000 }).toEqual([])
  }, 90_000)
})

describe.skipIf(!browserOk)('otpilot-mcp serve: stopped with a use still being recorded', () => {
  /** A sign-in answered while POST /agent/uses takes `delayMs` (Infinity: never answers), then `stop`. */
  async function signInThenStop(delayMs: number, stop: (child: ChildProcess) => void) {
    const keys = await generateKeyPair()
    const grant = await grantRow(loginItem({ urls: ['127.0.0.1'], totp: undefined }), keys.publicKey)
    const recorded: any[] = []
    let asked = 0
    const server = createServer(async (req, res) => {
      let data = ''
      for await (const c of req) data += c
      const send = (r: { status?: number; body: unknown }) => { res.writeHead(r.status ?? 200, { 'content-type': 'application/json' }); res.end(JSON.stringify(r.body)) }
      if (req.url === '/agent/grants') return send({ body: { grants: [grant] } })
      if (req.url === '/agent/grants/open') return send(openFrom([grant as never], JSON.parse(data)))
      if (req.url === '/agent/uses') {
        asked++
        if (delayMs === Infinity) return
        await new Promise(r => setTimeout(r, delayMs))
        if (!req.socket.destroyed) recorded.push(JSON.parse(data))
        return send({ body: {} })
      }
      send({ body: {} })
    })
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()))
    const cli = await startCli(`http://127.0.0.1:${(server.address() as { port: number }).port}`, keys)
    try {
      let out = ''
      const answered = new Promise<void>(r => cli.child.stdout!.on('data', d => { out += d; if (out.includes('"id":2')) r() }))
      cli.send({ id: 2, method: 'tools/call', params: { name: 'browser_login', arguments: { account: 'Staging', url: site.base } } })
      await within(answered, 60_000)
      expect(out).toContain('Signed in to the website')
      await expect.poll(() => asked).toBe(1)
      const stopped = Date.now()
      stop(cli.child)
      const code = await within(cli.exited, SHUTDOWN_WAIT_MS + 2_000)
      return { code, took: Date.now() - stopped, recorded }
    } finally {
      cli.child.kill('SIGKILL')
      server.closeAllConnections()
      server.close()
      rmSync(cli.home, { recursive: true, force: true })
    }
  }

  it('stdin closed: the successful sign-in is still recorded', async () => {
    const r = await signInThenStop(1500, c => c.stdin!.end())
    expect(r.code).toBe(0)
    await expect.poll(() => r.recorded).toMatchObject([{ action: 'browser_login', detail: '127.0.0.1' }])
  }, 90_000)

  it('SIGTERM: it is recorded too', async () => {
    const r = await signInThenStop(1500, c => c.kill('SIGTERM'))
    expect(r.code).toBe(0)
    await expect.poll(() => r.recorded).toMatchObject([{ action: 'browser_login' }])
  }, 90_000)

  it('/agent/uses never answering: it exits 0 at the limit', async () => {
    const r = await signInThenStop(Infinity, c => c.stdin!.end())
    expect(r.code).toBe(0)
    expect(r.took).toBeGreaterThanOrEqual(SHUTDOWN_WAIT_MS - 500)
    expect(r.recorded).toEqual([])
  }, 90_000)
})

describe.skipIf(!browserOk)('otpilot-mcp status', () => {
  it('prints this MCP\'s version (package.json) before the agent', async () => {
    const keys = await generateKeyPair()
    const home = mkdtempSync(join(tmpdir(), 'otpilot-cli-'))
    try {
      const profile = `test-${randomUUID().slice(0, 8)}`
      const config = join(home, '.config', 'otpilot')
      mkdirSync(config, { recursive: true, mode: 0o700 })
      // An API nobody answers: status still says who it is and which version runs.
      writeFileSync(join(config, `mcp-${profile}.json`), JSON.stringify({ apiUrl: 'http://127.0.0.1:9', agentId: 'status-test', name: 'Status test', token: 't', publicKey: keys.publicKey, privateJwk: keys.privateJwk }), { mode: 0o600 })
      const out = await new Promise<string>((resolve, reject) => {
        const child = spawn(process.execPath, [cli, 'status'], { cwd: home, env: { ...process.env, HOME: home, OTPILOT_PROFILE: profile }, stdio: ['ignore', 'pipe', 'pipe'] })
        let text = ''
        child.stdout!.on('data', d => { text += d }); child.stderr!.on('data', d => { text += d })
        child.once('error', reject)
        child.once('exit', () => resolve(text))
      })
      const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
      const lines = out.split('\n')
      expect(lines[0]).toBe(`OTPilot MCP ${version}`)
      expect(lines[1]).toMatch(/^"Status test" \(profile test-/)
    } finally { rmSync(home, { recursive: true, force: true }) }
  }, 30_000)
})
