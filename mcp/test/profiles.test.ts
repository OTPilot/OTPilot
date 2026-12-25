import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { chooseProfile, connectProfile, connectSteps, missingMessage, setupLines } from '../src/profiles.js'
import * as store from '../src/store.js'

const creds = (name: string) => ({ apiUrl: 'http://x', agentId: name, name, token: 't', publicKey: 'p', privateJwk: {} })

describe('connect: where an agent is saved', () => {
  it('the first agent goes to default, whatever --name says (what plain serve / status use)', () => {
    expect(connectProfile('Claude Code', [])).toBe('default')
    expect(connectProfile('Codex', [])).toBe('default')
  })

  it('a second agent gets its own profile and never replaces the first', () => {
    expect(connectProfile('Codex', [{ profile: 'default', name: 'Claude Code' }])).toBe('codex')
    expect(connectProfile('Default', [{ profile: 'default', name: 'Claude Code' }])).toBe('agent')
  })

  it("a second agent never takes default from one the plain server finds as the only one (0.3.1's claude-code)", () => {
    const legacy = [{ profile: 'claude-code', name: 'Claude Code' }]
    expect(chooseProfile('default', legacy)).toBe('claude-code')
    const codex = connectProfile('Codex', legacy)
    expect(codex).toBe('codex')
    // the plain server never gets Codex's credentials: it now asks which one
    expect(chooseProfile('default', [...legacy, { profile: codex, name: 'Codex' }])).toBeNull()
  })

  it("a name's profile already used by another agent gets a unique one", () => {
    const saved = [{ profile: 'default', name: 'Claude Code' }, { profile: 'codex', name: 'Codex (old laptop)' }]
    expect(connectProfile('Codex', saved)).toBe('codex-2')
    expect(connectProfile('Codex', [...saved, { profile: 'codex-2', name: 'Other' }])).toBe('codex-3')
  })

  it('the same agent connecting again replaces its own profile', () => {
    expect(connectProfile('Claude Code', [{ profile: 'default', name: 'Claude Code' }])).toBe('default')
    // connected with --name before 0.3.2: reconnecting keeps the profile its configuration names
    expect(connectProfile('Claude Code', [{ profile: 'claude-code', name: 'Claude Code' }])).toBe('claude-code')
    expect(connectProfile('Codex', [{ profile: 'default', name: 'Claude Code' }, { profile: 'codex', name: 'Codex' }])).toBe('codex')
  })
})

describe('serve / status: which agent a profile finds', () => {
  it('the profile asked for when it is saved', () => {
    const saved = [{ profile: 'default', name: 'Claude Code' }, { profile: 'codex', name: 'Codex' }]
    expect(chooseProfile('default', saved)).toBe('default')
    expect(chooseProfile('codex', saved)).toBe('codex')
  })

  it('plain serve finds the only agent here, connected with --name "Claude Code" before 0.3.2', () => {
    expect(chooseProfile('default', [{ profile: 'claude-code', name: 'Claude Code' }])).toBe('claude-code')
  })

  it("the plugin's --profile claude-code finds Claude Code connected into default", () => {
    expect(chooseProfile('claude-code', [{ profile: 'default', name: 'Claude Code' }])).toBe('default')
    expect(chooseProfile('codex', [{ profile: 'default', name: 'Codex' }, { profile: 'claude-code', name: 'Claude Code' }])).toBe('default')
  })

  it("never another agent's identity when several fit, or for a profile naming another agent", () => {
    expect(chooseProfile('default', [{ profile: 'claude-code', name: 'Claude Code' }, { profile: 'codex', name: 'Codex' }])).toBeNull()
    expect(chooseProfile('codex', [{ profile: 'default', name: 'Claude Code' }])).toBeNull()
    expect(chooseProfile('vps', [])).toBeNull()
    expect(chooseProfile('default', [])).toBeNull()
  })

  it('says which agents are here when none fits', () => {
    expect(missingMessage('default', [])).toContain('Run: npx -y @otpilot/mcp@latest connect')
    const m = missingMessage('default', [{ profile: 'claude-code', name: 'Claude Code' }, { profile: 'codex', name: 'Codex' }])
    expect(m).toContain('claude-code ("Claude Code"), codex ("Codex")')
    expect(m).toContain('--profile')
  })
})

describe('what connect prints', () => {
  it('the setup lines run the profile it was saved to', () => {
    const plain = setupLines('default', 'Claude Code').join('\n')
    expect(plain).toContain('claude mcp add otpilot -- npx -y @otpilot/mcp@latest\n')
    expect(plain).toContain('args = ["-y","@otpilot/mcp@latest"]')
    expect(plain).toContain('Claude Code plugin')
    const codex = setupLines('codex', 'Codex').join('\n')
    expect(codex).toContain('claude mcp add otpilot -- npx -y @otpilot/mcp@latest --profile codex')
    expect(codex).toContain('["-y","@otpilot/mcp@latest","--profile","codex"]')
    expect(codex).not.toContain('Claude Code plugin')
  })

  it('step 1 says to press the connect page’s button', () => {
    const steps = connectSteps('https://otpilot.app/agents/connect?p=1', true).join('\n')
    expect(steps).toContain('https://otpilot.app/agents/connect?p=1')
    expect(steps).toContain('"Codes match · Continue"')
    expect(steps).toContain('extension → Agents')
  })
})

describe('the plugin and the docs agree', () => {
  const root = join(__dirname, '..')
  it("the plugin's server finds an agent connected as the README says (connect --name \"Claude Code\")", () => {
    const args: string[] = JSON.parse(readFileSync(join(root, 'plugin', '.mcp.json'), 'utf8')).mcpServers.otpilot.args
    const i = args.indexOf('--profile')
    const profile = i < 0 ? 'default' : args[i + 1]
    expect(readFileSync(join(root, 'README.md'), 'utf8')).toContain('connect --name "Claude Code"')
    const saved = [{ profile: connectProfile('Claude Code', []), name: 'Claude Code' }]
    expect(chooseProfile(profile, saved)).toBe(saved[0].profile)
    // …and still when Codex was connected first
    const both = [{ profile: 'default', name: 'Codex' }]
    both.push({ profile: connectProfile('Claude Code', both), name: 'Claude Code' })
    expect(chooseProfile(profile, both)).toBe('claude-code')
  })
})

describe('store: the agents saved here', () => {
  let dir: string
  const before = { ...store.storeConfig }
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'otpilot-store-'))
    Object.assign(store.storeConfig, { dir, keychain: false })
  })
  afterEach(() => {
    Object.assign(store.storeConfig, before)
    rmSync(dir, { recursive: true, force: true })
  })

  it('lists every saved profile with its agent name, and forgets a removed one', async () => {
    expect(await store.saved()).toEqual([])
    await store.save('default', creds('Claude Code'))
    await store.save('codex', creds('Codex'))
    expect(await store.saved()).toEqual([{ profile: 'codex', name: 'Codex' }, { profile: 'default', name: 'Claude Code' }])
    expect(statSync(join(dir, 'mcp-codex.json')).mode & 0o777).toBe(0o600)
    expect(readFileSync(join(dir, 'profile-codex'), 'utf8')).toBe('Codex')
    await store.remove('codex')
    expect(await store.saved()).toEqual([{ profile: 'default', name: 'Claude Code' }])
    expect(existsSync(join(dir, 'profile-codex'))).toBe(false)
  })

  it('two connects finishing together never take the same profile', async () => {
    const connect = async (name: string) => {
      const profile = await store.pickProfile(name)
      await new Promise(r => setTimeout(r, 20)) // the other one picks meanwhile
      await store.save(profile, creds(name))
      return profile
    }
    const profiles = await Promise.all([connect('Claude Code'), connect('Codex'), connect('Cursor')])
    expect(new Set(profiles).size).toBe(3)
    expect(profiles.filter(p => p === 'default')).toHaveLength(1)
    expect((await store.saved()).map(s => s.name).sort()).toEqual(['Claude Code', 'Codex', 'Cursor'])
  })

  it('a claim is taken only by the same agent', async () => {
    expect(await store.claim('default', 'Claude Code')).toBe(true)
    expect(await store.claim('default', 'Codex')).toBe(false)
    expect(await store.claim('default', 'Claude Code')).toBe(true) // the same agent again
    expect(await store.unreadable()).toEqual([{ profile: 'default', name: 'Claude Code' }])
  })

  // A marker whose credentials can't be read (locked keychain, or a connect
  // that never saved): however old, it stays its agent's.
  it('never hands a profile with unreadable credentials to another agent', async () => {
    expect(await store.claim('default', 'Claude Code')).toBe(true)
    const old = new Date(Date.now() - 24 * 3600_000)
    utimesSync(join(dir, 'profile-default'), old, old)
    expect(await store.claim('default', 'Codex')).toBe(false)
    expect(await store.pickProfile('Codex')).toBe('codex')
    expect(await store.pickProfile('Claude Code')).toBe('default')
    expect(readFileSync(join(dir, 'profile-default'), 'utf8')).toBe('Claude Code')
  })

  it('a connect cut off while writing its credentials blocks no other connect', async () => {
    expect(await store.claim('default', 'Claude Code')).toBe(true)
    writeFileSync(join(dir, 'mcp-default.json'), '{"apiUrl":') // half written
    expect(await store.saved()).toEqual([])
    expect(await store.unreadable()).toEqual([{ profile: 'default', name: 'Claude Code' }])
    expect(await store.pickProfile('Codex')).toBe('codex')
  })

  it("never claims a profile holding another agent's credentials", async () => {
    await store.save('default', creds('Claude Code'))
    expect(await store.claim('default', 'Codex')).toBe(false)
    rmSync(join(dir, 'profile-default')) // saved by 0.3.1: no marker
    expect(await store.claim('default', 'Codex')).toBe(false)
    expect(await store.pickProfile('Codex')).toBe('codex')
    expect(await store.pickProfile('Claude Code')).toBe('default')
  })

  it('finds a profile saved before markers existed (0.3.1: mcp-claude-code.json only)', async () => {
    await store.save('team-bot', creds('Team bot'))
    rmSync(join(dir, 'profile-team-bot'))
    expect(await store.saved()).toEqual([{ profile: 'team-bot', name: 'Team bot' }])
    expect(chooseProfile('default', await store.saved())).toBe('team-bot')
  })
})

describe('store: saved but unreadable is not "not connected"', () => {
  let dir: string
  const before = { ...store.storeConfig }
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'otpilot-store-'))
    Object.assign(store.storeConfig, { dir, keychain: false })
  })
  afterEach(() => {
    Object.assign(store.storeConfig, before)
    rmSync(dir, { recursive: true, force: true })
  })
  /** Saved in a keychain that can't be read now: only the marker is left to see. */
  const locked = (profile: string, name: string) => writeFileSync(join(dir, `profile-${profile}`), name)
  const message = async (asked: string) => {
    const r = await store.resolveAgent(asked)
    expect(r.creds).toBeNull()
    return r.creds ? '' : r.message
  }

  it('says the agent is saved, how to unlock, and only then to reconnect', async () => {
    locked('pi', 'Pi')
    const m = await message('pi')
    expect(m).toContain('"Pi" is saved here (profile pi)')
    expect(m).toContain('security unlock-keychain')
    expect(m).toContain('new terminal')
    expect(m).toMatch(/Only if it still can't be read.*connect --name "Pi" --profile pi/)
    expect(m).not.toContain('No agent connected')
    expect(m).not.toContain(dir)
  })

  it('a half-written file is unreadable too, and nothing of it is shown', async () => {
    locked('default', 'Claude Code')
    writeFileSync(join(dir, 'mcp-default.json'), '{"token":"otpa_secret",')
    const m = await message('default')
    expect(m).toContain('is saved here')
    expect(m).not.toContain('otpa_')
  })

  it('never serves another agent instead', async () => {
    await store.save('codex', creds('Codex'))
    locked('default', 'Claude Code')
    expect(await message('default')).toContain('"Claude Code" is saved here')
    // the plugin's profile: Claude Code, saved as default
    expect(await message('claude-code')).toContain('"Claude Code" is saved here (profile default)')
    rmSync(join(dir, 'profile-default'))
    locked('pi', 'Pi')
    expect(await message('default')).toContain('codex ("Codex"), pi ("Pi")')
    expect((await store.resolveAgent('codex')).creds?.name).toBe('Codex')
  })

  it('nothing saved is still "not connected"', async () => {
    expect(await message('pi')).toContain('No agent connected here (profile pi)')
  })
})
