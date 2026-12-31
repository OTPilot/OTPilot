import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync, lstatSync, symlinkSync, readdirSync, readFileSync, utimesSync, realpathSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import {
  agentSessionDir,
  writeSessionAtomic,
  purgeExpired,
  purgeAgentSessions,
  retireSession,
  SESSION_TTL_MS,
  NoSessionDir,
  startSessionCleanup,
  SESSION_CLEANUP_INTERVAL_MS,
} from '../src/sessionStore.js'

// Skip Windows-only tests gracefully.
const describeSkipWin = process.platform === 'win32' ? describe.skip : describe

// --- helpers ------------------------------------------------------------------

/** Create a fresh private temp dir that mimics the home root. */
function makeFakeHome(): string {
  return mkdtempSync(join(tmpdir(), 'ots-home-'))
}

/** Create a real agent session dir under a fresh fake home. */
function makeAgentDir(agentId = 'test-agent'): { dir: string; home: string } {
  const home = makeFakeHome()
  const dir = agentSessionDir(agentId, home)
  return { dir, home }
}

// --- agentSessionDir ----------------------------------------------------------

describeSkipWin('agentSessionDir', () => {
  let fakeHome: string

  beforeEach(() => { fakeHome = makeFakeHome() })

  it('creates ~/.otpilot/sessions/<agentId>/ and returns the path', () => {
    const agentId = randomUUID()
    const dir = agentSessionDir(agentId, fakeHome)
    const st = lstatSync(dir)
    expect(st.isDirectory()).toBe(true)
    expect(st.mode & 0o777).toBe(0o700)
  })

  it('places dir under home/.otpilot/sessions/', () => {
    const agentId = randomUUID()
    const dir = agentSessionDir(agentId, fakeHome)
    const realHome = realpathSync(fakeHome)
    expect(dir.startsWith(realHome)).toBe(true)
    expect(dir).toContain('.otpilot')
    expect(dir).toContain('sessions')
    expect(dir).toContain(agentId)
  })

  it('creates a .gitignore with * in the sessions dir', () => {
    agentSessionDir(randomUUID(), fakeHome)
    const gi = join(realpathSync(fakeHome), '.otpilot', 'sessions', '.gitignore')
    const st = lstatSync(gi)
    expect(st.isFile()).toBe(true)
    expect(st.isSymbolicLink()).toBe(false)
    expect(readFileSync(gi, 'utf-8')).toContain('*')
  })

  it('is idempotent — second call returns same dir', () => {
    const agentId = randomUUID()
    const d1 = agentSessionDir(agentId, fakeHome)
    const d2 = agentSessionDir(agentId, fakeHome)
    expect(d1).toBe(d2)
  })

  it('throws NoSessionDir for an invalid agentId (dots, slashes, spaces)', () => {
    expect(() => agentSessionDir('../other', fakeHome)).toThrow(NoSessionDir)
    expect(() => agentSessionDir('has spaces', fakeHome)).toThrow(NoSessionDir)
    expect(() => agentSessionDir('', fakeHome)).toThrow(NoSessionDir)
    expect(() => agentSessionDir('a'.repeat(65), fakeHome)).toThrow(NoSessionDir)
  })

  it('two agents get separate directories (isolation)', () => {
    const dir1 = agentSessionDir('agent-one', fakeHome)
    const dir2 = agentSessionDir('agent-two', fakeHome)
    expect(dir1).not.toBe(dir2)
    writeSessionAtomic(dir1, { cookies: [] })
    const files1 = readdirSync(dir1).filter(n => n.endsWith('.json'))
    const files2 = readdirSync(dir2).filter(n => n.endsWith('.json'))
    expect(files1).toHaveLength(1)
    expect(files2).toHaveLength(0)
  })
})

// --- writeSessionAtomic -------------------------------------------------------

describeSkipWin('writeSessionAtomic', () => {
  it('writes a file and returns its path', () => {
    const { dir } = makeAgentDir()
    const path = writeSessionAtomic(dir, { cookies: [], origins: [] })
    expect(path.endsWith('.json')).toBe(true)
    const st = lstatSync(path)
    expect(st.isFile()).toBe(true)
  })

  it('the file is 0600', () => {
    const { dir } = makeAgentDir()
    const path = writeSessionAtomic(dir, { cookies: [] })
    const st = lstatSync(path)
    expect(st.mode & 0o777).toBe(0o600)
  })

  it('no .staging file remains after success', () => {
    const { dir } = makeAgentDir()
    writeSessionAtomic(dir, { cookies: [] })
    const entries = readdirSync(dir)
    expect(entries.some(e => e.endsWith('.staging'))).toBe(false)
  })

  it('the round-trip content is the state passed in', () => {
    const { dir } = makeAgentDir()
    const state = { cookies: [{ name: 'sid', value: 'abc', domain: 'example.com', path: '/', expires: 0, httpOnly: false, secure: true, sameSite: 'Lax' }], origins: [] }
    const path = writeSessionAtomic(dir, state)
    const content = JSON.parse(readFileSync(path, 'utf-8'))
    expect(content.cookies[0].name).toBe('sid')
  })

  it('throws NoSessionDir if dir is a symlink', () => {
    const { dir } = makeAgentDir()
    // Create a symlink pointing at the real dir.
    const link = join(tmpdir(), `ots-link-${randomUUID()}`)
    symlinkSync(dir, link)
    expect(() => writeSessionAtomic(link, {})).toThrow()
  })
})

// --- purgeExpired -------------------------------------------------------------

describeSkipWin('purgeExpired', () => {
  it('removes expired session files', () => {
    const { dir } = makeAgentDir()
    const uuid = randomUUID()
    const path = join(dir, `${uuid}.json`)
    writeFileSync(path, '{}')
    const old = (Date.now() - SESSION_TTL_MS - 1_000) / 1_000
    utimesSync(path, old, old)
    purgeExpired(dir, Date.now())
    expect(() => lstatSync(path)).toThrow()
  })

  it('keeps fresh session files', () => {
    const { dir } = makeAgentDir()
    const path = writeSessionAtomic(dir, {})
    purgeExpired(dir, Date.now())
    expect(() => lstatSync(path)).not.toThrow()
  })

  it('does not remove .gitignore', () => {
    const { dir, home } = makeAgentDir()
    const gi = join(realpathSync(home), '.otpilot', 'sessions', '.gitignore')
    purgeExpired(dir, Date.now() + SESSION_TTL_MS * 2)
    expect(() => lstatSync(gi)).not.toThrow()
  })

  it('does not remove files whose names do not match the store pattern', () => {
    const { dir } = makeAgentDir()
    writeFileSync(join(dir, 'other.txt'), 'x')
    purgeExpired(dir, Date.now() + SESSION_TTL_MS * 2)
    expect(() => lstatSync(join(dir, 'other.txt'))).not.toThrow()
  })

  it('removes orphaned staging files older than 1 min', () => {
    const { dir } = makeAgentDir()
    const uuid = randomUUID()
    const staging = join(dir, `${uuid}.staging`)
    writeFileSync(staging, 'half-written')
    const old = (Date.now() - 70_000) / 1_000
    utimesSync(staging, old, old)
    purgeExpired(dir, Date.now())
    expect(() => lstatSync(staging)).toThrow()
  })
})

// --- retireSession ------------------------------------------------------------

describeSkipWin('retireSession', () => {
  it('removes a session file', () => {
    const { dir } = makeAgentDir()
    const path = writeSessionAtomic(dir, {})
    retireSession(path)
    expect(() => lstatSync(path)).toThrow()
  })

  it('is a no-op for a missing file', () => {
    const { dir } = makeAgentDir()
    expect(() => retireSession(join(dir, `${randomUUID()}.json`))).not.toThrow()
  })

  it('does not remove files whose names do not look like session files', () => {
    const { dir, home } = makeAgentDir()
    const gi = join(realpathSync(home), '.otpilot', 'sessions', '.gitignore')
    retireSession(gi)
    expect(() => lstatSync(gi)).not.toThrow()
  })
})

// --- purgeAgentSessions -------------------------------------------------------

describeSkipWin('purgeAgentSessions', () => {
  it('removes all session files from the dir', () => {
    const { dir } = makeAgentDir()
    const p1 = writeSessionAtomic(dir, {})
    const p2 = writeSessionAtomic(dir, {})
    purgeAgentSessions(dir)
    expect(() => lstatSync(p1)).toThrow()
    expect(() => lstatSync(p2)).toThrow()
  })
})

// --- the store's directory chain ---------------------------------------------

/**
 * A store whose `sessions` folder is now a link to `target`, where an expired
 * file sits under the same agent id. Returns the paths the store would use.
 */
function linkedStore(agentId: string) {
  const home = makeFakeHome()
  agentSessionDir(agentId, home)
  const sessions = join(realpathSync(home), '.otpilot', 'sessions')
  const target = mkdtempSync(join(tmpdir(), 'ots-target-'))
  mkdirSync(join(target, agentId), { mode: 0o700 })
  const kept = join(target, agentId, `${randomUUID()}.json`)
  writeFileSync(kept, '{}')
  const old = (Date.now() - SESSION_TTL_MS - 60_000) / 1_000
  utimesSync(kept, old, old)
  rmSync(sessions, { recursive: true, force: true })
  symlinkSync(target, sessions)
  const cleanup = () => { rmSync(target, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }) }
  return { dir: join(sessions, agentId), kept, cleanup }
}

describeSkipWin('the session directory chain', () => {
  it('Cleanup preserves files outside the session store.', () => {
    const { dir, kept, cleanup } = linkedStore('chain-purge')
    try {
      purgeExpired(dir)
      purgeAgentSessions(dir)
      retireSession(kept.replace(dirname(kept), dir))
      expect(existsSync(kept)).toBe(true)
    } finally { cleanup() }
  })

  it('Writes are refused when the chain is not the private store.', () => {
    const { dir, kept, cleanup } = linkedStore('chain-write')
    try {
      expect(() => writeSessionAtomic(dir, {})).toThrow(NoSessionDir)
      expect(readdirSync(dirname(kept))).toEqual([basename(kept)])
    } finally { cleanup() }
  })
})

describeSkipWin('startSessionCleanup', () => {
  let fakeHome: string
  beforeEach(() => { fakeHome = makeFakeHome() })
  afterEach(() => { vi.useRealTimers(); rmSync(fakeHome, { recursive: true, force: true }) })
  const unverified = () => { throw new NoSessionDir() }
  const expired = (dir: string) => {
    const file = join(dir, `${randomUUID()}.json`)
    writeFileSync(file, '{}', { mode: 0o600 })
    const old = (Date.now() - SESSION_TTL_MS - 60_000) / 1_000
    utimesSync(file, old, old)
    return file
  }

  it('a folder that can\'t be verified at startup is still swept, now and on the timer', () => {
    const dir = agentSessionDir('late', fakeHome)
    const first = expired(dir)
    vi.useFakeTimers()
    const cleanup = startSessionCleanup('late', fakeHome, unverified)
    expect(existsSync(first)).toBe(false)
    const second = expired(dir)
    vi.advanceTimersByTime(SESSION_CLEANUP_INTERVAL_MS)
    expect(existsSync(second)).toBe(false)
    cleanup.stop()
  })

  it('an invalid agentId starts nothing', () => {
    vi.useFakeTimers()
    startSessionCleanup('../other', fakeHome, unverified)
    expect(vi.getTimerCount()).toBe(0)
  })
})
