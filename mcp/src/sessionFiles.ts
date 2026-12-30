import { accessSync, closeSync, constants, fchmodSync, lstatSync, mkdirSync, openSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { windowsSessionFiles } from './windowsSessionFiles.js'

export class NoSessionDir extends Error {
  name = 'NoSessionDir'
  constructor() { super('OTPilot could not verify a private home session folder. Check its ownership and permissions before signing in.') }
}

/**
 * Why a session couldn't be written, as fixed codes: the only thing about the
 * failure that leaves the store (never stderr, a path, a user or a message).
 * `unsafe` (ownership, ACL, link or junction) is a NoSessionDir, the rest a
 * SessionWriteError.
 */
export type SaveCode = 'timeout' | 'no_start' | 'busy' | 'disk_full' | 'denied' | 'unsafe' | 'content' | 'other'

export class SessionWriteError extends Error {
  name = 'SessionWriteError'
  constructor(readonly code: Exclude<SaveCode, 'unsafe'>) { super(`The session could not be written (${code}).`) }
}

/** The code of whatever a write threw. */
export function saveCode(e: unknown): SaveCode {
  if (e instanceof SessionWriteError) return e.code
  if (e instanceof NoSessionDir) return 'unsafe'
  if (e instanceof RangeError) return 'content' // a state too large for one string
  const code = (e as NodeJS.ErrnoException | undefined)?.code
  if (code === 'ENOSPC' || code === 'EDQUOT') return 'disk_full'
  if (code === 'EBUSY' || code === 'EMFILE' || code === 'ENFILE' || code === 'ETXTBSY') return 'busy'
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return 'denied'
  if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') return 'unsafe'
  return 'other'
}

export const saveError = (code: SaveCode) => code === 'unsafe' ? new NoSessionDir() : new SessionWriteError(code)

function privateDirectory(dir: string, create: boolean) {
  const uid = process.getuid?.()
  if (uid === undefined) throw new NoSessionDir()
  if (create) try { mkdirSync(dir, { mode: 0o700 }) } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }
  const st = lstatSync(dir)
  if (!st.isDirectory() || st.uid !== uid || (st.mode & 0o777) !== 0o700) throw new NoSessionDir()
  accessSync(dir, constants.W_OK | constants.X_OK)
}

/** Validate before opening grants. No fallback to a repo, temp dir or symlink. */
export function sessionDir(home = homedir()): string {
  try {
    if (process.platform === 'win32') {
      const root = resolve(home)
      windowsSessionFiles(root)
      return join(root, '.otpilot', 'sessions')
    }
    // Resolve the OS-provided home (which can itself use a system alias), not
    // anything underneath it. Its children can't be replaced by other users.
    const root = realpathSync(home)
    const owner = lstatSync(root)
    if (!owner.isDirectory() || owner.uid !== process.getuid?.() || (owner.mode & 0o022)) throw new NoSessionDir()
    const parent = join(root, '.otpilot')
    const dir = join(parent, 'sessions')
    privateDirectory(parent, true)
    privateDirectory(dir, true)
    return dir
  } catch { throw new NoSessionDir() }
}

export function writeSession(dir: string, state: unknown): string {
  // Production dir already exists. The optional creation is for local callers
  // passing their own private output directory. Refuse symlinks at either end.
  try {
    const parent = dirname(dir)
    if (process.platform === 'win32') {
      if (basename(parent) !== '.otpilot' || basename(dir) !== 'sessions') throw new NoSessionDir()
      const name = `${randomUUID()}.json`
      windowsSessionFiles(dirname(parent), name, JSON.stringify(state))
      return join(dir, name)
    }
    if (basename(parent) === '.otpilot') privateDirectory(parent, false)
    privateDirectory(dir, true)
    const file = join(dir, `${randomUUID()}.json`)
    const fd = openSync(file, 'wx', 0o600)
    try {
      fchmodSync(fd, 0o600) // enforce the documented mode with any umask
      writeFileSync(fd, JSON.stringify(state))
    } catch (e) {
      try { unlinkSync(file) } catch { /* the partial file is still private */ }
      throw e
    } finally { closeSync(fd) }
    return file
  } catch { throw new NoSessionDir() }
}
