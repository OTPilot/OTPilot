// This agent's credentials: its private key and its API token, in the OS
// keychain (macOS Keychain, Windows Credential Manager, Secret Service). Where
// there's no keychain (a bare Linux box), a 0600 file in ~/.config/otpilot.
// One profile per agent identity: Claude Code and Codex on the same machine
// are two agents, each approved on its own (profiles.ts picks which).
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Saved } from './profiles.js'

export type Credentials = {
  apiUrl: string
  agentId: string
  name: string
  token: string
  publicKey: string
  privateJwk: JsonWebKey
}

const SERVICE = 'otpilot-mcp'
/** Tests point these at a temporary folder, without the keychain. */
export const storeConfig = { dir: join(homedir(), '.config', 'otpilot'), keychain: true }
const fileOf = (profile: string) => join(storeConfig.dir, `mcp-${profile}.json`)
// The profile names saved here (no secret): the keychain can't be listed
// everywhere (macOS), and status / serve need them to find the only agent.
const indexFile = () => join(storeConfig.dir, 'profiles.json')
// Profiles 0.3.1 and earlier may have saved in the keychain before the index
// existed: connect --name made them from the agent's name.
const LIKELY = ['default', 'claude-code', 'codex', 'cursor', 'pi', 'vps', 'ai-agent', 'claude', 'gemini', 'opencode', 'my-agent']

async function keyring() {
  if (!storeConfig.keychain) return null
  try {
    return await import('@napi-rs/keyring')
  } catch {
    return null
  }
}

async function entry(profile: string) {
  try {
    const k = await keyring()
    return k ? new k.Entry(SERVICE, profile) : null
  } catch {
    return null
  }
}

function ensureDir() {
  mkdirSync(storeConfig.dir, { recursive: true, mode: 0o700 })
}

function readIndex(): string[] {
  try {
    const list = JSON.parse(readFileSync(indexFile(), 'utf8'))
    return Array.isArray(list) ? list.filter((p): p is string => typeof p === 'string') : []
  } catch {
    return []
  }
}

function writeIndex(list: string[]) {
  try {
    ensureDir()
    writeFileSync(indexFile(), JSON.stringify([...new Set(list)].sort()), { mode: 0o600 })
  } catch { /* only a hint for finding the profiles */ }
}

export async function load(profile: string): Promise<Credentials | null> {
  const e = await entry(profile)
  try {
    const s = e?.getPassword()
    if (s) return JSON.parse(s) as Credentials
  } catch { /* no keychain here: the file */ }
  const f = fileOf(profile)
  return existsSync(f) ? (JSON.parse(readFileSync(f, 'utf8')) as Credentials) : null
}

/** Every agent saved on this computer: its profile and its name. */
export async function saved(): Promise<Saved[]> {
  const names = new Set([...readIndex(), ...LIKELY])
  try {
    for (const f of readdirSync(storeConfig.dir)) {
      const m = /^mcp-(.+)\.json$/.exec(f)
      if (m) names.add(m[1])
    }
  } catch { /* no folder yet */ }
  try {
    for (const c of (await keyring())?.findCredentials(SERVICE) ?? []) names.add(c.account)
  } catch { /* can't be listed here */ }
  const out: Saved[] = []
  for (const profile of [...names].sort()) {
    try {
      const c = await load(profile)
      if (c) out.push({ profile, name: c.name })
    } catch { /* unreadable: not one we can use */ }
  }
  return out
}

/** Returns where they were saved. */
export async function save(profile: string, c: Credentials): Promise<'keychain' | string> {
  writeIndex([...readIndex(), profile])
  const e = await entry(profile)
  try {
    if (e) {
      e.setPassword(JSON.stringify(c))
      rmSync(fileOf(profile), { force: true }) // no older copy left to load instead
      return 'keychain'
    }
  } catch { /* fall back to the file */ }
  // In the file: an older keychain entry mustn't win over it later.
  try { e?.deletePassword() } catch { /* none, or no keychain */ }
  const f = fileOf(profile)
  ensureDir()
  writeFileSync(f, JSON.stringify(c), { mode: 0o600 })
  chmodSync(f, 0o600)
  return f
}

export async function remove(profile: string): Promise<void> {
  const e = await entry(profile)
  try { e?.deletePassword() } catch { /* not there */ }
  rmSync(fileOf(profile), { force: true })
  if (readIndex().includes(profile)) writeIndex(readIndex().filter(p => p !== profile))
}

const LOCK_STALE_MS = 30_000
/**
 * Runs `fn` while holding a lock shared by every otpilot-mcp process of this
 * user (a file created exclusively), so two `connect`s finishing together
 * pick their profiles one after the other instead of both taking `default`.
 * A lock left by a process that died is taken over after 30 s.
 */
export async function withLock<T>(fn: () => Promise<T>): Promise<T> {
  ensureDir()
  const lock = join(storeConfig.dir, 'profiles.lock')
  const until = Date.now() + 2 * LOCK_STALE_MS
  for (;;) {
    try {
      closeSync(openSync(lock, 'wx', 0o600))
      break
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      let age = 0
      try { age = Date.now() - statSync(lock).mtimeMs } catch { continue } // just released
      if (age > LOCK_STALE_MS || Date.now() > until) rmSync(lock, { force: true })
      else await new Promise(r => setTimeout(r, 50 + Math.random() * 100))
    }
  }
  try {
    return await fn()
  } finally {
    rmSync(lock, { force: true })
  }
}
