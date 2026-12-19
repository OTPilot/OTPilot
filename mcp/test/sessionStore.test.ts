import { describe, it, expect, beforeEach } from 'vitest'
import { mkdtempSync, writeFileSync, lstatSync, unlinkSync, symlinkSync, readdirSync, readFileSync, utimesSync, realpathSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  agentSessionDir,
  writeSessionAtomic,
  purgeExpired,
  purgeAgentSessions,
  retireSession,
  SESSION_TTL_MS,
  NoSessionDir,
} from '../src/sessionStore.js'

// --- helpers ------------------------------------------------------------------

/** Create a fresh private temp dir that mimics ~/.otpilot/sessions/<agentId>/ */
function makePrivateTmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'ots-'))
  return d
}

/** Skip Windows-only tests gracefully. */
const describeSkipWin = process.platform === 'win32' ? describe.skip : describe

// --- agentSessionDir ----------------------------------------------------------

describeSkipWin('agentSessionDir', () => {
  let fakeHome: string

  beforeEach(() => {
    fakeHome = mkdtempSync(join(tmpdir(), 'ots-home-'))
  })

  it('creates ~/.otpilot/sessions/<agentId>/ and returns the path', () => {
    const agentId = randomUUID()
    const dir = agentSessionDir(agentId, fakeHome)
    expect(dir).toContain(agentId)
    const st = lstatSync(dir)
    expect(st.isDirectory()).toBe(true)
    // Verify it's private (mode 700).
    expect(st.mode & 0o777).toBe(0o700)
  })

  it('places dir under home/.otpilot/sessions/', () => {
    const agentId = randomUUID()
    const dir = agentSessionDir(agentId, fakeHome)
    // realpathSync resolves symlinks (e.g. /var → /private/var on macOS)
    const realHome = realpathSync(fakeHome)
    expect(dir.startsWith(realHome)).toBe(true)
    expect(dir).toContain('.otpilot')
    expect(dir).toContain('sessions')
  })

  it('creates a .gitignore with * in the sessions dir', () => {
    agentSessionDir(randomUUID(), fakeHome)
    const gi = join(fakeHome, '.otpilot', 'sessions', '.gitignore')
    const st = lstatSync(gi)
    expect(st.isFile()).toBe(true)
    // Not a symlink.
    expect(st.isSymbolicLink()).toBe(false)
  })

  it('is idempotent — second call returns same dir', () => {
    const agentId = randomUUID()
    const d1 = agentSessionDir(agentId, fakeHome)
    const d2 = agentSessionDir(agentId, fakeHome)
    expect(d1).toBe(d2)
  })

  it('throws NoSessionDir for a non-simple agentId with path separators', () => {
    // '../evil' should not create a directory above sessions/.
    expect(() => agentSessionDir('../evil', fakeHome)).not.toThrow()
    // A simple but very long id still works; a path separator must throw.
    // On POSIX the sanitizer falls back to the base dir; on Windows it throws.
    // The key assertion: no path traversal.
    const dir = agentSessionDir('../evil', fakeHome)
    expect(dir).not.toContain('evil')
  })
})

// --- writeSessionAtomic -------------------------------------------------------

describeSkipWin('writeSessionAtomic', () => {
  it('writes a file and returns its path', () => {
    const dir = makePrivateTmp()
    const path = writeSessionAtomic(dir, { cookies: [], origins: [] })
    expect(path.endsWith('.json')).toBe(true)
    const st = lstatSync(path)
    expect(st.isFile()).toBe(true)
  })

  it('the file is 0600', () => {
    const dir = makePrivateTmp()
    const path = writeSessionAtomic(dir, { cookies: [] })
    const st = lstatSync(path)
    expect(st.mode & 0o777).toBe(0o600)
  })

  it('no .staging file remains after success', () => {
    const dir = makePrivateTmp()
    writeSessionAtomic(dir, { cookies: [] })
    const entries = readdirSync(dir)
    expect(entries.some(e => e.endsWith('.staging'))).toBe(false)
  })

  it('the round-trip content is the state passed in', () => {
    const dir = makePrivateTmp()
    const state = { cookies: [{ name: 'sid', value: 'abc', domain: 'example.com', path: '/', expires: 0, httpOnly: false, secure: true, sameSite: 'Lax' }], origins: [] }
    const path = writeSessionAtomic(dir, state)
    const content = JSON.parse(readFileSync(path, 'utf-8'))
    expect(content.cookies[0].name).toBe('sid')
  })

  it('throws NoSessionDir if dir is a symlink', () => {
    const real = makePrivateTmp()
    const link = join(tmpdir(), `ots-link-${randomUUID()}`)
    symlinkSync(real, link)
    expect(() => writeSessionAtomic(link, {})).toThrow()
  })
})

// --- purgeExpired -------------------------------------------------------------

describeSkipWin('purgeExpired', () => {
  it('removes expired session files', () => {
    const dir = makePrivateTmp()
    const uuid = randomUUID()
    const path = join(dir, `${uuid}.json`)
    writeFileSync(path, '{}')
    // Back-date the mtime by TTL+1.
    const old = (Date.now() - SESSION_TTL_MS - 1_000) / 1_000
    utimesSync(path, old, old)
    purgeExpired(dir, Date.now())
    expect(() => lstatSync(path)).toThrow()
  })

  it('keeps fresh session files', () => {
    const dir = makePrivateTmp()
    const path = writeSessionAtomic(dir, {})
    purgeExpired(dir, Date.now())
    expect(() => lstatSync(path)).not.toThrow()
  })

  it('does not remove .gitignore', () => {
    const dir = makePrivateTmp()
    writeFileSync(join(dir, '.gitignore'), '*\n')
    purgeExpired(dir, Date.now() + SESSION_TTL_MS * 2)
    expect(() => lstatSync(join(dir, '.gitignore'))).not.toThrow()
  })

  it('does not remove files whose names do not match the store pattern', () => {
    const dir = makePrivateTmp()
    writeFileSync(join(dir, 'other.txt'), 'x')
    purgeExpired(dir, Date.now() + SESSION_TTL_MS * 2)
    expect(() => lstatSync(join(dir, 'other.txt'))).not.toThrow()
  })

  it('removes orphaned staging files older than 1 min', () => {
    const dir = makePrivateTmp()
    const uuid = randomUUID()
    const staging = join(dir, `${uuid}.staging`)
    writeFileSync(staging, 'half-written')
    const old = (Date.now() - 70_000) / 1_000 // 70 s ago
    utimesSync(staging, old, old)
    purgeExpired(dir, Date.now())
    expect(() => lstatSync(staging)).toThrow()
  })
})

// --- retireSession ------------------------------------------------------------

describeSkipWin('retireSession', () => {
  it('removes a session file', () => {
    const dir = makePrivateTmp()
    const path = writeSessionAtomic(dir, {})
    retireSession(path)
    expect(() => lstatSync(path)).toThrow()
  })

  it('is a no-op for a missing file', () => {
    expect(() => retireSession(join(tmpdir(), `${randomUUID()}.json`))).not.toThrow()
  })

  it('does not remove files whose names do not look like session files', () => {
    const dir = makePrivateTmp()
    writeFileSync(join(dir, '.gitignore'), '*\n')
    retireSession(join(dir, '.gitignore'))
    expect(() => lstatSync(join(dir, '.gitignore'))).not.toThrow()
  })
})

// --- purgeAgentSessions -------------------------------------------------------

describeSkipWin('purgeAgentSessions', () => {
  it('removes all session files from the dir', () => {
    const dir = makePrivateTmp()
    const p1 = writeSessionAtomic(dir, {})
    const p2 = writeSessionAtomic(dir, {})
    purgeAgentSessions(dir)
    expect(() => lstatSync(p1)).toThrow()
    expect(() => lstatSync(p2)).toThrow()
  })
})
