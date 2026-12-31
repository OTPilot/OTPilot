// The real `connect` command: it removes the sessions of the agent it replaces.
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { agentSessionDir, writeSessionAtomic } from '../src/sessionStore.js'
import * as store from '../src/store.js'

describe.skipIf(process.platform === 'win32')('connect', () => {
  const before = { home: process.env.HOME, argv: process.argv, dir: store.storeConfig.dir }
  let home: string
  afterEach(() => {
    process.env.HOME = before.home
    process.argv = before.argv
    store.storeConfig.dir = before.dir
    store.storeConfig.keychain = true
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    rmSync(home, { recursive: true, force: true })
  })

  it('removes the replaced agent\'s sessions once the new credentials are saved', async () => {
    home = mkdtempSync(join(tmpdir(), 'ots-connect-'))
    process.env.HOME = home
    store.storeConfig.dir = join(home, 'config')
    store.storeConfig.keychain = false
    await store.save('default', { apiUrl: 'http://api.test', agentId: 'old-agent', name: 'Test', token: 't', publicKey: 'p', privateJwk: {} })
    const old = agentSessionDir('old-agent', home)
    const session = writeSessionAtomic(old, {})
    vi.stubGlobal('fetch', vi.fn(async (url: unknown) => Response.json(String(url).endsWith('/agents/pair')
      ? { id: 'new-agent', pair_secret: 's', connect_url: 'http://api.test/c', expires_in: 60 }
      : { status: 'active', token: 'otpa_test' })))
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    process.argv = ['node', 'cli.js', 'connect', '--name', 'Test', '--profile', 'default', '--no-open', '--api', 'http://api.test']
    await import('../src/cli.js')
    await vi.waitFor(() => expect(existsSync(session)).toBe(false), { timeout: 10_000 })
    expect((await store.load('default'))?.agentId).toBe('new-agent')
  }, 20_000)
})
