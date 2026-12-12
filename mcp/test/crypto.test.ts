import { describe, expect, it, vi } from 'vitest'
import { agentCode } from '../src/code.js'
import { generateKeyPair } from '../src/ecies.js'
import { fieldValue, findGrant, loadGrants, openGrants } from '../src/grants.js'
import { FakeApi, grantRow, loginItem, openFrom } from './helpers.js'

describe('verification code', () => {
  it('matches the shared vector (web/src/lib/agentCode.ts, extension/agents.js)', () => {
    const key = Buffer.from([4, ...new Array(64).fill(7)]).toString('base64')
    expect(agentCode(key)).toBe('5ZOI-GAGN')
  })
})

describe('grants', () => {
  it('opens what the extension wrapped to this agent (keys.js → ecies.ts)', async () => {
    const keys = await generateKeyPair()
    const item = loginItem()
    const row = await grantRow(item, keys.publicKey, { commands: ['psql'] })
    const api = new FakeApi((m, p, b) => (p === '/agent/grants' ? { body: { grants: [row] } } : p === '/agent/grants/open' ? openFrom([row], b) : undefined))
    const [g] = await loadGrants(api, keys.privateJwk)
    expect(g.title).toBe('Staging')
    expect(g.commands).toEqual(['psql'])
    const { items } = await openGrants(api, keys.privateJwk, [g], 'run', '')
    expect(await fieldValue(items.get(g.itemId)!, 'password')).toBe('hunter2-secret')
  })

  it('names an ask-every-time grant from its label while its values are held back', async () => {
    const keys = await generateKeyPair()
    const row = await grantRow(loginItem({ title: 'Bank' }), keys.publicKey, { askEveryTime: true, withheld: true })
    const api = new FakeApi((m, p) => (p === '/agent/grants' ? { body: { grants: [row] } } : undefined))
    const [g] = await loadGrants(api, keys.privateJwk)
    expect([g.title, g.askEveryTime]).toEqual(['Bank', true])
  })

  it('skips a grant wrapped to another key', async () => {
    const mine = await generateKeyPair()
    const other = await generateKeyPair()
    const row = await grantRow(loginItem(), other.publicKey)
    const api = new FakeApi(() => ({ body: { grants: [row] } }))
    expect(await loadGrants(api, mine.privateJwk)).toEqual([])
  })

  it('finds an account by exact name, else by the one name containing it', () => {
    const g = (title: string) => ({ itemId: title, title, urls: [], type: 'login', scope: { kind: 'login' as const }, expiresAt: null, askEveryTime: false, commands: [], item: null })
    const all = [g('GitHub'), g('AWS staging'), g('AWS prod')]
    expect(findGrant(all, 'github').title).toBe('GitHub')
    expect(() => findGrant(all, 'aws')).toThrow(/several/)
    expect(() => findGrant(all, 'bank')).toThrow(/request_access/)
  })

  it('never hands out a crypto wallet\'s recovery phrase or keys, even when its copy carries them', async () => {
    const keys = await generateKeyPair()
    const wallet = loginItem({
      type: 'wallet', title: 'Phantom',
      fields: [
        { id: 'wallet', label: 'Wallet app', kind: 'text', value: 'Phantom' },
        { id: 'seed', label: 'Recovery phrase', kind: 'hidden', format: 'bip39', value: 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about' },
        { id: 'privateKey', label: 'Private key', kind: 'hidden', value: '5Kb8kLf9zgWQnogidDA76MzPL6TsZZY36hWXMssSzNydYXYB9KF' },
        { id: 'addr-1', label: 'Solana', kind: 'text', format: 'address', value: '7EcDhSYGxXyscszYEp35KHN8vvw3svAuLKTzXwCFLtV' },
      ],
    })
    const row = await grantRow(wallet, keys.publicKey)
    const api = new FakeApi((m, p, b) => (p === '/agent/grants' ? { body: { grants: [row] } } : p === '/agent/grants/open' ? openFrom([row], b) : undefined))
    const [g] = await loadGrants(api, keys.privateJwk)
    const opened = (await openGrants(api, keys.privateJwk, [g], 'run', '')).items.get(g.itemId)!
    expect(opened.fields.map(f => f.id)).toEqual(['wallet', 'addr-1'])
    expect(await fieldValue(opened, 'Solana')).toBe('7EcDhSYGxXyscszYEp35KHN8vvw3svAuLKTzXwCFLtV')
    await expect(fieldValue(opened, 'seed')).rejects.toThrow(/never available to agents/)
    await expect(fieldValue(opened, 'Recovery phrase')).rejects.toThrow(/never available to agents/)
    await expect(fieldValue(wallet, 'private key')).rejects.toThrow(/never available to agents/)
  })

  it('drops security answers from ordinary agent copies; recovery codes are included', async () => {
    const keys = await generateKeyPair()
    const bank = loginItem({
      title: 'Bank',
      fields: [
        { id: 'username', label: 'Username', kind: 'text', value: 'me' },
        { id: 'c-1', label: 'City of birth', kind: 'hidden', format: 'question', custom: true, section: 'Security questions', value: 'Rosario' },
        { id: 'c-2', label: 'Customer no.', kind: 'text', custom: true, value: '77' },
        { id: 'c-3', label: 'Recovery code', kind: 'hidden', format: 'recovery-code', custom: true, value: 'mock-recovery-code' },
      ],
    })
    const row = await grantRow(bank, keys.publicKey)
    const api = new FakeApi((m, p, b) => (p === '/agent/grants' ? { body: { grants: [row] } } : p === '/agent/grants/open' ? openFrom([row], b) : undefined))
    const [g] = await loadGrants(api, keys.privateJwk)
    const opened = (await openGrants(api, keys.privateJwk, [g], 'run', '')).items.get(g.itemId)!
    // Security questions are still dropped; recovery codes are now included.
    expect(opened.fields.map(f => f.id)).toEqual(['username', 'c-2', 'c-3'])
    await expect(fieldValue(opened, 'City of birth')).rejects.toThrow(/no "City of birth"/)
    expect(await fieldValue(opened, 'Recovery code')).toBe('mock-recovery-code')
  })

  it('a fresh 2FA code from the extension\'s own TOTP (RFC 6238 vector)', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(59_000)
    const item = loginItem({ totp: { secret: '3132333435363738393031323334353637383930', digits: 8, period: 30 } })
    expect(await fieldValue(item, 'totp')).toBe('94287082')
    vi.useRealTimers()
  })
})
