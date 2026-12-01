import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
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
    expect(JSON.parse(readFileSync(join(dir, 'profiles.json'), 'utf8'))).toEqual(['codex', 'default'])
    await store.remove('codex')
    expect(await store.saved()).toEqual([{ profile: 'default', name: 'Claude Code' }])
    expect(JSON.parse(readFileSync(join(dir, 'profiles.json'), 'utf8'))).toEqual(['default'])
  })

  it('finds a profile saved before the list existed (0.3.1: mcp-claude-code.json only)', async () => {
    await store.save('team-bot', creds('Team bot'))
    rmSync(join(dir, 'profiles.json'))
    expect(await store.saved()).toEqual([{ profile: 'team-bot', name: 'Team bot' }])
    expect(chooseProfile('default', await store.saved())).toBe('team-bot')
  })
})
