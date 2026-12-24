import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { chromium } from 'playwright-core'
import { browserLogin } from '../src/browser.js'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { generateKeyPair } from '../src/ecies.js'
import { openRetry } from '../src/grants.js'
import { buildServer, INSTRUCTIONS, PLATFORM, scrubError, unexpected, wait } from '../src/server.js'
import { FakeApi, grantRow, loginItem, openFrom } from './helpers.js'

beforeAll(() => { openRetry.ms = 1 })

async function connect(grants: object[], extra: (m: string, p: string, b: any) => { status?: number; body: unknown } | undefined = () => undefined, usage: unknown = null, more: object = {}) {
  const keys = await generateKeyPair()
  const rows = await Promise.all(grants.map((g: any) => grantRow(g.item, keys.publicKey, g)))
  const uses: any[] = []
  const opens: any[] = []
  const api = new FakeApi((m, p, b) => {
    if (p === '/agent/grants') return { body: { grants: rows, usage, ...more } }
    if (p === '/agent/uses') { uses.push(b); return { body: { ok: true } } }
    if (p === '/agent/grants/open') { opens.push(b); return extra(m, p, b) ?? openFrom(rows, b) }
    return extra(m, p, b)
  })
  const server = buildServer({ api, creds: { apiUrl: '', agentId: 'a', name: 'Claude Code', token: 't', publicKey: keys.publicKey, privateJwk: keys.privateJwk } })
  const [a, b] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'test', version: '1' })
  await Promise.all([server.connect(a), client.connect(b)])
  const call = async (name: string, args: object = {}) => {
    const r: any = await client.callTool({ name, arguments: args })
    return { text: r.content.map((c: any) => c.text).join('\n'), isError: !!r.isError }
  }
  return { client, call, uses, api, opens }
}

describe('MCP server', () => {
  it('reports the client it runs in once the session starts', async () => {
    const reported: any[] = []
    await connect([], (m, p, b) => { if (p === '/agent/client') { reported.push(b); return { body: { ok: true } } } })
    await expect.poll(() => reported).toEqual([{ name: 'test', version: '1', platform: PLATFORM }])
    expect(PLATFORM).toMatch(/^(darwin|linux|win32) \S+ · Node \d+\.\d+\.\d+$/)
  })

  it('reports an error a tool hit unexpectedly (scrubbed), never its own answers', async () => {
    const events: any[] = []
    let boom: Error | null = null
    const { call } = await connect([{ item: loginItem({ title: 'Staging EU' }) }, { item: loginItem({ title: 'Staging US' }) }], (m, p, b) => {
      if (p === '/agent/events') { events.push(b); return { body: { ok: true } } }
      if (p === '/agent/client') return { body: { ok: true } }
    })
    // An answer of OTPilot's (two accounts match, naming them): not reported.
    const own = await call('run', { command: 'echo hi', env: { X: 'Staging/password' } })
    expect(own).toMatchObject({ isError: true, text: expect.stringContaining('matches several accounts') })
    // The API client failing in a way OTPilot didn't write: reported, without the user's data.
    boom = new TypeError('fetch failed for https://api.otpilot.app/agent/grants (ana@acme.io) at /Users/ana/x')
    const { call: call2 } = await connect([], (m, p, b) => {
      if (p === '/agent/events') { events.push(b); return { body: { ok: true } } }
      if (p === '/agent/requests' && boom) throw boom
      if (p === '/agent/client') return { body: { ok: true } }
    })
    expect((await call2('request_access', { query: 'Bank', reason: 'tests' })).isError).toBe(true)
    await expect.poll(() => events).toEqual([{ kind: 'error', tool: 'request_access', detail: 'TypeError: fetch failed for <url> (<email>) at <path>' }])
  })

  it('tells the agent how to use it, and lists accounts by name only', async () => {
    const { client, call } = await connect([{ item: loginItem({ title: 'GitHub', urls: ['github.com'] }), scope: { kind: '2fa' } }])
    expect(client.getInstructions()).toBe(INSTRUCTIONS)
    const tools = (await client.listTools()).tools.map(t => t.name).sort()
    expect(tools).toEqual(['browser_login', 'cancel_browser_login', 'check_browser_login', 'check_request', 'list_accounts', 'request_access', 'run'])
    const r = await call('list_accounts')
    expect(r.text).toContain('"GitHub" (github.com): 2FA code')
    expect(r.text).not.toContain('JBSWY3DPEHPK3PXP')
  })

  it('gives every tool a title and annotations (what directories review)', async () => {
    const { client } = await connect([])
    const tools = (await client.listTools()).tools
    for (const t of tools) {
      expect(t.title, t.name).toBeTruthy()
      expect(typeof t.annotations?.readOnlyHint, t.name).toBe('boolean')
    }
    expect(tools.find(t => t.name === 'run')?.annotations?.destructiveHint).toBe(true)
  })

  it('the Claude plugin runs this exact version (directories refuse @latest)', async () => {
    const { readFileSync } = await import('node:fs')
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
    const mcp = JSON.parse(readFileSync(new URL('../plugin/.mcp.json', import.meta.url), 'utf8'))
    const plugin = JSON.parse(readFileSync(new URL('../plugin/.claude-plugin/plugin.json', import.meta.url), 'utf8'))
    expect(mcp.mcpServers.otpilot.args).toContain(`@otpilot/mcp@${pkg.version}`)
    expect(plugin.version).toBe(pkg.version)
    expect(readFileSync(new URL('../plugin/README.md', import.meta.url), 'utf8')).toContain(`@otpilot/mcp@${pkg.version}`)
  })

  it('tells the agent once when a newer MCP is out (the client has to restart to load it)', async () => {
    const { VERSION } = await import('../src/api.js')
    const [x, y, z] = VERSION.split('.').map(Number)
    const newer = `${x}.${y}.${z + 1}`
    const { call } = await connect([], undefined, null, { mcp_latest: newer })
    expect((await call('list_accounts')).text).toContain(`OTPilot's MCP server ${newer} is out (this one is ${VERSION})`)
    expect((await call('list_accounts')).text).not.toContain('is out') // once per session
    for (const same of [VERSION, `${x}.${y}.${Math.max(0, z - 1)}`, 'garbage', null]) {
      const { call: c2 } = await connect([], undefined, null, { mcp_latest: same })
      expect((await c2('list_accounts')).text).not.toContain('is out')
    }
  })

  it('compares versions as numbers', async () => {
    const { outdated } = await import('../src/grants.js')
    expect(outdated('0.3.5', '0.3.11')).toBe(true)
    expect(outdated('0.3.11', '0.3.11')).toBe(false)
    expect(outdated('0.4.0', '0.3.11')).toBe(false)
    expect(outdated('0.3.5', null)).toBe(false)
  })

  it('run: env from references, output scrubbed, use reported', async () => {
    const item = loginItem({ title: 'Staging DB' })
    const { call, uses } = await connect([{ item, commands: ['echo'] }])
    const r = await call('run', { command: 'echo "$U:$P"', env: { U: 'Staging DB/username', P: 'Staging DB/password' } })
    expect(r.isError).toBe(false)
    expect(r.text).toContain('exit code: 0')
    expect(r.text).toContain('[REDACTED]:[REDACTED]')
    expect(r.text).not.toContain('hunter2')
    expect(uses).toEqual([{ item_id: item.id, action: 'run', detail: 'echo' }])
    // Not one of its commands.
    const refused = await call('run', { command: 'cat /etc/hosts', env: { P: 'Staging DB/password' } })
    expect(refused.isError).toBe(true)
    expect(refused.text).toMatch(/only be used with echo/)
  })

  it('run: a file field comes as the path of a private temp copy, gone after the command', async () => {
    const pem = '-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW\n-----END OPENSSH PRIVATE KEY-----\n'
    const dataUrl = (name: string, bytes: Buffer) => `data:application/octet-stream;name=${encodeURIComponent(name)};base64,${bytes.toString('base64')}`
    const item = loginItem({
      title: 'Deploy key', type: 'ssh',
      fields: [
        { id: 'privateKey', label: 'Private key', kind: 'file', value: dataUrl('id_ed25519', Buffer.from(pem)) },
        { id: 'c1', label: 'Cert', kind: 'file', custom: true, value: dataUrl('dist.p12', Buffer.from([0, 1, 2, 3, 4])) },
      ],
    })
    const { call } = await connect([{ item, scope: { kind: 'fields', parts: ['f:privateKey', 'f:c1'] } }])
    const r = await call('run', {
      command: 'echo "path=$KEY"; ls -l "$KEY" | cut -c1-10; head -2 "$KEY"; wc -c < "$CERT"; basename "$CERT"',
      env: { KEY: 'Deploy key/@file', CERT: 'Deploy key/Cert' },
    })
    expect(r.isError).toBe(false)
    expect(r.text).toContain('exit code: 0')
    expect(r.text).toContain('-rw-------')
    expect(r.text).toMatch(/^\s*5$/m)
    expect(r.text).toContain('dist.p12')
    expect(r.text).not.toContain('b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ')
    const path = /path=(\S+)/.exec(r.text)![1]
    expect(path.endsWith('/id_ed25519')).toBe(true)
    expect(existsSync(path)).toBe(false)
    // A reference to an item without a file says so (once open: its fields' kinds aren't known before).
    const plain = loginItem({ title: 'Plain', fields: [{ id: 'c1', label: 'Token', value: 'tok-123', custom: true }] })
    const none = await connect([{ item: plain, scope: { kind: 'fields', parts: ['f:c1'] } }])
    const bad = await none.call('run', { command: 'true', env: { K: 'Plain/@file' } })
    expect(bad.isError).toBe(true)
    expect(bad.text).toContain('has no file')
  })

  it('a 2FA-only account gives a code to run; signing in asks the user for its sign-in first', async () => {
    const item = loginItem({ title: 'AWS' })
    const asked: any[] = []
    const { call, opens } = await connect([{ item, scope: { kind: '2fa' } }], (m, p, b) => {
      if (m === 'POST' && p === '/agent/requests') { asked.push(b); return { body: { id: '00000000-0000-4000-8000-00000000000a' } } }
      if (p.startsWith('/agent/requests/')) return { body: { status: 'denied' } }
      return undefined
    })
    const r = await call('browser_login', { account: 'AWS', reason: 'check billing' })
    expect(r.isError).toBe(true)
    expect(r.text).toMatch(/didn't allow its sign-in .* of "AWS"/)
    expect(asked).toEqual([{ query: 'AWS', tool: 'browser_login', reason: 'browser_login: needs its sign-in (username and password) of "AWS"; it may only use its 2FA code now. check billing' }])
    expect(opens).toHaveLength(0) // refused before anything is opened (no use)
    const code = await call('run', { command: 'echo "${#CODE}"', env: { CODE: 'AWS/totp' } })
    expect(code.text).toMatch(/stdout:\n6/)
  })

  it('an ask-every-time account: the agent waits, and is told to ask the user', async () => {
    const item = loginItem({ title: 'Bank' })
    let asked: any = null
    const { call } = await connect([{ item, askEveryTime: true, withheld: true }], (m, p, b) => {
      if (m === 'POST' && p === '/agent/requests') { asked = b; return { body: { id: '00000000-0000-4000-8000-000000000001' } } }
      if (p.startsWith('/agent/requests/')) return { body: { status: 'denied' } }
      return undefined
    })
    const r = await call('run', { command: 'true', env: { P: 'Bank/password' }, reason: 'check balance' })
    expect(asked).toEqual({ item_id: item.id, tool: 'run', reason: 'check balance' })
    expect(r.isError).toBe(true)
    expect(r.text).toMatch(/denied/)
  })

  it('one approval covers every field of an ask-every-time account in a command', async () => {
    const item = loginItem({ title: 'Bank' })
    const keys = await generateKeyPair()
    const held = await grantRow(item, keys.publicKey, { askEveryTime: true, withheld: true })
    const released = await grantRow(item, keys.publicKey, { askEveryTime: true })
    let asks = 0
    let approved = false
    const api = new FakeApi((m, p, body) => {
      if (p === '/agent/grants') return { body: { grants: [held] } }
      if (p === '/agent/grants/open') return openFrom([approved ? released : held], body)
      if (m === 'POST' && p === '/agent/requests') { asks++; return { body: { id: '00000000-0000-4000-8000-000000000003' } } }
      if (p.startsWith('/agent/requests/')) { approved = true; return { body: { status: 'allowed' } } }
      if (p === '/agent/uses') return { body: { ok: true } }
      return undefined
    })
    const server = buildServer({ api, creds: { apiUrl: '', agentId: 'a', name: 'x', token: 't', publicKey: keys.publicKey, privateJwk: keys.privateJwk } })
    const [a, b] = InMemoryTransport.createLinkedPair()
    const c = new Client({ name: 't', version: '1' })
    await Promise.all([server.connect(a), c.connect(b)])
    const r: any = await c.callTool({ name: 'run', arguments: { command: 'echo "$U $P"', env: { U: 'Bank/username', P: 'Bank/password' } } })
    expect(r.isError).toBeFalsy()
    expect(r.content[0].text).toContain('[REDACTED] [REDACTED]')
    expect(asks).toBe(1)
  })

  it('a passing server error doesn\'t end an approval wait', async () => {
    const keys = await generateKeyPair()
    const item = loginItem({ title: 'Bank' })
    const held = await grantRow(item, keys.publicKey, { askEveryTime: true, withheld: true })
    const released = await grantRow(item, keys.publicKey, { askEveryTime: true })
    let polls = 0
    const api = new FakeApi((m, p, body) => {
      if (p === '/agent/grants') return { body: { grants: [held] } }
      if (p === '/agent/grants/open') return openFrom([polls > 1 ? released : held], body)
      if (m === 'POST' && p === '/agent/requests') return { body: { id: '00000000-0000-4000-8000-000000000005' } }
      if (p.startsWith('/agent/requests/')) return ++polls === 1 ? { status: 500, body: { error: 'internal error' } } : { body: { status: 'allowed' } }
      if (p === '/agent/uses') return { body: { ok: true } }
      return undefined
    })
    const server = buildServer({ api, creds: { apiUrl: '', agentId: 'a', name: 'x', token: 't', publicKey: keys.publicKey, privateJwk: keys.privateJwk } })
    const [a, b] = InMemoryTransport.createLinkedPair()
    const c = new Client({ name: 't', version: '1' })
    await Promise.all([server.connect(a), c.connect(b)])
    const r: any = await c.callTool({ name: 'run', arguments: { command: 'true', env: { P: 'Bank/password' } } })
    expect(r.isError).toBeFalsy()
    expect(polls).toBe(2)
  })

  it('a revoked agent waiting for an approval is told to reconnect, not to approve', async () => {
    const keys = await generateKeyPair()
    const held = await grantRow(loginItem({ title: 'Bank' }), keys.publicKey, { askEveryTime: true, withheld: true })
    const api = new FakeApi((m, p) => {
      if (p === '/agent/grants') return { body: { grants: [held] } }
      if (m === 'POST' && p === '/agent/requests') return { body: { id: '00000000-0000-4000-8000-000000000004' } }
      if (p.startsWith('/agent/requests/')) return { status: 401, body: { error: 'unauthorized' } }
      return undefined
    })
    const server = buildServer({ api, creds: { apiUrl: '', agentId: 'a', name: 'x', token: 't', publicKey: keys.publicKey, privateJwk: keys.privateJwk } })
    const [a, b] = InMemoryTransport.createLinkedPair()
    const c = new Client({ name: 't', version: '1' })
    await Promise.all([server.connect(a), c.connect(b)])
    const r: any = await c.callTool({ name: 'run', arguments: { command: 'true', env: { P: 'Bank/password' } } })
    expect(r.content[0].text).toMatch(/no longer connected/)
  })

  it('run: every reference is checked first, then all its accounts open in one request (one use)', async () => {
    const db = loginItem({ title: 'Staging DB' })
    const api = loginItem({ title: 'Stripe', fields: [{ id: 'c1', label: 'Secret key', value: 'sk_test_abc123', custom: true }] })
    const { call, opens, uses, api: fake } = await connect([{ item: db }, { item: api, scope: { kind: 'fields', parts: ['f:c1'] } }])
    const r = await call('run', { command: 'echo "$U $P $K"', env: { U: 'Staging DB/username', P: 'Staging DB/password', K: 'Stripe/Secret key' }, reason: 'deploy' })
    expect(r.isError).toBe(false)
    expect(r.text).toContain('[REDACTED] [REDACTED] [REDACTED]')
    expect(opens).toHaveLength(1)
    expect(opens[0]).toMatchObject({ tool: 'run', item_ids: [db.id, api.id] })
    expect(opens[0].use_id).toMatch(/^[0-9a-f-]{36}$/)
    expect(uses.map(u => u.item_id)).toEqual([db.id, api.id])
    expect(fake.calls.filter(c => c === 'GET /agent/grants')).toHaveLength(1) // one list for the whole call
    // A reference to an account it doesn't have: nothing is opened (the user is asked).
    const bad = await call('run', { command: 'true', env: { P: 'Staging DB/password', X: 'Nope/password' } })
    expect(bad.isError).toBe(true)
    expect(opens).toHaveLength(1)
  })

  it('an account it isn\'t allowed is asked for, waited on, then used; a retry waits for the same request', async () => {
    const keys = await generateKeyPair()
    const item = loginItem({ title: 'GitHub', urls: ['github.com'] })
    const row = await grantRow(item, keys.publicKey)
    const asked: any[] = []
    let status = 'pending'
    const api = new FakeApi((m, p, b) => {
      if (p === '/agent/grants') return { body: { grants: status === 'allowed' ? [row] : [] } }
      if (p === '/agent/grants/open') return openFrom([row], b)
      if (m === 'POST' && p === '/agent/requests') { asked.push(b); return { body: { id: '00000000-0000-4000-8000-00000000000b' } } }
      if (p.startsWith('/agent/requests/')) return { body: { status, item_id: status === 'allowed' ? item.id : null } }
      if (p === '/agent/uses') return { body: { ok: true } }
      return undefined
    })
    const server = buildServer({ api, creds: { apiUrl: '', agentId: 'a', name: 'x', token: 't', publicKey: keys.publicKey, privateJwk: keys.privateJwk } })
    const [a, b] = InMemoryTransport.createLinkedPair()
    const c = new Client({ name: 't', version: '1' })
    await Promise.all([server.connect(a), c.connect(b)])
    wait.ms = 50
    const first: any = await c.callTool({ name: 'run', arguments: { command: 'echo "$T"', env: { T: 'github/password' } } }).finally(() => { wait.ms = 90_000 })
    expect(first.isError).toBe(true)
    expect(first.content[0].text).toMatch(/Waiting for approval: access to "github"/)
    // What to do next: check the request, not call the tool again.
    expect(first.content[0].text).toMatch(/Call check_request with request_id 00000000-0000-4000-8000-00000000000b to see the answer; don't call this tool again until it says allowed\./)
    expect(first.content[0].text).not.toMatch(/then try again/)
    expect(asked).toEqual([{ query: 'github', tool: 'run', reason: 'run: needs the password of "github", which it isn\'t allowed to use.' }])
    status = 'allowed'
    const again: any = await c.callTool({ name: 'run', arguments: { command: 'echo "$T"', env: { T: 'github/password' } } })
    expect(again.isError).toBeFalsy()
    expect(again.content[0].text).toContain('[REDACTED]')
    expect(asked).toHaveLength(1) // the same request, not a second one
  })

  it('each server keeps its own requests: another server asks anew', async () => {
    const asked: any[] = []
    const answer = (m: string, p: string, b: any) => {
      if (m === 'POST' && p === '/agent/requests') { asked.push(b); return { body: { id: `00000000-0000-4000-8000-00000000020${asked.length}` } } }
      if (p.startsWith('/agent/requests/')) return { body: { status: 'pending' } }
      return undefined
    }
    const one = await connect([], answer)
    const two = await connect([], answer)
    wait.ms = 20
    try {
      await one.call('run', { command: 'true', env: { T: 'github/password' } })
      await one.call('run', { command: 'true', env: { T: 'github/password' } })
      expect(asked).toHaveLength(1) // the same server waits for its request
      await two.call('run', { command: 'true', env: { T: 'github/password' } })
      expect(asked).toHaveLength(2) // another server doesn't see it
    } finally { wait.ms = 90_000 }
  })

  it('each server keeps its own "ask every time" approvals waiting', async () => {
    const item = loginItem({ title: 'Bank' })
    const asked: any[] = []
    const answer = (m: string, p: string, b: any) => {
      if (m === 'POST' && p === '/agent/requests') { asked.push(b); return { body: { id: `00000000-0000-4000-8000-00000000030${asked.length}` } } }
      if (p.startsWith('/agent/requests/')) return { body: { status: 'pending' } }
      return undefined
    }
    const one = await connect([{ item, askEveryTime: true, withheld: true }], answer)
    const two = await connect([{ item, askEveryTime: true, withheld: true }], answer)
    wait.ms = 20
    try {
      await one.call('run', { command: 'true', env: { P: 'Bank/password' } })
      await one.call('run', { command: 'true', env: { P: 'Bank/password' } })
      expect(asked).toHaveLength(1)
      await two.call('run', { command: 'true', env: { P: 'Bank/password' } })
      expect(asked).toHaveLength(2)
    } finally { wait.ms = 90_000 }
  })

  it('a custom field labelled "Password" in a fields grant is used as such, not asked for', async () => {
    const item = loginItem({ title: 'Router', fields: [{ id: 'c1', label: 'Password', value: 'router-pw-9', custom: true }] })
    const { call, opens } = await connect([{ item, scope: { kind: 'fields', parts: ['f:c1'] } }])
    const r = await call('run', { command: 'echo "$P"', env: { P: 'Router/Password' } })
    expect(r.isError).toBe(false)
    expect(r.text).toContain('[REDACTED]')
    expect(opens).toHaveLength(1)
  })

  it('a built-in field approved under another label (a wallet\'s "Unlock password") is used, not asked for', async () => {
    const item = loginItem({ title: 'Wallet', fields: [{ id: 'password', label: 'Unlock password', value: 'unlock-77' }] })
    const { call, opens } = await connect([{ item, scope: { kind: 'fields', parts: ['f:password'] } }])
    const r = await call('run', { command: 'echo "$P"', env: { P: 'Wallet/Unlock password' } })
    expect(r.isError).toBe(false)
    expect(opens).toHaveLength(1)
  })

  it('a field missing from the copy is reported to the user; an answered request is never pointed to again', async () => {
    const item = loginItem({ title: 'Vault', totp: null })
    const asked: any[] = []
    const { call } = await connect([{ item }], (m, p, b) => {
      if (m === 'POST' && p === '/agent/requests') { asked.push(b); return { body: { id: `00000000-0000-4000-8000-00000000010${asked.length}` } } }
      if (p.startsWith('/agent/requests/')) return { body: { status: 'denied' } }
      return undefined
    })
    await call('run', { command: 'true', env: { C: 'Vault/totp' } })
    const again = await call('run', { command: 'true', env: { C: 'Vault/totp' } })
    expect(asked).toHaveLength(2)
    expect(again.text).toContain('request 00000000-0000-4000-8000-000000000102')
  })

  it('a field missing from the copy is reported to the user', async () => {
    const item = loginItem({ title: 'Stripe', totp: null })
    const asked: any[] = []
    const { call } = await connect([{ item }], (m, p, b) => {
      if (m === 'POST' && p === '/agent/requests') { asked.push(b); return { body: { id: '00000000-0000-4000-8000-00000000000c' } } }
      return undefined
    })
    const r = await call('run', { command: 'true', env: { C: 'Stripe/totp' } })
    expect(r.isError).toBe(true)
    expect(r.text).toMatch(/no 2FA code available .* OTPilot asked the user to allow it \(request 00000000-0000-4000-8000-00000000000c\)/)
    expect(asked[0]).toMatchObject({ query: 'Stripe', tool: 'run' })
  })

  it('run: an empty field part is refused before opening; a wrong field label is only found after (one open)', async () => {
    const item = loginItem({ title: 'Stripe', fields: [{ id: 'c1', label: 'Secret key', value: 'sk_test_abc123', custom: true }] })
    const { call, opens } = await connect([{ item, scope: { kind: 'fields', parts: ['f:c1'] } }])
    for (const ref of ['Stripe/', 'Stripe/  ']) {
      const r = await call('run', { command: 'true', env: { K: ref } })
      expect(r.isError).toBe(true)
      expect(r.text).toMatch(/field is empty/)
    }
    expect(opens).toHaveLength(0)
    const wrong = await call('run', { command: 'true', env: { K: 'Stripe/Nope key' } })
    expect(wrong.isError).toBe(true)
    expect(wrong.text).toContain('"Nope key"')
    expect(opens).toHaveLength(1)
  })

  it.skipIf(process.platform === 'win32')('a sign-in that ends on a site the login does not cover is recorded with its fixed reason', async ctx => {
    try { await (await chromium.launch({ channel: 'chrome', headless: true })).close() } catch { ctx.skip() }
    const site = createServer(async (req, res) => {
      for await (const _ of req) { /* drain */ }
      const port = (site.address() as { port: number }).port
      res.setHeader('content-type', 'text/html')
      if (req.url === '/login' && req.method === 'POST') {
        res.writeHead(302, { location: `http://localhost:${port}/home`, 'set-cookie': 'session=1; Path=/' }); return res.end()
      }
      if (req.url === '/home') return res.end('<title>Home</title><h1>Dashboard</h1><a href="/logout">Sign out</a>')
      res.end('<title>Acme</title><form method="post" action="/login"><input name="email" type="email" autocomplete="username"><input type="password" name="pw" autocomplete="current-password"><button>Sign in</button></form>')
    })
    await new Promise<void>(resolve => site.listen(0, '127.0.0.1', resolve))
    const home = mkdtempSync(join(tmpdir(), 'otpilot-export-'))
    vi.stubEnv('HOME', home)
    try {
      const port = (site.address() as { port: number }).port
      const { call, uses } = await connect([{ item: loginItem({ title: 'Acme', urls: [`127.0.0.1:${port}/`] }) }])
      const r = await call('browser_login', { account: 'Acme', show_browser: false })
      expect(r.isError).toBe(true)
      expect(uses).toMatchObject([{ action: 'login_attempt', detail: '127.0.0.1 · sign-in ended on an uncovered host' }])
    } finally {
      site.closeAllConnections()
      await new Promise<void>(resolve => site.close(() => resolve()))
      vi.unstubAllEnvs()
      rmSync(home, { recursive: true, force: true })
    }
  }, 30_000)

  it.skipIf(process.platform === 'win32')('a redirect off the login\'s sites before anything is filled is recorded', async ctx => {
    try { await (await chromium.launch({ channel: 'chrome', headless: true })).close() } catch { ctx.skip() }
    const site = createServer((req, res) => {
      const port = (site.address() as { port: number }).port
      if (req.url === '/') { res.writeHead(302, { location: `http://localhost:${port}/elsewhere` }); return res.end() }
      res.setHeader('content-type', 'text/html')
      res.end('<title>Elsewhere</title><h1>Elsewhere</h1>')
    })
    await new Promise<void>(resolve => site.listen(0, '127.0.0.1', resolve))
    const home = mkdtempSync(join(tmpdir(), 'otpilot-export-'))
    vi.stubEnv('HOME', home)
    try {
      const port = (site.address() as { port: number }).port
      const { call, uses } = await connect([{ item: loginItem({ title: 'Acme', urls: [`127.0.0.1:${port}/`] }) }])
      const r = await call('browser_login', { account: 'Acme', show_browser: false })
      expect(r).toMatchObject({ isError: true, text: expect.stringContaining('redirected outside') })
      expect(uses).toMatchObject([{ action: 'login_attempt', detail: '127.0.0.1 · sign-in ended on an uncovered host' }])
    } finally {
      site.closeAllConnections()
      await new Promise<void>(resolve => site.close(() => resolve()))
      vi.unstubAllEnvs()
      rmSync(home, { recursive: true, force: true })
    }
  }, 30_000)

  it.skipIf(process.platform === 'win32')('returns local diagnostics and progress through the MCP transport', async ctx => {
    try { await (await chromium.launch({ channel: 'chrome', headless: true })).close() } catch { ctx.skip() }
    const secretMarker = 'PRIVATE_FIXTURE_MARKER'
    const site = createServer((_req, res) => {
      setTimeout(() => {
        res.setHeader('content-type', 'text/html')
        res.end(`<title>${secretMarker}</title><h1>Verify you are human</h1><p>${secretMarker}</p>`)
      }, 5200)
    })
    await new Promise<void>(resolve => site.listen(0, '127.0.0.1', resolve))
    const home = mkdtempSync(join(tmpdir(), 'otpilot-feedback-'))
    vi.stubEnv('HOME', home)
    try {
      const port = (site.address() as { port: number }).port
      const { client, uses } = await connect([{ item: loginItem({ title: 'Acme', urls: [`127.0.0.1:${port}/`] }) }])
      const progress: unknown[] = []
      const r = await client.callTool({ name: 'browser_login', arguments: {
        account: 'Acme', url: `127.0.0.1:${port}/${secretMarker}?private=${secretMarker}`, show_browser: false,
      } }, undefined, { onprogress: p => { progress.push(p) } })
      expect(r).toMatchObject({ isError: true, content: [{ type: 'text', text: expect.stringMatching(/Could not finish.*bot check/) }],
        structuredContent: { stage: 'find_form', reason: 'captcha', duration_ms: expect.any(Number), visible_state: 'captcha', suggestion: expect.any(String) } })
      expect(progress).toContainEqual(expect.objectContaining({ progress: 1, message: 'Opening the sign-in page.' }))
      expect(uses).toMatchObject([{ action: 'login_attempt', detail: '127.0.0.1 · bot check' }])
      expect(JSON.stringify({ r, progress, uses })).not.toContain(secretMarker)
      await client.close()
    } finally {
      site.closeAllConnections()
      await new Promise<void>(resolve => site.close(() => resolve()))
      vi.unstubAllEnvs()
      rmSync(home, { recursive: true, force: true })
    }
  }, 30_000)

  it.each(['browser', 'opening grants', 'expected'] as const)('browser_login support event: %s', async origin => {
    const home = mkdtempSync(join(process.platform === 'win32' ? homedir() : tmpdir(), 'otpilot-report-'))
    const marker = 'Private Page Evidence https://fixture.example/secret me@fixture.example /users/private/file'
    const item = loginItem({ title: 'Acme', urls: ['127.0.0.1'] })
    const pageError = new Error(`page.goto: ${marker}\nCall log:\n- ${marker}`)
    const goto = vi.fn(async () => { throw pageError })
    const browser = {
      newContext: async () => ({ setDefaultTimeout() {}, newPage: async () => ({ on() {}, goto }) }),
      isConnected: () => true,
      close: async () => {},
    }
    const launch = vi.spyOn(chromium, 'launch').mockResolvedValue(browser as unknown as Awaited<ReturnType<typeof chromium.launch>>)
    vi.stubEnv(process.platform === 'win32' ? 'USERPROFILE' : 'HOME', home)
    const events: unknown[] = []
    try {
      const { client, opens, uses } = await connect([{ item }], (_m, p, body) => {
        if (p === '/agent/events') { events.push(body); return { body: { ok: true } } }
        if (p === '/agent/grants/open' && origin === 'opening grants') throw new TypeError(`fetch failed: ${marker}`)
      })
      try {
        const r = await client.callTool({ name: 'browser_login', arguments: {
          account: 'Acme', show_browser: false, ...(origin === 'expected' ? { url: 'https://other.example' } : {}),
        } })
        expect(opens.length).toBeGreaterThan(0)
        // The browser failing is logged (in fixed words); the other two aren't.
        expect(uses).toEqual(origin === 'browser' ? [{ item_id: item.id, action: 'login_attempt', detail: '127.0.0.1 · the browser failed' }] : [])
        if (origin === 'expected') {
          expect(r).toMatchObject({ isError: true, content: [{ type: 'text', text: expect.stringContaining('not one of the login’s saved sites') }] })
          expect(events).toEqual([])
        } else {
          const browserFailed = origin === 'browser'
          expect(r).toMatchObject({ isError: true, content: [{ type: 'text', text: browserFailed
            ? 'Could not finish signing in: the browser encountered an error.\n[stage=open_page reason=browser_error visible_state=unknown] Next: Check the browser and the saved site. Do not retry automatically.'
            : 'Could not finish signing in: OTPilot encountered an unexpected error before opening the browser.\n[stage=approval reason=approval_not_completed visible_state=unknown] Next: Check the account and any pending permission in OTPilot. Only proceed with the user’s approval.' }],
          structuredContent: { stage: browserFailed ? 'open_page' : 'approval', reason: browserFailed ? 'browser_error' : 'approval_not_completed' } })
          await expect.poll(() => events).toEqual([{ kind: 'error', tool: 'browser_login', detail: browserFailed ? 'page.goto' : 'TypeError' }])
        }
        expect(goto).toHaveBeenCalledTimes(origin === 'browser' ? 1 : 0)
        expect(launch).toHaveBeenCalledTimes(origin === 'browser' ? 1 : 0)
      } finally { await client.close() }
    } finally {
      launch.mockRestore()
      vi.unstubAllEnvs()
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('browser_login opens its account once, with its own use_id', async () => {
    const item = loginItem({ title: 'Acme', urls: ['127.0.0.1'] })
    const { call, opens } = await connect([{ item }], (m, p) => p === '/agent/grants/open' ? { status: 402, body: { error: 'used up', code: 'agent_uses_exhausted' } } : undefined)
    await call('browser_login', { account: 'Acme' })
    await call('browser_login', { account: 'Acme' })
    expect(opens.map(o => o.tool)).toEqual(['browser_login', 'browser_login'])
    expect(opens[0].item_ids).toEqual([item.id])
    expect(opens[0].use_id).not.toBe(opens[1].use_id)
  })

  it('relays the server\'s uses-exhausted message as is, and runs nothing', async () => {
    const error = 'You\'ve used your 10 free agent uses for this month. They renew on Jul 1. Upgrade to Personal for unlimited uses ($3/month or $30/year) at https://otpilot.app/dashboard/billing.'
    const item = loginItem({ title: 'Staging DB' })
    const { call } = await connect([{ item }], (m, p) => p === '/agent/grants/open'
      ? { status: 402, body: { error, code: 'agent_uses_exhausted', used: 10, limit: 10, resets_at: '2026-07-01T00:00:00Z', upgrade_url: 'https://otpilot.app/dashboard/billing', trial_available: false, trial_days: 30 } }
      : undefined)
    for (const [tool, args] of [
      ['run', { command: 'echo ran', env: { P: 'Staging DB/password' } }],
      ['browser_login', { account: 'Staging DB' }],
    ] as const) {
      const r = await call(tool, args)
      expect(r.isError).toBe(true)
      expect(r.text).toBe(`${error} Tell the user this message, with the link. Don't call browser_login or run again before it renews.`)
    }
  })

  it('relays the server\'s out-of-date message', async () => {
    const error = 'This OTPilot MCP is out of date. Restart your AI agent so it runs the latest @otpilot/mcp (npx -y @otpilot/mcp@latest), then try again.'
    const item = loginItem({ title: 'Bank' })
    const { call } = await connect([{ item, askEveryTime: true, withheld: true }], (m, p) => m === 'POST' && p === '/agent/requests'
      ? { status: 426, body: { error, code: 'mcp_outdated' } }
      : undefined)
    const r = await call('run', { command: 'true', env: { P: 'Bank/password' } })
    expect(r.isError).toBe(true)
    expect(r.text).toBe(`${error} Tell the user this message.`)
  })

  it('list_accounts adds the Free plan\'s uses left, on its own line', async () => {
    const notice = 'Free plan: 7 of 10 uses left this month (renews Jul 1).'
    const usage = { used: 3, limit: 10, resets_at: '2026-07-01T00:00:00Z', notice }
    const free = await connect([{ item: loginItem({ title: 'GitHub', urls: ['github.com'] }) }], undefined, usage)
    const r = await free.call('list_accounts')
    expect(r.text.split('\n').at(-1)).toBe(notice)
    expect(r.text).toContain('"GitHub" (github.com)')
    expect(free.opens).toHaveLength(0)
    const none = await connect([], undefined, usage)
    expect((await none.call('list_accounts')).text).toBe(`No accounts allowed yet. Call request_access to ask the user for one.\n${notice}`)
    const paid = await connect([{ item: loginItem({ title: 'GitHub' }) }])
    expect((await paid.call('list_accounts')).text).not.toContain('Free plan')
  })

  it('list_accounts says when a login has no password saved (only when its label says so)', async () => {
    const { call } = await connect([
      { item: loginItem({ title: 'No password' }), label: { hasPassword: false } },
      { item: loginItem({ title: 'With password' }), label: { hasPassword: true } },
      { item: loginItem({ title: 'Older label' }) },
    ])
    const lines = (await call('list_accounts')).text.split('\n')
    expect(lines.find(l => l.includes('"No password"'))).toContain('no password saved: browser_login can fill the username and 2FA only')
    for (const t of ['With password', 'Older label']) {
      const line = lines.find(l => l.includes(`"${t}"`))!
      expect(line).toContain('sign-in (the username, password and 2FA code this login has saved)')
      expect(line).not.toContain('no password')
    }
  })

  it('a provider\'s own login never signs in "with" that provider, even with the box checked in its scope', async () => {
    const google = loginItem({ title: 'Google', urls: ['accounts.google.com'], totp: null })
    const app = loginItem({ title: 'App', urls: ['app.example'], totp: null })
    const youtube = loginItem({ title: 'YouTube', urls: ['youtube.com'], totp: null })
    const keys = await generateKeyPair()
    const rows = await Promise.all([
      grantRow(google, keys.publicKey, { scope: { kind: 'login', sso: ['google'] } }),
      grantRow(app, keys.publicKey, { scope: { kind: 'login', sso: ['google'] } }),
      grantRow(youtube, keys.publicKey, { scope: { kind: 'login', sso: ['google'] } }),
    ])
    const opened: string[][] = []
    const seen: { title: string; ssoAllowed?: string[]; sso?: { provider: string }[] }[] = []
    const api = new FakeApi((m, p, b) => {
      if (p === '/agent/grants') return { body: { grants: rows } }
      if (p === '/agent/grants/open') { opened.push(b.item_ids); return openFrom(rows, b) }
      if (p === '/agent/uses' || p === '/agent/client') return { body: { ok: true } }
    })
    const signIn = async (item: { title: string }, o: { ssoAllowed?: string[]; sso?: { provider: string }[] }) => {
      seen.push({ title: item.title, ssoAllowed: o.ssoAllowed, sso: o.sso })
      return { status: 'needs_user', url: '', title: '', why: 'no_form', note: 'x' }
    }
    const home = mkdtempSync(join(tmpdir(), 'otpilot-own-'))
    const server = buildServer({ api, creds: { apiUrl: '', agentId: 'a', name: 'C', token: 't', publicKey: keys.publicKey, privateJwk: keys.privateJwk }, sessionHome: home, signIn: signIn as never })
    const [a, b] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'test', version: '1' })
    await Promise.all([server.connect(a), client.connect(b)])
    try {
      await client.callTool({ name: 'browser_login', arguments: { account: 'Google' } })
      await client.callTool({ name: 'browser_login', arguments: { account: 'App' } })
      await client.callTool({ name: 'browser_login', arguments: { account: 'YouTube' } })
    } finally { await client.close(); rmSync(home, { recursive: true, force: true }) }
    // Google's own login: no provider to sign in with.
    expect(seen[0]).toMatchObject({ title: 'Google', ssoAllowed: [], sso: [] })
    expect(opened[0]).toEqual([google.id])
    // An app's login still signs in with Google.
    expect(seen[1]).toMatchObject({ title: 'App', ssoAllowed: ['google'], sso: [{ provider: 'google' }] })
    expect(opened[1]).toEqual([app.id, google.id])
    // A login only of Google's other domains (it doesn't sign in on Google's sign-in) may still sign in with Google.
    expect(seen[2]).toMatchObject({ title: 'YouTube', ssoAllowed: ['google'], sso: [{ provider: 'google' }] })
  })

  it('tells the agent what counts on the Free plan', async () => {
    expect(INSTRUCTIONS).toMatch(/browser_login or run call is one of 10 uses a month/)
    expect(INSTRUCTIONS).toMatch(/list_accounts, request_access, check_request, check_browser_login and cancel_browser_login are free/)
    expect(INSTRUCTIONS).toMatch(/relay its message to the user as is/)
    const { client } = await connect([])
    const tools = Object.fromEntries((await client.listTools()).tools.map(t => [t.name, t.description || '']))
    expect(tools.run).toMatch(/one of 10 uses a month/)
    expect(tools.browser_login).toMatch(/one of 10 uses a month/)
    for (const free of ['list_accounts', 'request_access', 'check_request', 'check_browser_login', 'cancel_browser_login']) expect(tools[free]).toMatch(/Never counts as a use/)
  })

  it('request_access waits for the answer and lists the new account', async () => {
    const item = loginItem({ title: 'Cloudflare' })
    let answered = false
    const ctx = await connect([], (m, p) => {
      if (m === 'POST' && p === '/agent/requests') return { body: { id: '00000000-0000-4000-8000-000000000002' } }
      if (p.startsWith('/agent/requests/')) { answered = true; return { body: { status: 'allowed' } } }
      return undefined
    })
    const r = await ctx.call('request_access', { query: 'cloudflare', reason: 'DNS check' })
    expect(answered).toBe(true)
    expect(r.text).toMatch(/^Allowed/)
    void item
  })

  it('a revoked agent is told to reconnect', async () => {
    const { client } = await connect([])
    const api = new FakeApi(() => ({ status: 401, body: { error: 'unauthorized' } }))
    const keys = await generateKeyPair()
    const server = buildServer({ api, creds: { apiUrl: '', agentId: 'a', name: 'x', token: 't', publicKey: keys.publicKey, privateJwk: keys.privateJwk } })
    const [a, b] = InMemoryTransport.createLinkedPair()
    const c = new Client({ name: 't', version: '1' })
    await Promise.all([server.connect(a), c.connect(b)])
    const r: any = await c.callTool({ name: 'list_accounts', arguments: {} })
    expect(r.isError).toBe(true)
    expect(r.content[0].text).toMatch(/no longer connected/)
    void client
  })
})

describe('support reports', () => {
  it.each([false, true])('classifies actual browser startup errors (installed browser fails: %s)', async broken => {
    const launch = vi.spyOn(chromium, 'launch').mockImplementation(async opts => {
      if (opts?.channel === 'chrome' && broken) throw new Error('browserType.launch: Host system is missing dependencies at /private/bin')
      if (opts?.channel) throw new Error(`browserType.launch: Chromium distribution '${opts.channel}' is not found at /private/bin`)
      throw new Error("browserType.launch: Executable doesn't exist at /private/bin")
    })
    try {
      const error = await browserLogin(loginItem({ urls: ['example.com'] }), { show: false }).catch(e => e)
      expect(error).toBeInstanceOf(Error)
      expect(launch).toHaveBeenCalledTimes(3)
      expect(error.message).toMatch(broken ? /missing system dependencies/ : /No browser to sign in with/)
      expect(error.message).not.toContain('/private/bin')
      expect(unexpected(error)).toBe(broken)
    } finally { launch.mockRestore() }
  });
  it('scrubError removes what names the user\'s things', () => {
    expect(scrubError('"GitHub" has no website saved')).toBe('"…" has no website saved')
    expect(scrubError('https://acme.example/login?u=x isn\'t one of "Acme"\'s saved sites')).toBe('<url> isn\'t one of "…"\'s saved sites')
    expect(scrubError('The site sent the browser to evil.example.com, which isn\'t one of "Bank"\'s sites')).toBe('The site sent the browser to <host>, which isn\'t one of "…"\'s sites')
    expect(scrubError("browserType.launch: Executable doesn't exist at C:\\Users\\ana\\AppData\\chrome.exe")).toBe("browserType.launch: Executable doesn't exist at <path>")
    expect(scrubError("locator.fill: waiting for locator('input[name=\"user\"]')")).toBe('locator.fill: waiting for locator("…")')
    expect(scrubError('spawn /Users/ana/bin/uv ENOENT')).toBe('spawn <path> ENOENT')
    expect(scrubError('x'.repeat(400))).toHaveLength(300)
  })

  it('only errors OTPilot didn\'t write are worth reporting', () => {
    expect(unexpected(new Error('No allowed account matches "Bank". Allowed: Staging, Prod.'))).toBe(false)
    expect(unexpected(new Error('browserType.launch: Executable doesn\'t exist'))).toBe(true)
    expect(unexpected(new Error('No browser to sign in with: install Google Chrome'))).toBe(false)
    expect(unexpected(Object.assign(new Error('spawn uv ENOENT'), { code: 'ENOENT' }))).toBe(true)
    expect(unexpected(new TypeError('x is not a function'))).toBe(true)
    expect(unexpected('a string')).toBe(true)
  })
})
