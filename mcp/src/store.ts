// This agent's credentials: its private key and its API token, in the OS
// keychain (macOS Keychain, Windows Credential Manager, Secret Service). Where
// there's no keychain (a bare Linux box), a 0600 file in ~/.config/otpilot.
// One profile per agent identity: Claude Code and Codex on the same machine
// are two agents, each approved on its own (profiles.ts picks which).
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { chooseProfile, connectProfile, missingMessage, unreadableMessage, type Saved } from './profiles.js'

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
// One small file per profile, `profile-<name>`, holding the agent's name (no
// secret): the keychain can't be listed everywhere (macOS), and status /
// serve need the profiles to find the only agent. One file each, never a
// shared list rewritten by two processes; created exclusively, it's also how
// a connect claims a profile (claim()).
const markerOf = (profile: string) => join(storeConfig.dir, `profile-${profile}`)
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

function markers(): Saved[] {
  try {
    return readdirSync(storeConfig.dir).flatMap(f => {
      const m = /^profile-(.+)$/.exec(f)
      if (!m) return []
      try { return [{ profile: m[1], name: readFileSync(join(storeConfig.dir, f), 'utf8') }] } catch { return [] }
    })
  } catch {
    return []
  }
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

/** load(), with unreadable credentials (a connect cut off while writing them) as none. */
async function loadOrNull(profile: string): Promise<Credentials | null> {
  try { return await load(profile) } catch { return null }
}

/** Every agent saved on this computer: its profile and its name. */
export async function saved(): Promise<Saved[]> {
  const names = new Set([...markers().map(m => m.profile), ...LIKELY])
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
    const c = await loadOrNull(profile) // unreadable: not one we can use
    if (c) out.push({ profile, name: c.name })
  }
  return out
}

/**
 * Profiles with a marker and no credentials that can be read: the keychain
 * holding them can't be read now (locked), or a connect never saved them. It
 * can't tell which, so such a profile stays its agent's.
 */
export async function unreadable(): Promise<Saved[]> {
  const out: Saved[] = []
  for (const m of markers()) if (!(await loadOrNull(m.profile))) out.push(m)
  return out.sort((a, b) => a.profile.localeCompare(b.profile))
}

/**
 * The credentials for the profile asked for, or the one fitting it
 * (profiles.ts); else why not. Unreadable agents count when choosing, so
 * another agent is never used in place of one.
 */
export async function resolveAgent(asked: string): Promise<{ profile: string; creds: Credentials } | { creds: null; message: string }> {
  const exact = await loadOrNull(asked)
  if (exact) return { profile: asked, creds: exact }
  const locked = await unreadable()
  const known = [...await saved(), ...locked]
  const profile = chooseProfile(asked, known)
  const hit = locked.find(u => u.profile === profile)
  if (hit) return { creds: null, message: unreadableMessage(hit) }
  const creds = profile ? await load(profile) : null
  return profile && creds ? { profile, creds } : { creds: null, message: missingMessage(asked, known) }
}

/**
 * Takes `profile` for the agent `name`, atomically across processes: false
 * when another agent has it (saved there, or its marker says so, readable or
 * not), so the caller picks again with it in the list. The same agent (same
 * name) may take its own profile again.
 */
export async function claim(profile: string, name: string): Promise<boolean> {
  ensureDir()
  try {
    writeFileSync(markerOf(profile), name, { flag: 'wx', mode: 0o600 })
    // Saved before markers existed (0.3.1, in the keychain): not ours to take.
    const old = await loadOrNull(profile)
    if (old && old.name !== name) { writeFileSync(markerOf(profile), old.name, { mode: 0o600 }); return false }
    return true
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }
  let holder: string
  try { holder = readFileSync(markerOf(profile), 'utf8') } catch { return claim(profile, name) } // just removed
  return holder === name || (await loadOrNull(profile))?.name === name
}

/** Returns where they were saved. */
export async function save(profile: string, c: Credentials): Promise<'keychain' | string> {
  ensureDir()
  writeFileSync(markerOf(profile), c.name, { mode: 0o600 })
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
  rmSync(markerOf(profile), { force: true })
}

/**
 * Where connect saves `name` (connectProfile), claimed atomically: a connect
 * finishing at the same moment gets the profile, and this one picks again
 * seeing it, so two never both take `default`.
 */
export async function pickProfile(name: string): Promise<string> {
  for (;;) {
    const profile = connectProfile(name, [...await saved(), ...await unreadable()])
    if (await claim(profile, name)) return profile
  }
}
