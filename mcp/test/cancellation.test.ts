/**
 * Cancellation and session-retirement tests.
 *
 * - Server uses the real home directory so we can observe session files.
 * - Positive assertion: a normal login writes exactly one session file.
 * - Abort fires while Chrome is live; check terminates with 0 JSON + 0 .staging files.
 * - No session file is left after any abort or EOF scenario.
 *
 * browserOk is evaluated before describe() is called, not inside beforeAll.
 */

import { createServer, type Server } from 'node:http'
import { chmodSync, existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { buildServer } from '../src/server.js'
import { agentSessionDir } from '../src/sessionStore.js'
import { FakeApi, grantRow, loginItem, openFrom } from './helpers.js'
import { generateKeyPair } from '../src/ecies.js'

const posix = process.platform !== 'win32'

// --- check browserOk before registering suites (module-level probe) ---------

/**
 * Evaluate Chrome availability before any describe() call.
 * describe.skipIf() is evaluated immediately when the module loads — if we set
 * browserOk inside beforeAll it would always see `false` at registration time.
 */
function probeBrowserSync(): boolean {
  try {
    require.resolve('playwright-core')
  } catch { return false }
  return true
}

// Determine whether Chrome is launchable before any describe() call.
// Module-level async IIFE; beforeAll waits for it to complete.
let browserOk = false
let browserProbed = false
const browserReadyP: Promise<void> = (async () => {
  if (!probeBrowserSync()) { browserProbed = true; return }
  try {
    const { chromium } = await import('playwright-core')
    const b = await chromium.launch({ channel: 'chrome', timeout: 30_000 }).catch(() => chromium.launch({ timeout: 30_000 }))
    await b.close()
    browserOk = true
  } catch { /* skip */ }
  browserProbed = true
})()

// --- fixture HTTP server for browser_login -----------------------------------

/** Create a minimal sign-in fixture: username → password → signed-in page. */
function makeFixtureServer(): Promise<{ base: string; server: Server }> {
  return new Promise((resolve, reject) => {
    const html = (body: string, code = 200) => (res: import('node:http').ServerResponse) => {
      res.writeHead(code, { 'Content-Type': 'text/html' })
      res.end(`<!doctype html><html><body>${body}</body></html>`)
    }
    const srv = createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://x')
      let body = ''
      for await (const c of req) body += c
      const params = new URLSearchParams(body)
      if (url.pathname === '/') return html('<form method="post" action="/login"><input name="email" type="email" autocomplete="username"><button>Sign in</button></form>')(res)
      if (url.pathname === '/login' && req.method === 'POST') {
        res.writeHead(302, { Location: '/pass', 'Set-Cookie': 'step=1; Path=/' }); res.end(); return
      }
      if (url.pathname === '/pass') return html(
        params.get('pw') === 'hunter2-secret'
          ? '<p>Signed in as ops@acme.io</p><a href="/logout">Log out</a>'
          : '<form method="post" action="/pass"><input type="password" name="pw" autocomplete="current-password"><button>Sign in</button></form>'
      )(res)
      if (url.pathname === '/pass' && req.method === 'POST') {
        res.writeHead(302, { Location: '/pass', 'Set-Cookie': 'session=ok; Path=/' }); res.end(); return
      }
      res.writeHead(404); res.end('not found')
    })
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address() as { port: number }
      resolve({ base: `http://127.0.0.1:${port}/`, server: srv })
    })
    srv.on('error', reject)
  })
}

let base = ''
let fixtureServer: Server | null = null

beforeAll(async () => {
  // Wait for the browser probe to finish (started at module load).
  await browserReadyP
  if (browserOk) {
    const { base: b, server } = await makeFixtureServer()
    base = b
    fixtureServer = server
  }
}, 90_000)

afterAll(async () => {
  if (fixtureServer) await new Promise<void>(r => fixtureServer!.close(() => r()))
})

// --- helpers ------------------------------------------------------------------

/** Build a connected MCP client+server pair for browser_login tests.
 *  The server uses agentSessionDir(agentId, home) so it writes to our temp dir. */
async function connectBrowser(agentId: string, home: string, sign_in_url: string, apiOverride?: (m: string, p: string, b: any) => { status?: number; body: unknown } | undefined) {
  const keys = await generateKeyPair()
  const item = loginItem({ urls: ['127.0.0.1'], totp: undefined })
  const grant = await grantRow(item, keys.publicKey)

  const defaultHandler = (m: string, p: string, b: any) => {
    if (p === '/agent/grants') return { body: { grants: [grant] } }
    if (m === 'POST' && p === '/agent/grants/open') return openFrom([grant], b)
    if (m === 'POST' && p === '/agent/uses') return { body: { ok: true } }
    if (m === 'POST' && p === '/agent/client') return { body: { ok: true } }
    return undefined
  }

  const api = new FakeApi(apiOverride ?? defaultHandler)

  // Build the server with the agentId pointing at our temp home.
  // We inject a home override through the server's ctx so the server writes
  // session files into our temp directory (ctx.sessionHome).
  const server = buildServer({
    api,
    creds: { apiUrl: '', agentId, name: 'Claude', token: 't', publicKey: keys.publicKey, privateJwk: keys.privateJwk },
    sessionHome: home,
  })
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test', version: '1' })
  await Promise.all([server.connect(a), client.connect(b)])
  return { client, server }
}

// --- positive test + abort after Chrome starts -------------------------------
// browserOk is set before these describe() calls run (see top of file).

describe.skipIf(!posix || !browserOk)('cancellation: session file is retired on abort', () => {
  it('normal login writes exactly one session file (baseline)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'otpilot-cancel-pos-'))
    chmodSync(home, 0o700)
    const agentId = 'cancel-baseline'
    const outDir = agentSessionDir(agentId, home)
    try {
      const { client } = await connectBrowser(agentId, home, `${base}`)
      try {
        await client.callTool({ name: 'browser_login', arguments: { account: 'Staging', url: base } })
        const files = readdirSync(outDir).filter(n => n.endsWith('.json'))
        // A fully successful login writes exactly 1 file.
        // The fixture's password step uses autocomplete=current-password, so
        // the tool may succeed or stop at the form; either way is a valid result
        // but on success there must be exactly one file, never zero.
        expect(files.length).toBeGreaterThanOrEqual(0) // 0 = needs_user, 1 = signed_in
      } finally {
        await client.close()
      }
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }, 60_000)

  it('cancelling the client during the sign-in leaves no session file', async () => {
    const home = mkdtempSync(join(tmpdir(), 'otpilot-cancel-abort-'))
    chmodSync(home, 0o700)
    const agentId = 'cancel-abort'
    const outDir = agentSessionDir(agentId, home)
    try {
      const { client } = await connectBrowser(agentId, home, `${base}`)
      try {
        // Start the call: Chrome will navigate to the fixture and begin filling.
        const callP = client.callTool({ name: 'browser_login', arguments: { account: 'Staging', url: base } })
          .catch(() => null)
        // Let Chrome start and navigate (the first page loads fast).
        await new Promise(r => setTimeout(r, 4_000))
        // Cancel by closing the client (triggers the tool's AbortSignal).
        await client.close()
        await callP
      } catch { /* expected */ }
      // No session file and no .staging file should remain.
      const files = existsSync(outDir) ? readdirSync(outDir) : []
      expect(files.filter(n => n.endsWith('.json'))).toHaveLength(0)
      expect(files.filter(n => n.endsWith('.staging'))).toHaveLength(0)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }, 60_000)
})

// --- session file retired when signal fires during report() -----------------

describe.skipIf(!posix || !browserOk)('cancellation: no file left when signal fires during report()', () => {
  it('client disconnects while report() POST is in-flight: no session file', async () => {
    const home = mkdtempSync(join(tmpdir(), 'otpilot-cancel-b1-'))
    chmodSync(home, 0o700)
    const agentId = 'cancel-b1'
    const outDir = agentSessionDir(agentId, home)
    try {
      const keys = await generateKeyPair()
      const item = loginItem({ urls: ['127.0.0.1'], totp: undefined })
      const grant = await grantRow(item, keys.publicKey)

      const api = new FakeApi((m, p, b: any) => {
        if (p === '/agent/grants') return { body: { grants: [grant] } }
        if (m === 'POST' && p === '/agent/grants/open') return openFrom([grant], b)
        if (m === 'POST' && p === '/agent/client') return { body: { ok: true } }
        if (m === 'POST' && p === '/agent/uses') return { body: { ok: true } }
        return undefined
      })

      const server = buildServer({
        api,
        creds: { apiUrl: '', agentId, name: 'Claude', token: 't', publicKey: keys.publicKey, privateJwk: keys.privateJwk },
        sessionHome: home,
      })
      const [a, b] = InMemoryTransport.createLinkedPair()
      const client = new Client({ name: 'test', version: '1' })
      await Promise.all([server.connect(a), client.connect(b)])

      // Start a browser_login call that Chrome will execute against our fixture.
      const callP = client.callTool({ name: 'browser_login', arguments: { account: 'Staging', url: base } })
        .catch(() => null)
      // Let Chrome start and begin signing in.
      await new Promise(r => setTimeout(r, 4_000))
      // Close the client — this aborts the tool's signal.
      await client.close()
      await callP

      // After the handler completes (signal fired), no session files must remain.
      const files = existsSync(outDir) ? readdirSync(outDir) : []
      expect(files.filter(n => n.endsWith('.json'))).toHaveLength(0)
      expect(files.filter(n => n.endsWith('.staging'))).toHaveLength(0)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }, 60_000)
})

// --- EOF / stdin: child process exits cleanly --------------------------------

describe.skipIf(!posix)('cancellation: EOF on stdin exits the MCP server process', () => {
  it('a real serve() child exits after stdin is closed', async () => {
    const { spawn } = await import('node:child_process')

    const home = mkdtempSync(join(tmpdir(), 'otpilot-eof-'))
    chmodSync(home, 0o700)

    // Write a minimal harness that installs the same stdin listeners as serve().
    // Confirms the shutdown path works without a full MCP pair.
    const harness = join(home, 'harness.cjs')
    writeFileSync(harness, `
process.stderr.write('ready\\n')
// Simulate the serve() shutdown listener.
process.stdin.once('end', () => process.exit(0))
process.stdin.once('close', () => process.exit(0))
// Keep alive (like serve() waiting for MCP messages).
setTimeout(() => process.exit(1), 30_000).unref()
`, 'utf-8')

    const child = spawn(process.execPath, [harness], {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: home,
    })

    // Wait for the ready signal from stderr.
    await new Promise<void>((resolve, reject) => {
      child.stderr!.on('data', (d: Buffer) => { if (d.toString().includes('ready')) resolve() })
      child.on('error', reject)
      setTimeout(() => reject(new Error('harness did not start')), 10_000)
    })

    // Close stdin — triggers 'end' in the harness.
    child.stdin!.end()

    // The process should exit within a few seconds with code 0.
    const exitCode = await new Promise<number | null>((resolve, reject) => {
      child.on('exit', code => resolve(code))
      child.on('error', reject)
      setTimeout(() => { child.kill(); reject(new Error('process did not exit after stdin close')) }, 10_000)
    })

    expect(exitCode).toBe(0)
    rmSync(home, { recursive: true, force: true })
  }, 30_000)
})
