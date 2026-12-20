// browser_login saves a session only for a call that is still wanted: a call
// cancelled while its use is being recorded leaves nothing in the store.
import { createServer, type Server } from 'node:http'
import { mkdtempSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Api, ApiError } from '../src/api.js'
import { buildServer, whenIdle } from '../src/server.js'
import { agentSessionDir } from '../src/sessionStore.js'
import { generateKeyPair } from '../src/ecies.js'
import { grantRow, loginItem, openFrom } from './helpers.js'
import { browserAvailable } from './browserProbe.js'
import { signInFixture } from './signInFixture.js'

const browserOk = process.platform !== 'win32' && await browserAvailable()

/** An Api answered by an async handler, so a call can be held open. */
class HeldApi extends Api {
  constructor(private handler: (method: string, path: string, body: any) => Promise<{ status?: number; body: unknown } | undefined>) { super('http://fake') }
  async call<T>(method: string, path: string, body?: unknown): Promise<{ status: number; body: T }> {
    const r = await this.handler(method, path, body)
    if (!r) throw new ApiError(404, { error: 'not found' })
    if ((r.status ?? 200) >= 400) throw new ApiError(r.status!, r.body)
    return { status: r.status ?? 200, body: r.body as T }
  }
}

let fixture: { base: string; server: Server }
beforeAll(async () => { if (browserOk) fixture = await signInFixture() })
afterAll(async () => { if (fixture) await new Promise<void>(r => fixture.server.close(() => r())) })

async function setup(holdUse: boolean) {
  const home = mkdtempSync(join(tmpdir(), 'otpilot-cancel-'))
  const agentId = 'cancel-test'
  const dir = agentSessionDir(agentId, home)
  const keys = await generateKeyPair()
  const grant = await grantRow(loginItem({ urls: ['127.0.0.1'], totp: undefined }), keys.publicKey)
  let arrived!: () => void
  const useArrived = new Promise<void>(r => { arrived = r })
  let release!: () => void
  const released = new Promise<void>(r => { release = r })
  const api = new HeldApi(async (m, p, b) => {
    if (p === '/agent/grants') return { body: { grants: [grant] } }
    if (m === 'POST' && p === '/agent/grants/open') return openFrom([grant], b)
    if (m === 'POST' && p === '/agent/client') return { body: {} }
    if (m === 'POST' && p === '/agent/uses') {
      if (b.action === 'browser_login') { arrived(); if (holdUse) await released }
      return { body: {} }
    }
    return undefined
  })
  const server = buildServer({ api, creds: { apiUrl: '', agentId, name: 'Claude', token: 't', publicKey: keys.publicKey, privateJwk: keys.privateJwk }, sessionHome: home })
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test', version: '1' })
  await Promise.all([server.connect(a), client.connect(b)])
  const files = () => readdirSync(dir)
  return { home, server, client, files, useArrived, release }
}

describe.skipIf(!browserOk)('browser_login cancellation', () => {
  it('A completed sign-in saves exactly one session file.', async () => {
    const t = await setup(false)
    try {
      const r = await t.client.callTool({ name: 'browser_login', arguments: { account: 'Staging', url: fixture.base } }) as { isError?: boolean; content: { text: string }[] }
      expect(r.isError).toBeFalsy()
      expect(r.content[0].text).toMatch(/^Signed in/)
      expect(t.files().filter(n => n.endsWith('.json'))).toHaveLength(1)
      expect(t.files().filter(n => n.endsWith('.staging'))).toHaveLength(0)
    } finally { await t.client.close(); rmSync(t.home, { recursive: true, force: true }) }
  }, 60_000)

  it('A call cancelled while its use is being recorded saves no session.', async () => {
    const t = await setup(true)
    try {
      const cancel = new AbortController()
      const call = t.client.callTool({ name: 'browser_login', arguments: { account: 'Staging', url: fixture.base } }, undefined, { signal: cancel.signal }).catch(e => e)
      await t.useArrived
      cancel.abort()
      await call
      t.release()
      await whenIdle(t.server)
      expect(t.files().filter(n => n.endsWith('.json'))).toHaveLength(0)
      expect(t.files().filter(n => n.endsWith('.staging'))).toHaveLength(0)
    } finally { t.release(); await t.client.close(); rmSync(t.home, { recursive: true, force: true }) }
  }, 60_000)
})
