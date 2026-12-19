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
 * Security invariant: every mutable operation (write, purge, retire) first
 * revalidates the directory chain from the home root to the target directory,
 * refusing any symlink in any component. This prevents an adversary who
 * replaces one directory component with a symlink from redirecting operations
 * to a directory outside the store.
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
import { basename, dirname, join, resolve } from 'node:path'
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
 * Revalidate the chain for a directory, deriving home from the path structure.
 * On POSIX only. Returns false if the path structure doesn't match the store layout.
 */
function revalidateChainFromDir(dir: string): boolean {
  if (process.platform === 'win32') return true // Windows: PS handles validation
  const home = homeFromDir(dir)
  if (!home) return false
  revalidateChain(dir, home)
  return true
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
 * Per-agent session directory: ~/.otpilot/sessions/<agentId>/
 *
 * agentId must match /^[a-zA-Z0-9_-]{1,64}$/. An invalid agentId throws
 * NoSessionDir rather than silently falling back to the base directory, to
 * prevent two agents with different ids from sharing one directory.
 *
 * Throws NoSessionDir if the directory chain cannot be verified as private.
 * Callers should catch this and not let it prevent non-session tools from working.
 */
export function agentSessionDir(agentId: string, home = homedir()): string {
  try {
    if (!/^[a-zA-Z0-9_-]{1,64}$/.test(agentId)) throw new NoSessionDir()
    if (process.platform === 'win32') {
      const root = resolve(home)
      windowsSessionFiles(root, undefined, undefined, agentId)
      return join(root, '.otpilot', 'sessions', agentId)
    }
    const base = sessionsRoot(home)
    const dir = join(base, agentId)
    privateDirectory(dir, true)
    return dir
  } catch { throw new NoSessionDir() }
}

/**
 * Write a storageState to `dir` atomically:
 *   1. Revalidate the directory chain from home root (no symlinks).
 *   2. Write to a `<uuid>.staging` file (0600).
 *   3. rename() to `<uuid>.json`.
 *
 * Returns the final path. On Windows: delegates to PowerShell.
 */
export function writeSessionAtomic(dir: string, state: unknown): string {
  if (process.platform === 'win32') {
    const parent = resolve(dir, '..')
    const grandParent = resolve(dir, '..', '..')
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
    // Revalidate the chain before writing.
    if (!revalidateChainFromDir(dir)) throw new NoSessionDir()
    // Also check the leaf dir itself.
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
 * Retire a session file written but not delivered (call cancelled).
 * Revalidates the chain before unlinking. Only removes UUID.json names.
 */
export function retireSession(file: string): void {
  if (!/^[0-9a-f-]{36}\.json$/.test(basename(file))) return
  try {
    // Revalidate the chain of the containing directory.
    const dir = dirname(file)
    if (process.platform === 'win32') {
      // Reject reparse points (junctions/symlinks) on the agent dir before unlinking.
      try {
        const st = lstatSync(dir)
        if (!st.isDirectory() || st.isSymbolicLink()) return
      } catch { return }
    } else {
      if (!revalidateChainFromDir(dir)) return
    }
    unlinkSync(file)
  } catch { /* already gone or chain invalid */ }
}

/**
 * Delete all expired session files (mtime + TTL < now) and orphaned staging
 * files (older than STAGING_MIN_AGE_MS) in `dir`.
 * Revalidates the full chain from home before each sweep.
 * Does not read file contents. Only removes names that look like session files.
 */
export function purgeExpired(dir: string, now = Date.now()): void {
  if (process.platform === 'win32') {
    // Reject reparse points on the agent dir before reading it.
    // The periodic cleanup runs outside PowerShell, so we guard with lstatSync.
    try {
      const st = lstatSync(dir)
      if (!st.isDirectory() || st.isSymbolicLink()) return
    } catch { return }
  } else {
    // Revalidate the full chain before sweeping.
    try { if (!revalidateChainFromDir(dir)) return } catch { return }
  }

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
      if (isStaging && st.mtimeMs + STAGING_MIN_AGE_MS < now) {
        unlinkSync(path)
      } else if (isSession && st.mtimeMs + SESSION_TTL_MS < now) {
        unlinkSync(path)
      }
    } catch { /* already removed */ }
  }
}

/**
 * Delete all session files for an agent (used by `disconnect`).
 * Revalidates the chain before deleting.
 */
export function purgeAgentSessions(dir: string): void {
  if (process.platform !== 'win32') {
    try { if (!revalidateChainFromDir(dir)) return } catch { return }
  }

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

/**
 * Start a periodic cleanup timer (every SESSION_CLEANUP_INTERVAL_MS).
 * Returns a cleanup handle that stops the timer.
 */
export function startCleanupTimer(dir: string): { stop(): void } {
  const timer = setInterval(() => { try { purgeExpired(dir) } catch { /* non-fatal */ } }, SESSION_CLEANUP_INTERVAL_MS)
  timer.unref()
  return { stop: () => clearInterval(timer) }
}
