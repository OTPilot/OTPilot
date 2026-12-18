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
 *   - at serve() startup
 *   - every SESSION_CLEANUP_INTERVAL_MS (10 min) while serve() runs
 *   - before each export (purgeExpired)
 *
 * The .gitignore file inside ~/.otpilot/sessions/ is written once at startup
 * so that `git add -A` in a dotfiles repo never touches sessions — including
 * bare repos where there is no .git directory in a parent.
 */

import {
  accessSync,
  closeSync,
  constants,
  existsSync,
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
  if (!st.isDirectory()) throw new NoSessionDir()
  if (st.uid !== uid || (st.mode & 0o777) !== 0o700) throw new NoSessionDir()
  accessSync(dir, constants.W_OK | constants.X_OK)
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

/** Write a `.gitignore` with `*` inside the sessions dir so git never commits sessions. */
function ensureGitignore(dir: string): void {
  const gi = join(dir, '.gitignore')
  if (!existsSync(gi)) {
    try {
      const fd = openSync(gi, 'w', 0o600)
      try { writeFileSync(fd, '*\n') } finally { closeSync(fd) }
    } catch { /* non-fatal: best-effort */ }
  }
}

// ─── Public API ───────────────────────────────────────────────────────────────

/**
 * Per-agent session directory: ~/.otpilot/sessions/<agentId>/
 * On Windows: %LOCALAPPDATA%\otpilot\sessions\<agentId>\ (via PowerShell ACL checks).
 *
 * The agentId must be a simple string (UUID-like, no path separators). If it
 * is not simple, the agent-level subdirectory is omitted and the base dir is used.
 */
export function agentSessionDir(agentId: string, home = homedir()): string {
  try {
    const simple = /^[a-zA-Z0-9_-]{1,64}$/.test(agentId)
    if (process.platform === 'win32') {
      // On Windows the PowerShell ACL script creates and verifies exactly
      // ~/.otpilot/sessions/; per-agent subdirs are not supported there.
      const root = resolve(home)
      windowsSessionFiles(root)
      return join(root, '.otpilot', 'sessions')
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
 *   1. Write to a `<uuid>.staging` file (0600).
 *   2. rename() to `<uuid>.json`.
 *
 * Returns the final path. Cleans up the staging file on failure.
 */
export function writeSessionAtomic(dir: string, state: unknown): string {
  if (process.platform === 'win32') {
    // Windows: same path logic as the original writeSession.
    // agentSessionDir returns ~/.otpilot/sessions/ (no per-agent subdir on Windows).
    // The parent is .otpilot/ and its parent is home.
    const parent = resolve(dir, '..')
    if (basename(parent) !== '.otpilot' || basename(dir) !== 'sessions') throw new NoSessionDir()
    const name = `${randomUUID()}.json`
    windowsSessionFiles(resolve(parent, '..'), name, JSON.stringify(state))
    return join(dir, name)
  }
  try {
    // Verify the directory is still private before writing.
    privateDirectory(dir, false)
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
 * Delete all expired session files (mtime + TTL < now) and orphaned staging
 * files in `dir` without reading their contents.
 *
 * `now` defaults to Date.now() — override in tests.
 */
export function purgeExpired(dir: string, now = Date.now()): void {
  let entries: string[]
  try { entries = readdirSync(dir) } catch { return }
  for (const name of entries) {
    if (name === '.gitignore') continue
    const path = join(dir, name)
    // Remove staging files (crash leftovers) and expired session files.
    const isSession = name.endsWith('.json')
    const isStaging = name.endsWith('.staging')
    if (!isSession && !isStaging) continue
    try {
      const st = lstatSync(path)
      if (st.isSymbolicLink()) { unlinkSync(path); continue }
      if (isStaging || st.mtimeMs + SESSION_TTL_MS < now) {
        unlinkSync(path)
      }
    } catch { /* already removed by another cleanup or never existed */ }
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
