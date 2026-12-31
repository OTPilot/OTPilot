/**
 * Private session storage: ~/.otpilot/sessions/<agentId>/
 *
 * Each session file is a Playwright storageState JSON written atomically
 * (staging → rename) so a crash between the two leaves at most a staging
 * file, never a partial session. The filename is a random UUID with no title
 * or account id; the TTL is encoded in the mtime and checked on every read.
 *
 * TTL is a fixed 1 h. Making it configurable (via agent settings in OTPilot,
 * not an env var) is left for a future release.
 *
 * A sweep covers every agent's folder, not only this server's: each `connect`
 * is a new agentId, so an earlier connection's files have no server of their
 * own left to remove them. Age is the only reason to delete another agent's
 * file (it may have a server running now).
 *
 * Cleanup runs:
 *   - at serve() startup (initial sweep)
 *   - every SESSION_CLEANUP_INTERVAL_MS (10 min) while serve() runs
 *   - before each write (purgeExpired)
 *
 * Validate the session directory chain before writes and cleanup.
 */

import {
  accessSync,
  closeSync,
  constants,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { windowsSessionFiles } from './windowsSessionFiles.js'

export { NoSessionDir } from './sessionFiles.js'
import { checkCode, NoSessionDir, saveCode, saveError, type SaveCode } from './sessionFiles.js'
export { saveCode, SessionWriteError, type SaveCode } from './sessionFiles.js'

/** Session TTL: 1 hour. Configurable via OTPilot agent settings is a future feature. */
export const SESSION_TTL_MS = 60 * 60 * 1000

/** Minimum age for a .staging file before it's considered orphaned and deleted. */
const STAGING_MIN_AGE_MS = 60_000

/** Cleanup interval while serve() is running. */
export const SESSION_CLEANUP_INTERVAL_MS = 10 * 60 * 1000

/**
 * Maximum time a browser_login may stay open from when credentials were opened.
 * Aligned with REPLAY_MINUTES (api/src/routes/agents.rs).
 */
export const SESSION_SAFETY_CAP_MS = 10 * 60 * 1000

// ─── POSIX helpers ────────────────────────────────────────────────────────────

function privateDirectory(dir: string, create: boolean) {
  const uid = process.getuid?.()
  if (uid === undefined) throw new NoSessionDir()
  if (create) {
    try { mkdirSync(dir, { mode: 0o700 }) } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }
  }
  const st = lstatSync(dir)
  if (!st.isDirectory() || st.isSymbolicLink()) throw new NoSessionDir()
  if (st.uid !== uid || (st.mode & 0o777) !== 0o700) throw new NoSessionDir()
  accessSync(dir, constants.W_OK | constants.X_OK)
}

/**
 * Revalidate the directory chain from the trust root (home) to `leafDir`.
 * Refuses any symlink in any component from home outward.
 * `leafDir` must be either `sessions/` or `sessions/<agentId>/`.
 */
function revalidateChain(leafDir: string, home: string): void {
  const root = realpathSync(home)
  const owner = lstatSync(root)
  if (!owner.isDirectory() || owner.uid !== process.getuid?.() || (owner.mode & 0o022)) throw new NoSessionDir()
  const parent = join(root, '.otpilot')
  const sessDir = join(parent, 'sessions')
  privateDirectory(parent, false)
  privateDirectory(sessDir, false)
  if (leafDir !== sessDir) {
    // Per-agent subdir: also validate it.
    privateDirectory(leafDir, false)
  }
}

/**
 * Derive the home directory from a session dir path.
 * The dir must be `<home>/.otpilot/sessions/` or `<home>/.otpilot/sessions/<agentId>/`.
 * Returns null if the structure doesn't match.
 */
function homeFromDir(dir: string): string | null {
  const abs = resolve(dir)
  const p = dirname(abs) // sessions/ or home/
  const gp = dirname(p)  // .otpilot/ or sessions/
  const ggp = dirname(gp)// home/ or .otpilot/

  // Case 1: dir = home/.otpilot/sessions/<agentId>
  if (basename(p) === 'sessions' && basename(gp) === '.otpilot') return ggp
  // Case 2: dir = home/.otpilot/sessions
  if (basename(abs) === 'sessions' && basename(p) === '.otpilot') return gp
  return null
}

/**
 * Windows: every component from the home root to `dir` must be an ordinary
 * directory (no junction, symlink or other reparse point) whose real path is
 * the expected one.
 */
function windowsChain(dir: string, home: string): void {
  const parts = relative(resolve(home), resolve(dir)).split(sep).filter(Boolean)
  if (!parts.length || parts.includes('..')) throw new NoSessionDir()
  // The trust root is the home folder as the system resolves it; below it,
  // each component must be an ordinary directory that resolves to itself.
  let real = realpathSync.native(home)
  if (!lstatSync(real).isDirectory()) throw new NoSessionDir()
  for (const part of parts) {
    const path = join(real, part)
    const st = lstatSync(path)
    if (!st.isDirectory() || st.isSymbolicLink()) throw new NoSessionDir()
    if (realpathSync.native(path).toLowerCase() !== path.toLowerCase()) throw new NoSessionDir()
    real = path
  }
}

/**
 * Validate the chain from the home root to `dir` (`sessions/` or
 * `sessions/<agentId>/`), on every platform. Null when it's sound; else why
 * not (`unsafe`: the path doesn't have the store's layout or a component isn't
 * what it should be).
 */
function chainFailure(dir: string): SaveCode | null {
  const home = homeFromDir(dir)
  if (!home) return 'unsafe'
  try {
    if (process.platform === 'win32') windowsChain(dir, home)
    else revalidateChain(dir, home)
    return null
  } catch (e) { return checkCode(e) }
}

const validStoreChain = (dir: string) => chainFailure(dir) === null

/**
 * Session files that must go but couldn't be deleted yet (held by another
 * process, or their folder didn't validate then): the next sweep of their
 * folder, or the server stopping, removes them, whatever their age. Kept in
 * memory: after a restart only the age rules apply.
 */
const condemned = new Set<string>()

/** Removes a file of the store (its chain already validated). */
function discard(path: string): void {
  try { unlinkSync(path); condemned.delete(path) } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') condemned.delete(path)
    else condemned.add(path)
  }
}

/**
 * Write a `.gitignore` with `*` inside the sessions dir.
 * Uses O_EXCL so it only creates — never follows a symlink — and silently
 * skips if the file already exists as a regular file with content.
 * If the file exists but is empty, rewrites it with `*` (truncated by a crash).
 */
function ensureGitignore(dir: string): void {
  const gi = join(dir, '.gitignore')
  try {
    const existing = lstatSync(gi)
    if (existing.isSymbolicLink() || !existing.isFile()) throw new NoSessionDir()
    // If the file exists but is empty (crash mid-write), rewrite it.
    if (existing.size === 0) {
      const fd = openSync(gi, 'w', 0o600)
      try { writeFileSync(fd, '*\n') } finally { closeSync(fd) }
    }
    return
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  // Does not exist: create exclusively (O_EXCL never follows symlinks).
  const fd = openSync(gi, 'wx', 0o600)
  try { writeFileSync(fd, '*\n') } finally { closeSync(fd) }
}

/** Resolve the base sessions root (not per-agent) on POSIX. */
function sessionsRoot(home: string): string {
  const root = realpathSync(home)
  const owner = lstatSync(root)
  if (!owner.isDirectory() || owner.uid !== process.getuid?.() || (owner.mode & 0o022)) throw new NoSessionDir()
  const parent = join(root, '.otpilot')
  const dir = join(parent, 'sessions')
  privateDirectory(parent, true)
  privateDirectory(dir, true)
  ensureGitignore(dir)
  return dir
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * A last try at what couldn't be deleted (the server is stopping). Only file
 * system calls, after validating each folder again.
 */
export function sweepCondemned(): void {
  for (const path of condemned) if (validStoreChain(dirname(path))) discard(path)
}

const AGENT_ID = /^[a-zA-Z0-9_-]{1,64}$/

/**
 * Per-agent session directory: ~/.otpilot/sessions/<agentId>/
 *
 * agentId must match /^[a-zA-Z0-9_-]{1,64}$/. An invalid agentId throws
 * NoSessionDir rather than silently falling back to the base directory, to
 * prevent two agents with different ids from sharing one directory.
 *
 * Throws NoSessionDir if the directory chain cannot be verified as private,
 * SessionWriteError (a fixed code) if the check itself failed (on Windows, a
 * PowerShell that timed out or didn't start).
 * Callers should catch this and not let it prevent non-session tools from working.
 */
export function agentSessionDir(agentId: string, home = homedir()): string {
  try {
    if (!AGENT_ID.test(agentId)) throw new NoSessionDir()
    if (process.platform === 'win32') {
      const root = resolve(home)
      windowsSessionFiles(root, undefined, undefined, agentId)
      return join(root, '.otpilot', 'sessions', agentId)
    }
    const base = sessionsRoot(home)
    const dir = join(base, agentId)
    privateDirectory(dir, true)
    return dir
  } catch (e) { throw saveError(checkCode(e)) }
}

/**
 * Write a storageState to `dir` atomically:
 *   1. Revalidate the directory chain from home root (no symlinks).
 *   2. Write to a `<uuid>.staging` file (0600).
 *   3. rename() to `<uuid>.json`.
 *
 * Returns the final path. On Windows: delegates to PowerShell.
 *
 * Throws NoSessionDir (the folder or the file isn't private) or
 * SessionWriteError (a fixed code). A failed attempt removes both its names;
 * what can't be deleted then (held, or the folder no longer validates) is
 * left to `condemned`.
 */
export function writeSessionAtomic(dir: string, state: unknown): string {
  const failed = chainFailure(dir)
  if (failed) throw saveError(failed)
  const uuid = randomUUID()
  const staging = join(dir, `${uuid}.staging`)
  const final = join(dir, `${uuid}.json`)
  try {
    const content = JSON.stringify(state)
    if (process.platform === 'win32') {
      const isPerAgent = basename(resolve(dir, '..')) === 'sessions'
      const homeRoot = isPerAgent ? resolve(dir, '..', '..', '..') : resolve(dir, '..', '..')
      windowsSessionFiles(homeRoot, `${uuid}.json`, content, isPerAgent ? basename(dir) : undefined)
      return final
    }
    // Also check the leaf dir itself.
    const st = lstatSync(dir)
    if (!st.isDirectory() || st.isSymbolicLink()) throw new NoSessionDir()
    const uid = process.getuid?.()
    if (uid === undefined || st.uid !== uid || (st.mode & 0o777) !== 0o700) throw new NoSessionDir()
    const fd = openSync(staging, 'wx', 0o600)
    try {
      fchmodSync(fd, 0o600)
      writeFileSync(fd, content)
    } finally { closeSync(fd) }
    renameSync(staging, final)
    return final
  } catch (e) {
    // The attempt's own names, even if it was killed half way (a timeout may
    // leave the staging file or the finished one).
    if (validStoreChain(dir)) { discard(staging); discard(final) }
    else { condemned.add(staging); condemned.add(final) }
    throw saveError(saveCode(e))
  }
}

/**
 * Retire a session file written but not delivered (call cancelled).
 * Revalidates the chain before unlinking. Only removes UUID.json names.
 */
export function retireSession(file: string): void {
  if (!/^[0-9a-f-]{36}\.json$/.test(basename(file))) return
  if (!validStoreChain(dirname(file))) { condemned.add(file); return }
  discard(file)
}

/** One folder's sweep, after validating the full chain from home. */
function sweepFolder(dir: string, now: number): void {
  if (!validStoreChain(dir)) return

  let entries: string[]
  try { entries = readdirSync(dir) } catch { return }
  for (const name of entries) {
    if (name === '.gitignore') continue
    const isSession = /^[0-9a-f-]{36}\.json$/.test(name)
    const isStaging = /^[0-9a-f-]{36}\.staging$/.test(name)
    if (!isSession && !isStaging) continue
    const path = join(dir, name)
    try {
      const st = lstatSync(path)
      if (st.isSymbolicLink()) { unlinkSync(path); continue }
      if (condemned.has(path)) { discard(path); continue }
      if (isStaging && st.mtimeMs + STAGING_MIN_AGE_MS < now) {
        unlinkSync(path)
      } else if (isSession && st.mtimeMs + SESSION_TTL_MS < now) {
        unlinkSync(path)
      }
    } catch { /* already removed */ }
  }
}

/**
 * Delete all expired session files (mtime + TTL < now) and orphaned staging
 * files (older than STAGING_MIN_AGE_MS) in `dir` and in every other agent's
 * folder beside it. Each folder's chain is validated on its own, so one that
 * fails is skipped and the rest are still swept.
 * Does not read file contents. Only removes names that look like session files,
 * and never a folder: an empty one may belong to a server about to write.
 */
export function purgeExpired(dir: string, now = Date.now()): void {
  sweepFolder(dir, now)
  const sessions = dirname(dir)
  if (basename(sessions) !== 'sessions' || !validStoreChain(sessions)) return
  let names: string[]
  try { names = readdirSync(sessions) } catch { return }
  for (const name of names) {
    if (name !== basename(dir) && AGENT_ID.test(name)) sweepFolder(join(sessions, name), now)
  }
}

/**
 * Delete all session files for an agent (used by `disconnect`).
 * Revalidates the chain before deleting.
 */
export function purgeAgentSessions(dir: string): void {
  if (!validStoreChain(dir)) return

  let entries: string[]
  try { entries = readdirSync(dir) } catch { return }
  for (const name of entries) {
    if (name === '.gitignore') continue
    if (!/^[0-9a-f-]{36}\.(?:json|staging)$/.test(name)) continue
    const path = join(dir, name)
    try { unlinkSync(path) } catch { /* already gone */ }
  }
  try { rmdirSync(dir) } catch { /* non-fatal */ }
}

/** An agent's folder as agentSessionDir names it, without creating or verifying it. */
function agentDirPath(agentId: string, home: string): string {
  const root = process.platform === 'win32' ? resolve(home) : realpathSync(home)
  return join(root, '.otpilot', 'sessions', agentId)
}

/**
 * Delete the sessions of an agent this computer no longer is (`connect`
 * replaced it). Its server may still be running and about to save one: a
 * recent staging file and the folder stay, for the age sweeps.
 */
export function purgeReplacedSessions(agentId: string, home = homedir(), now = Date.now()): void {
  if (!AGENT_ID.test(agentId)) return
  const dir = agentDirPath(agentId, home)
  if (!validStoreChain(dir)) return

  let entries: string[]
  try { entries = readdirSync(dir) } catch { return }
  for (const name of entries) {
    const isSession = /^[0-9a-f-]{36}\.json$/.test(name)
    if (!isSession && !/^[0-9a-f-]{36}\.staging$/.test(name)) continue
    const path = join(dir, name)
    try {
      if (isSession || lstatSync(path).mtimeMs + STAGING_MIN_AGE_MS < now) unlinkSync(path)
    } catch { /* already gone */ }
  }
}

/**
 * Start a periodic cleanup timer (every SESSION_CLEANUP_INTERVAL_MS).
 * Returns a cleanup handle that stops the timer.
 */
export function startCleanupTimer(dir: string): { stop(): void } {
  const timer = setInterval(() => { try { purgeExpired(dir) } catch { /* non-fatal */ } }, SESSION_CLEANUP_INTERVAL_MS)
  timer.unref()
  return { stop: () => clearInterval(timer) }
}

/**
 * The sweeps of serve(): one now, then on the timer. A folder that can't be
 * verified at startup (PowerShell slow or missing) is still swept later, by its
 * expected path: each sweep validates the chain again before touching anything.
 */
export function startSessionCleanup(agentId: string, home = homedir(), verify = agentSessionDir): { stop(): void } {
  let dir: string
  try { dir = verify(agentId, home) } catch {
    if (!AGENT_ID.test(agentId)) return { stop: () => {} }
    try { dir = agentDirPath(agentId, home) } catch { return { stop: () => {} } }
  }
  try { purgeExpired(dir) } catch { /* non-fatal */ }
  return startCleanupTimer(dir)
}
