// What a failed write leaves and says, with the Windows script replaced by a
// stand-in (the real one is in windowsSessionFiles.test.ts).
import { chmodSync, existsSync, mkdtempSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NoSessionDir, saveCode, saveError, SessionWriteError } from '../src/sessionFiles.js'
import { agentSessionDir, purgeExpired, retireSession, sweepCondemned, writeSessionAtomic } from '../src/sessionStore.js'

const fake = vi.hoisted(() => ({
  /** Stands in for PowerShell. */
  script: undefined as undefined | ((root: string, file: string, agentId: string) => void),
  /** unlink answers EBUSY (another process holds the file). */
  held: false,
  /** What execFileSync throws. */
  exec: undefined as unknown,
}))
vi.mock('../src/windowsSessionFiles.js', async real => {
  const mod = await real<typeof import('../src/windowsSessionFiles.js')>()
  return { windowsSessionFiles: (root: string, file?: string, content?: string, agentId?: string) =>
    fake.script ? fake.script(root, file!, agentId!) : mod.windowsSessionFiles(root, file, content, agentId) }
})
vi.mock('node:child_process', () => ({ execFileSync: () => { throw fake.exec } }))
vi.mock('node:fs', async real => {
  const mod = await real<typeof import('node:fs')>()
  return { ...mod, unlinkSync: (path: string) => {
    if (fake.held) throw Object.assign(new Error('held'), { code: 'EBUSY' })
    mod.unlinkSync(path)
  } }
})

const platform = process.platform
const as = (value: string) => Object.defineProperty(process, 'platform', { value })
let home: string
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'otpilot-write-')) })
afterEach(() => {
  as(platform)
  vi.unstubAllEnvs()
  Object.assign(fake, { script: undefined, held: false, exec: undefined })
  rmSync(home, { recursive: true, force: true })
})

describe.skipIf(platform === 'win32')('a failed session write', () => {
  /** A script killed after it wrote both names. */
  const killed = (dir: () => string) => (_root: string, file: string) => {
    writeFileSync(join(dir(), file), '{"cookies":[]}')
    writeFileSync(join(dir(), file.replace('.json', '.staging')), '{')
    throw saveError('timeout')
  }
  const failure = (dir: string) => {
    try { writeSessionAtomic(dir, {}) } catch (e) { return e }
  }

  it('killed by a timeout with the session already written: both files removed', () => {
    const dir = agentSessionDir('w', home)
    fake.script = killed(() => dir)
    as('win32')
    const e = failure(dir)
    expect(e).toBeInstanceOf(SessionWriteError)
    expect(saveCode(e)).toBe('timeout')
    expect(readdirSync(dir)).toEqual([])
  })

  it('a file still held then goes with the next sweep, whatever its age', () => {
    const dir = agentSessionDir('w', home)
    fake.script = killed(() => dir)
    as('win32')
    fake.held = true
    failure(dir)
    expect(readdirSync(dir)).toHaveLength(2)
    fake.held = false
    purgeExpired(dir)
    expect(readdirSync(dir)).toEqual([])
    expect(existsSync(dir)).toBe(true)
  })

  it('a folder that no longer validates when cleaning up: removed by a later sweep', () => {
    const dir = agentSessionDir('w', home)
    fake.script = (root, file) => {
      try { killed(() => dir)(root, file) } finally {
        renameSync(dir, `${dir}.moved`)
        symlinkSync(`${dir}.moved`, dir)
      }
    }
    as('win32')
    failure(dir)
    purgeExpired(dir)
    expect(readdirSync(`${dir}.moved`)).toHaveLength(2)
    rmSync(dir)
    renameSync(`${dir}.moved`, dir)
    purgeExpired(dir)
    expect(readdirSync(dir)).toEqual([])
  })

  it.each([['the next sweep', purgeExpired], ['the server stopping', () => sweepCondemned()]] as const)('a session that could not be retired goes with %s', (_name, sweep) => {
    const dir = agentSessionDir('w', home)
    const file = writeSessionAtomic(dir, {})
    chmodSync(dir, 0o755)
    retireSession(file)
    sweep(dir)
    expect(existsSync(file)).toBe(true)
    chmodSync(dir, 0o700)
    sweep(dir)
    expect(existsSync(file)).toBe(false)
  })

  it.each([
    [{ code: 'ETIMEDOUT', status: null }, 'timeout'],
    [{ code: 'ENOENT' }, 'no_start'],
    [{ status: 40 }, 'unsafe'],
    [{ status: 41 }, 'denied'],
    [{ status: 42 }, 'busy'],
    [{ status: 43 }, 'disk_full'],
    [{ status: 44 }, 'content'],
    [{ status: 45 }, 'other'],
    [{ status: 1 }, 'other'],
  ] as const)('PowerShell failing as %o is %s, and nothing else of the error is kept', (thrown, code) => {
    const dir = agentSessionDir('w', home)
    vi.stubEnv('SystemRoot', 'C:\\Windows')
    fake.exec = Object.assign(new Error('private stderr C:\\Users\\ana'), thrown, { stderr: Buffer.from('private') })
    as('win32')
    const e = failure(dir) as Error
    expect(saveCode(e)).toBe(code)
    expect(e).toBeInstanceOf(code === 'unsafe' ? NoSessionDir : SessionWriteError)
    expect(`${e.message} ${e.stack}`).not.toMatch(/private stderr|Users\\ana/)
  })

  it('a state too large to serialize is `content`', () => {
    const dir = agentSessionDir('w', home)
    const state = { toJSON() { throw new RangeError('Invalid string length') } }
    expect(() => writeSessionAtomic(dir, state)).toThrow(/\(content\)/)
  })
})
