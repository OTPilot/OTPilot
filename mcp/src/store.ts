// This agent's credentials: its private key and its API token, in the OS
// keychain (macOS Keychain, Windows Credential Manager, Secret Service). Where
// there's no keychain (a bare Linux box), a 0600 file in ~/.config/otpilot.
// One profile per agent identity: Claude Code and Codex on the same machine
// are two agents, each approved on its own (profiles.ts picks which).
import { accessSync, chmodSync, constants, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { chooseProfile, connectProfile, missingMessage, unreadableMessage, type Saved, type Unreadable } from './profiles.js'

export type Credentials = {
  apiUrl: string
  agentId: string
  name: string
  token: string
  publicKey: string
  privateJwk: JsonWebKey
}

const SERVICE = 'otpilot-mcp'

/** What's used of @napi-rs/keyring (tests pass their own). */
export type Keychain = {
  Entry: new (service: string, account: string) => {
    getPassword(): string | null
    setPassword(value: string): void
    deletePassword(): unknown
  }
  findCredentials(service: string): { account: string }[]
}

/** Tests point these at a temporary folder, without the real keychain. */
export const storeConfig: { dir: string; keychain: boolean | Keychain } = { dir: join(homedir(), '.config', 'otpilot'), keychain: true }
// The credentials when the keychain couldn't take them. When there's a file it
// is the newer copy (save() removes or overwrites it after writing the
// keychain), so it wins: an old keychain entry that couldn't be removed
// (locked) must not bring the old identity back.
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

const codeOf = (e: unknown) => (e as NodeJS.ErrnoException).code

async function keyring(): Promise<Keychain | null> {
  if (typeof storeConfig.keychain === 'object') return storeConfig.keychain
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

/** The files in OTPilot's folder. One that can't be listed hides agents: an error, never "none". */
function listDir(): string[] {
  try {
    return readdirSync(storeConfig.dir)
  } catch (e) {
    if (codeOf(e) === 'ENOENT') return []
    throw new Error("Can't read OTPilot's folder of saved agents. Check its permissions.")
  }
}

/** The agent's name in a profile's marker: undefined without one, null when it can't be read. */
function markerName(profile: string): string | null | undefined {
  try {
    return readFileSync(markerOf(profile), 'utf8')
  } catch (e) {
    if (codeOf(e) !== 'ENOENT') return null
    try { lstatSync(markerOf(profile)); return null } catch { return undefined } // a dangling link
  }
}

/** Why there are no credentials: the keychain threw, what's saved can't be read, or nothing is there. */
type Read = { creds: Credentials } | { creds: null; why: 'keychain' | 'broken' | 'missing' }

function parse(text: string): Read {
  try {
    const c = JSON.parse(text) as Credentials
    if (typeof c?.name === 'string' && typeof c.token === 'string') return { creds: c }
  } catch { /* cut off, or edited */ }
  return { creds: null, why: 'broken' }
}

async function read(profile: string): Promise<Read> {
  try {
    return parse(readFileSync(fileOf(profile), 'utf8'))
  } catch (e) {
    if (codeOf(e) !== 'ENOENT') return { creds: null, why: 'broken' }
  }
  const e = await entry(profile)
  let s: string | null | undefined
  try { s = e?.getPassword() } catch { return { creds: null, why: 'keychain' } }
  return s ? parse(s) : { creds: null, why: 'missing' }
}

export async function load(profile: string): Promise<Credentials | null> {
  return (await read(profile)).creds
}

/** Every profile that may hold an agent. */
async function candidates(): Promise<string[]> {
  const names = new Set(LIKELY)
  for (const f of listDir()) {
    const m = /^profile-(.+)$/.exec(f) ?? /^mcp-(.+)\.json$/.exec(f)
    if (m) names.add(m[1])
  }
  try {
    for (const c of (await keyring())?.findCredentials(SERVICE) ?? []) names.add(c.account)
  } catch { /* can't be listed here */ }
  return [...names].sort()
}

/** Every agent saved on this computer: its profile and its name. */
export async function saved(): Promise<Saved[]> {
  const out: Saved[] = []
  for (const profile of await candidates()) {
    const c = await load(profile)
    if (c) out.push({ profile, name: c.name })
  }
  return out
}

/**
 * Profiles that hold an agent whose credentials can't be used: a marker, or
 * something saved that can't be read. It stays its agent's; without a name to
 * read, it goes by its profile.
 */
export async function unreadable(): Promise<Unreadable[]> {
  const out: Unreadable[] = []
  for (const profile of await candidates()) {
    const r = await read(profile)
    if (r.creds) continue
    const name = markerName(profile)
    if (name === undefined && r.why !== 'broken') continue
    out.push({ profile, name: name || profile, why: r.why })
  }
  return out
}

/**
 * The credentials for the profile asked for, or the one fitting it
 * (profiles.ts); else why not. Unreadable agents count when choosing, so
 * another agent is never used in place of one.
 */
export async function resolveAgent(asked: string): Promise<{ profile: string; creds: Credentials } | { creds: null; message: string; unreadable?: Unreadable }> {
  const exact = await load(asked)
  if (exact) return { profile: asked, creds: exact }
  const locked = await unreadable()
  const known = [...await saved(), ...locked]
  const profile = locked.some(u => u.profile === asked) ? asked : chooseProfile(asked, known)
  const hit = locked.find(u => u.profile === profile)
  if (hit) return { creds: null, message: unreadableMessage(hit), unreadable: hit }
  const creds = profile ? await load(profile) : null
  return profile && creds ? { profile, creds } : { creds: null, message: missingMessage(asked, known) }
}

const markerError = (profile: string) => new Error(`Can't use profile ${profile}: what OTPilot saved for it can't be read or written. Check the permissions of OTPilot's folder, or forget it: npx -y @otpilot/mcp@latest disconnect --profile ${profile}`)

/**
 * Before pairing: whether a connect could save where it would, so the user
 * doesn't approve an agent that is then lost.
 */
export async function checkWritable(asked: string | undefined, name: string): Promise<void> {
  const profile = asked ?? connectProfile(name, [...await saved(), ...await unreadable()])
  try {
    ensureDir()
    accessSync(storeConfig.dir, constants.W_OK)
    if (markerName(profile) === null) throw markerError(profile)
    for (const f of [markerOf(profile), fileOf(profile)]) {
      try { accessSync(f, constants.W_OK) } catch (e) { if (codeOf(e) !== 'ENOENT') throw e }
    }
  } catch {
    throw markerError(profile)
  }
}

/**
 * Takes `profile` for the agent `name`, atomically across processes: false
 * when another agent has it (saved there, or its marker says so, readable or
 * not), so the caller picks again with it in the list. The same agent (same
 * name) may take its own profile again.
 */
export async function claim(profile: string, name: string): Promise<boolean> {
  ensureDir()
  // A marker removed between the two steps is tried again, a few times only.
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      writeFileSync(markerOf(profile), name, { flag: 'wx', mode: 0o600 })
      // Saved before markers existed (0.3.1, in the keychain): not ours to take.
      const old = await load(profile)
      if (old && old.name !== name) { writeFileSync(markerOf(profile), old.name, { mode: 0o600 }); return false }
      return true
    } catch (e) {
      if (codeOf(e) !== 'EEXIST') throw markerError(profile)
    }
    const holder = markerName(profile)
    if (holder === undefined) continue // just removed
    // (An empty marker, cut off while written, goes by its profile: unreadable().)
    if (holder !== null && (holder || profile) === name) return true
    const there = await load(profile)
    if (there) return there.name === name
    if (holder === null) throw markerError(profile)
    return false
  }
  throw markerError(profile)
}

function writeCredentials(f: string, c: Credentials) {
  writeFileSync(f, JSON.stringify(c), { mode: 0o600 })
  chmodSync(f, 0o600)
}

/** Returns where they were saved. */
export async function save(profile: string, c: Credentials): Promise<'keychain' | string> {
  ensureDir()
  writeFileSync(markerOf(profile), c.name, { mode: 0o600 })
  const e = await entry(profile)
  let inKeychain = false
  try {
    e?.setPassword(JSON.stringify(c))
    inKeychain = !!e
  } catch { /* fall back to the file */ }
  const f = fileOf(profile)
  if (inKeychain) {
    // No older file left to win over it; one that can't be removed gets these.
    try { rmSync(f, { force: true }) } catch { writeCredentials(f, c) }
    return 'keychain'
  }
  writeCredentials(f, c)
  try { e?.deletePassword() } catch { /* locked: the file wins over it */ }
  return f
}

/**
 * `save`, for connect: once the new credentials are saved, `purge` gets the
 * agent they replaced in this profile, when it could be read. A purge that
 * fails doesn't undo or fail the connection.
 */
export async function saveReplacing(profile: string, c: Credentials, purge: (agentId: string) => void): Promise<'keychain' | string> {
  const old = await load(profile)
  const where = await save(profile, c)
  if (old && old.agentId !== c.agentId) {
    try { purge(old.agentId) } catch { /* the age sweep still removes them */ }
  }
  return where
}

/** Forgets a profile. False when the keychain couldn't be changed (a copy may be left there). */
export async function remove(profile: string): Promise<boolean> {
  const e = await entry(profile)
  let done = true
  try { e?.deletePassword() } catch { done = false }
  rmSync(fileOf(profile), { force: true })
  rmSync(markerOf(profile), { force: true })
  return done
}

/**
 * `disconnect`: forgets the agent the profile asked for finds. One that can't
 * be read is only forgotten when `--profile` named its profile.
 */
export async function disconnect(asked: string, flag: string | undefined, purge: (agentId: string) => void): Promise<{ ok: boolean; lines: string[] }> {
  const r = await resolveAgent(asked)
  let profile: string, line: string
  if (r.creds) {
    purge(r.creds.agentId)
    profile = r.profile
    line = `Forgot "${r.creds.name}" here (profile ${profile}). Revoke it in the extension too.`
  } else if (flag && r.unreadable?.profile === flag) {
    profile = flag
    line = `Forgot profile ${profile} here. Revoke "${r.unreadable.name}" in the OTPilot extension → Agents: its credentials couldn't be read, so it is still connected there.`
  } else return { ok: false, lines: [r.message] }
  const lines = [line]
  if (!await remove(profile)) lines.push(`The system keychain couldn't be changed (locked?). If it holds a copy, unlock it and run disconnect --profile ${profile} again.`)
  return { ok: true, lines }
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
