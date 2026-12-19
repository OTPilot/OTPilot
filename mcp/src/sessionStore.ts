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
 * Cleanup runs:
 *   - at serve() startup (initial sweep)
 *   - every SESSION_CLEANUP_INTERVAL_MS (10 min) while serve() runs
 *   - before each write (purgeExpired)
 *
 * The .gitignore file inside ~/.otpilot/sessions/ is written once at startup
 * so that `git add -A` in a dotfiles repo never touches sessions — including
 * bare repos where there is no .git directory in a parent.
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
import { basename, join, resolve } from 'node:path'
import { windowsSessionFiles } from './windowsSessionFiles.js'

export { NoSessionDir } from './sessionFiles.js'
import { NoSessionDir } from './sessionFiles.js'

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
 * Revalidate the directory chain ~/.otpilot/sessions/<agentId>/ from the home
 * root outward, refusing symlinks at every step.
 */
function revalidateChain(agentDir: string, home: string): void {
  const root = realpathSync(home)
  const owner = lstatSync(root)
  if (!owner.isDirectory() || owner.uid !== process.getuid?.() || (owner.mode & 0o022)) throw new NoSessionDir()
  const parent = join(root, '.otpilot')
  const sessDir = join(parent, 'sessions')
  privateDirectory(parent, false)
  privateDirectory(sessDir, false)
  privateDirectory(agentDir, false)
}

/**
 * Write a `.gitignore` with `*` inside the sessions dir.
 * Uses O_EXCL so it only creates — never follows a symlink — and silently
 * skips if the file already exists as a regular file. Errors during creation
 * (e.g. insufficient space) are propagated up.
 */
function ensureGitignore(dir: string): void {
  const gi = join(dir, '.gitignore')
  try {
    const existing = lstatSync(gi)
    // Already exists: must be a regular file (not a symlink).
    if (existing.isSymbolicLink() || !existing.isFile()) throw new NoSessionDir()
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
 * Per-agent session directory: ~/.otpilot/sessions/<agentId>/
 * On Windows: %LOCALAPPDATA%\otpilot\sessions\ (shared base, per-agent ACL via PS).
 *
 * The agentId must be a simple string (UUID-like, no path separators). If it
 * is not simple, the agent-level subdirectory is omitted and the base dir is used.
 *
 * Throws NoSessionDir if the directory chain cannot be verified as private.
 * Callers should catch this and not let it prevent non-session tools from working.
 */
export function agentSessionDir(agentId: string, home = homedir()): string {
  try {
    const simple = /^[a-zA-Z0-9_-]{1,64}$/.test(agentId)
    if (process.platform === 'win32') {
      // On Windows the PowerShell ACL script creates and verifies exactly
      // ~/.otpilot/sessions/<agentId>/ with its own private ACL.
      const root = resolve(home)
      windowsSessionFiles(root, undefined, undefined, simple ? agentId : undefined)
      return join(root, '.otpilot', 'sessions', ...(simple ? [agentId] : []))
    }
    const base = sessionsRoot(home)
    if (!simple) return base
    const dir = join(base, agentId)
    privateDirectory(dir, true)
    return dir
  } catch { throw new NoSessionDir() }
}

/**
 * Write a storageState to `dir` atomically:
 *   1. Revalidate the directory chain (no symlinks).
 *   2. Write to a `<uuid>.staging` file (0600).
 *   3. rename() to `<uuid>.json`.
 *
 * Returns the final path. Cleans up the staging file on failure.
 * On Windows: delegates to PowerShell for ACL enforcement.
 */
export function writeSessionAtomic(dir: string, state: unknown): string {
  if (process.platform === 'win32') {
    // Windows: same path logic as the original writeSession.
    // agentSessionDir returns ~/.otpilot/sessions/ or ~/.otpilot/sessions/<agentId>/.
    // Compute the home root by walking up to the .otpilot parent.
    const parent = resolve(dir, '..')
    const grandParent = resolve(dir, '..', '..')
    // Per-agent: .../sessions/<agentId>/ → grandParent is sessions/, great-grandParent is .otpilot/, ...
    // Base: .../sessions/ → parent is .otpilot/, grandParent is home
    const isPerAgent = basename(parent) === 'sessions' && basename(grandParent) === '.otpilot'
    const isBase = basename(parent) === '.otpilot' && basename(dir) === 'sessions'
    if (!isBase && !isPerAgent) throw new NoSessionDir()
    const homeRoot = isPerAgent ? resolve(dir, '..', '..', '..') : resolve(dir, '..', '..')
    const agentId = isPerAgent ? basename(dir) : undefined
    const name = `${randomUUID()}.json`
    windowsSessionFiles(homeRoot, name, JSON.stringify(state), agentId)
    return join(dir, name)
  }
  try {
    // Revalidate the chain before writing (no symlinks since last check).
    const st = lstatSync(dir)
    if (!st.isDirectory() || st.isSymbolicLink()) throw new NoSessionDir()
    const uid = process.getuid?.()
    if (uid === undefined || st.uid !== uid || (st.mode & 0o777) !== 0o700) throw new NoSessionDir()
    const uuid = randomUUID()
    const staging = join(dir, `${uuid}.staging`)
    const final = join(dir, `${uuid}.json`)
    const fd = openSync(staging, 'wx', 0o600)
    try {
      fchmodSync(fd, 0o600)
      writeFileSync(fd, JSON.stringify(state))
    } catch (e) {
      try { unlinkSync(staging) } catch { /* already gone */ }
      closeSync(fd)
      throw e
    }
    closeSync(fd)
    renameSync(staging, final)
    return final
  } catch { throw new NoSessionDir() }
}

/**
 * Retire a session file that was written but whose call was cancelled before
 * the result was delivered to the client. Silently ignores missing files.
 * Only removes files whose basename is a UUID.json (never .gitignore, etc.).
 */
export function retireSession(file: string): void {
  if (!/^[0-9a-f-]{36}\.json$/.test(basename(file))) return
  try { unlinkSync(file) } catch { /* already gone or never created */ }
}

/**
 * Delete all expired session files (mtime + TTL < now) and orphaned staging
 * files (older than STAGING_MIN_AGE_MS) in `dir`.
 * Revalidates the directory is still a private, non-symlink dir before each sweep.
 * Does not read file contents. Only removes names that look like session files.
 */
export function purgeExpired(dir: string, now = Date.now()): void {
  // Revalidate before sweeping: the dir must still be a private non-symlink directory.
  try {
    const st = lstatSync(dir)
    if (!st.isDirectory() || st.isSymbolicLink()) return
    const uid = process.getuid?.()
    if (uid !== undefined && st.uid !== uid) return
  } catch { return }

  let entries: string[]
  try { entries = readdirSync(dir) } catch { return }
  for (const name of entries) {
    if (name === '.gitignore') continue
    // Only touch files whose names belong to this store.
    const isSession = /^[0-9a-f-]{36}\.json$/.test(name)
    const isStaging = /^[0-9a-f-]{36}\.staging$/.test(name)
    if (!isSession && !isStaging) continue
    const path = join(dir, name)
    try {
      const st = lstatSync(path)
      if (st.isSymbolicLink()) { unlinkSync(path); continue }
      if (isStaging && st.mtimeMs + STAGING_MIN_AGE_MS < now) {
        unlinkSync(path)
      } else if (isSession && st.mtimeMs + SESSION_TTL_MS < now) {
        unlinkSync(path)
      }
    } catch { /* already removed or never existed */ }
  }
}

/**
 * Delete all session files for an agent (used by `disconnect`).
 * Also attempts to remove the directory itself if it becomes empty.
 */
export function purgeAgentSessions(dir: string): void {
  let entries: string[]
  try { entries = readdirSync(dir) } catch { return }
  for (const name of entries) {
    if (name === '.gitignore') continue
    if (!/^[0-9a-f-]{36}\.(?:json|staging)$/.test(name)) continue
    const path = join(dir, name)
    try { unlinkSync(path) } catch { /* already gone */ }
  }
  // Best-effort rmdir (may fail if the .gitignore stays; that is fine).
  try { rmdirSync(dir) } catch { /* non-fatal */ }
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
