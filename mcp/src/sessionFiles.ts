import { accessSync, closeSync, constants, fchmodSync, lstatSync, mkdirSync, openSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { windowsSessionFiles } from './windowsSessionFiles.js'

export class NoSessionDir extends Error {
  name = 'NoSessionDir'
  constructor() { super('OTPilot could not verify a private home session folder. Check its ownership and permissions before signing in.') }
}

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
