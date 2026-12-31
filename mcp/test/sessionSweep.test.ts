// The sweeps reach every agent's folder (an earlier connection's sessions have
// no server of their own), and connect removes the ones of the agent it replaces.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  agentSessionDir, purgeExpired, purgeReplacedSessions, SESSION_CLEANUP_INTERVAL_MS,
  SESSION_TTL_MS, startSessionCleanup, writeSessionAtomic,
} from '../src/sessionStore.js'
import * as store from '../src/store.js'

const creds = (agentId: string, name = 'Claude Code') => ({ apiUrl: 'http://x', agentId, name, token: 't', publicKey: 'p', privateJwk: {} })

function aged(dir: string, ageMs: number, ext = 'json') {
  const file = join(dir, `${randomUUID()}.${ext}`)
  writeFileSync(file, '{}', { mode: 0o600 })
  const at = (Date.now() - ageMs) / 1_000
  utimesSync(file, at, at)
  return file
}
const expired = (dir: string) => aged(dir, SESSION_TTL_MS + 60_000)

describe.skipIf(process.platform === 'win32')('sweeping every agent\'s folder', () => {
  let home: string
  let outside: string
  let mine: string
  let sessions: string
  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'ots-sweep-')))
    outside = realpathSync(mkdtempSync(join(tmpdir(), 'ots-outside-')))
    mine = agentSessionDir('mine', home)
    sessions = join(home, '.otpilot', 'sessions')
  })
  afterEach(() => {
    vi.useRealTimers()
    rmSync(home, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  })

  it('removes another agent\'s expired session and orphaned staging file, never a live one', () => {
    const other = agentSessionDir('earlier', home)
    const gone = [expired(other), aged(other, 120_000, 'staging')]
    const kept = [aged(other, SESSION_TTL_MS - 60_000), aged(other, 1_000, 'staging')]
    purgeExpired(mine)
    expect(gone.map(f => existsSync(f))).toEqual([false, false])
    expect(kept.map(f => existsSync(f))).toEqual([true, true])
    expect(existsSync(other)).toBe(true)
  })

  // Before a write, through server.ts: loginJobs.test.ts.
  it('at startup and on the timer', () => {
    const other = agentSessionDir('earlier', home)
    const first = expired(other)
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    const cleanup = startSessionCleanup('mine', home)
    expect(existsSync(first)).toBe(false)
    const second = expired(other)
    vi.advanceTimersByTime(SESSION_CLEANUP_INTERVAL_MS)
    expect(existsSync(second)).toBe(false)
    cleanup.stop()
  })

  it('leaves links, other folders and unknown names alone, and goes on to the rest', () => {
    // A folder that is a link.
    const linked = expired(outside)
    symlinkSync(outside, join(sessions, 'a-link'))
    // A folder that isn't private.
    const open = agentSessionDir('b-open', home)
    const inOpen = expired(open)
    chmodSync(open, 0o755)
    // A name that is no agent id.
    const odd = join(sessions, 'c.backup')
    mkdirSync(odd, { mode: 0o700 })
    const inOdd = expired(odd)
    // Not a folder, and a file that is no session.
    writeFileSync(join(sessions, 'd-file'), 'x')
    const last = agentSessionDir('z-last', home)
    const notes = join(last, 'notes.json')
    writeFileSync(notes, '{}')
    utimesSync(notes, 0, 0)
    const gone = expired(last)

    purgeExpired(mine)
    expect([linked, inOpen, inOdd, notes].map(f => existsSync(f))).toEqual([true, true, true, true])
    expect(existsSync(gone)).toBe(false)
  })

  it('a folder of its own that fails doesn\'t stop the others', () => {
    const own = expired(mine)
    const gone = expired(agentSessionDir('earlier', home))
    chmodSync(mine, 0o755)
    purgeExpired(mine)
    expect(existsSync(own)).toBe(true)
    expect(existsSync(gone)).toBe(false)
  })

  describe('connect again in the same profile', () => {
    let dir: string
    beforeEach(() => {
      dir = store.storeConfig.dir
      store.storeConfig.dir = join(home, 'config')
      store.storeConfig.keychain = false
    })
    afterEach(() => { store.storeConfig.dir = dir; store.storeConfig.keychain = true })
    const purge = (agentId: string) => purgeReplacedSessions(agentId, home)

    it('removes the replaced agent\'s sessions, live ones too, and no other agent\'s', async () => {
      await store.save('default', creds('old'))
      const old = agentSessionDir('old', home)
      const live = writeSessionAtomic(old, {})
      const orphan = aged(old, 120_000, 'staging')
      const writing = aged(old, 1_000, 'staging')
      const kept = writeSessionAtomic(agentSessionDir('codex', home), {})
      await store.saveReplacing('default', creds('new'), purge)
      expect([live, orphan, writing, kept].map(f => existsSync(f))).toEqual([false, false, true, true])
      expect((await store.load('default'))?.agentId).toBe('new')
    })

    it('the replaced agent\'s server, about to write, still saves its session', async () => {
      await store.save('default', creds('old'))
      const old = agentSessionDir('old', home) // prepared for its sign-in
      await store.saveReplacing('default', creds('new'), purge)
      expect(existsSync(writeSessionAtomic(old, {}))).toBe(true)
    })

    it('removes nothing when the new credentials can\'t be saved', async () => {
      await store.save('default', creds('old'))
      const purged = vi.fn()
      chmodSync(join(home, 'config', 'mcp-default.json'), 0o400)
      chmodSync(join(home, 'config', 'profile-default'), 0o400)
      await expect(store.saveReplacing('default', creds('new'), purged)).rejects.toThrow()
      expect(purged).not.toHaveBeenCalled()
    })

    it('connects even when the removal fails, and purges nothing without an earlier agent', async () => {
      const purged = vi.fn(() => { throw new Error('busy') })
      await store.saveReplacing('default', creds('first'), purged)
      expect(purged).not.toHaveBeenCalled()
      await store.saveReplacing('default', creds('second'), purged)
      expect(purged).toHaveBeenCalledWith('first')
      expect((await store.load('default'))?.agentId).toBe('second')
    })

    it('a saved agent id that is no folder name removes nothing', () => {
      const file = expired(sessions)
      purgeReplacedSessions('..', home)
      purgeReplacedSessions('.', home)
      expect(existsSync(file)).toBe(true)
    })
  })
})
