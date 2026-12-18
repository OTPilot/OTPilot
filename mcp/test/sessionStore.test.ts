import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { agentSessionDir, purgeExpired, purgeAgentSessions, writeSessionAtomic, SESSION_TTL_MS, NoSessionDir } from '../src/sessionStore.js'

// Skip on Windows: POSIX-specific permission tests are not applicable.
const posix = process.platform !== 'win32'

describe.skipIf(!posix)('sessionStore (POSIX)', () => {
  let home: string
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'otpilot-store-test-'))
    // Make it look like a private home dir.
    chmodSync(home, 0o700)
  })
  afterEach(() => { rmSync(home, { recursive: true, force: true }) })

  it('creates per-agent subdirectory under ~/.otpilot/sessions/<agentId>/', () => {
    const dir = agentSessionDir('agent-abc', home)
    expect(dir).toContain('agent-abc')
    expect(dir).toContain('.otpilot')
    expect(existsSync(dir)).toBe(true)
    // Must be 0700
    expect(lstatSync(dir).mode & 0o777).toBe(0o700)
  })

  it('places the directory outside cwd even when cwd is writable', () => {
    const dir = agentSessionDir('agent-xyz', home)
    // The dir is under the given home (resolve symlinks for comparison on macOS)
    const realHome = realpathSync(home)
    expect(dir.startsWith(realHome)).toBe(true)
    // Not inside any cwd-relative path
    const realCwd = realpathSync(process.cwd())
    expect(dir.startsWith(realCwd + '/')).toBe(false)
  })

  it('writes a .gitignore with * inside sessions/', () => {
    agentSessionDir('agent-gi', home)
    const gi = join(home, '.otpilot', 'sessions', '.gitignore')
    expect(existsSync(gi)).toBe(true)
    expect(readFileSync(gi, 'utf8').trim()).toBe('*')
  })

  it('writes sessions atomically (staging + rename)', () => {
    const dir = agentSessionDir('agent-atomic', home)
    const state = { cookies: [{ name: 'token', value: 'secret' }], origins: [] }
    const file = writeSessionAtomic(dir, state)
    expect(existsSync(file)).toBe(true)
    expect(file.endsWith('.json')).toBe(true)
    // No .staging file should remain
    const entries = readdirSync(dir).filter(n => n.endsWith('.staging'))
    expect(entries).toHaveLength(0)
    // Content is the state
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(state)
    // File mode is 0600
    expect(lstatSync(file).mode & 0o777).toBe(0o600)
  })

  it('verifies permissions on pre-existing directories', () => {
    // Create the dir manually with wrong permissions
    const parent = join(home, '.otpilot')
    const dir = join(parent, 'sessions')
    const agentDir = join(dir, 'agent-bad')
    mkdirSync(agentDir, { recursive: true })
    chmodSync(agentDir, 0o755) // too permissive
    // Should throw because the dir is not 0700
    expect(() => agentSessionDir('agent-bad', home)).toThrow(NoSessionDir)
  })

  it('rejects symlinks in the session path', () => {
    // Create a symlink where the agent dir should be
    const parent = join(home, '.otpilot')
    const sessDir = join(parent, 'sessions')
    agentSessionDir('dummy', home) // create parent dirs
    const target = mkdtempSync(join(tmpdir(), 'otpilot-symlink-target-'))
    chmodSync(target, 0o700)
    const link = join(sessDir, 'agent-sym')
    symlinkSync(target, link)
    // lstatSync will see it as a symlink, not a directory → NoSessionDir
    expect(() => agentSessionDir('agent-sym', home)).toThrow(NoSessionDir)
    rmSync(target, { recursive: true, force: true })
  })

  it('TTL and purgeExpired: removes expired files and staging orphans, keeps fresh ones', () => {
    const dir = agentSessionDir('agent-ttl', home)
    const now = Date.now()

    // Write a session file and backdate its mtime via the name (we set mtime via utime)
    const expiredFile = join(dir, 'expired.json')
    const freshFile = join(dir, 'fresh.json')
    const stagingFile = join(dir, 'orphan.staging')
    writeFileSync(expiredFile, '{}')
    writeFileSync(freshFile, '{}')
    writeFileSync(stagingFile, '{}')

    // Backdate the expired file by modifying its mtime via POSIX (using utimes workaround)
    const expiredMtime = (now - SESSION_TTL_MS - 1000) / 1000
    utimesSync(expiredFile, expiredMtime, expiredMtime)

    // Fresh file is recent (default mtime = now)
    purgeExpired(dir, now)

    expect(existsSync(expiredFile)).toBe(false)
    expect(existsSync(stagingFile)).toBe(false)
    expect(existsSync(freshFile)).toBe(true)
  })

  it('purgeAgentSessions deletes all session files for an agent', () => {
    const dir = agentSessionDir('agent-purge', home)
    writeSessionAtomic(dir, { cookies: [], origins: [] })
    writeSessionAtomic(dir, { cookies: [], origins: [] })
    expect(readdirSync(dir).filter(n => n.endsWith('.json'))).toHaveLength(2)
    purgeAgentSessions(dir)
    // Dir may be removed or be empty
    if (existsSync(dir)) {
      expect(readdirSync(dir).filter(n => n.endsWith('.json'))).toHaveLength(0)
    }
  })

  it('no OTPILOT_SESSION_TTL env var: TTL is the fixed 1 h constant', () => {
    // The TTL must not read from env
    expect(SESSION_TTL_MS).toBe(60 * 60 * 1000)
    expect(process.env.OTPILOT_SESSION_TTL).toBeUndefined()
  })
})
