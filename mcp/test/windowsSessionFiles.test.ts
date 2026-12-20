import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { NoSessionDir, sessionDir, writeSession } from '../src/sessionFiles.js'
import { agentSessionDir, purgeAgentSessions, purgeExpired, retireSession, SESSION_TTL_MS, writeSessionAtomic } from '../src/sessionStore.js'

function ps(path: string, command: string) {
  const exe = join(process.env.SystemRoot!, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const script = `$ErrorActionPreference = 'Stop'; $path = [Console]::In.ReadToEnd(); ${command}`
  return execFileSync(exe, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { input: path, encoding: 'utf8' }).trim()
}

const summarizeAcl = (object: 'Directory' | 'File') => `
$acl = [IO.${object}]::GetAccessControl($path)
$sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
ConvertTo-Json -Compress @{
  own = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -eq $sid.Value
  protected = $acl.AreAccessRulesProtected
  onlyMe = @($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]) | Where-Object {
    $_.IdentityReference.Value -ne $sid.Value -or $_.AccessControlType -ne 'Allow'
  }).Count -eq 0
}`

describe.skipIf(process.platform !== 'win32')('Windows private session storage (NTFS ACLs)', () => {
  let root: string
  beforeEach(() => { root = mkdtempSync(join(homedir(), 'otpilot-acl-test-')) })
  afterEach(() => { rmSync(root, { force: true, recursive: true }) })

  it('creates protected owner-only ACLs on the folders and exclusive session file', () => {
    const dir = sessionDir(root)
    expect(dir).toBe(join(root, '.otpilot', 'sessions'))
    expect(sessionDir(root)).toBe(dir)
    const state = { cookies: [{ name: 'fixture', value: 'sesión-ficticia' }] }
    const first = writeSession(dir, state)
    const second = writeSession(dir, { cookies: [] })
    expect(first).not.toBe(second)
    expect(JSON.parse(readFileSync(first, 'utf8'))).toEqual(state)
    for (const [path, object] of [[dirname(dir), 'Directory'], [dir, 'Directory'], [first, 'File']] as const) {
      expect(JSON.parse(ps(path, summarizeAcl(object)))).toEqual({ own: true, protected: true, onlyMe: true })
    }
  })

  it('refuses to open or write after a foreign allow ACE appears', () => {
    const dir = sessionDir(root)
    ps(dir, `
      $acl = [IO.Directory]::GetAccessControl($path)
      $everyone = [Security.Principal.SecurityIdentifier]::new('S-1-1-0')
      $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($everyone, 'ReadAndExecute', 'Allow'))
      [IO.Directory]::SetAccessControl($path, $acl)
    `)
    expect(() => sessionDir(root)).toThrow(NoSessionDir)
    expect(() => writeSession(dir, { cookies: [] })).toThrow(NoSessionDir)
    expect(readdirSync(dir)).toEqual([])
  })

  it('rejects junctions to otherwise private directories', () => {
    const dir = sessionDir(root)
    const other = mkdtempSync(join(root, 'target-'))
    const target = sessionDir(other)
    rmSync(dir, { recursive: true })
    symlinkSync(target, dir, 'junction')
    expect(() => sessionDir(root)).toThrow(NoSessionDir)
    expect(() => writeSession(dir, {})).toThrow(NoSessionDir)
    expect(readdirSync(target)).toEqual([])
  })

  it('Cleanup preserves files outside the session store.', () => {
    const agentId = 'acl-chain'
    const dir = agentSessionDir(agentId, root)
    const fresh = writeSessionAtomic(dir, { cookies: [] })
    expect(readFileSync(fresh, 'utf8')).toBe('{"cookies":[]}')
    const sessions = dirname(dir)
    const target = mkdtempSync(join(root, 'target-'))
    mkdirSync(join(target, agentId))
    const kept = join(target, agentId, `${randomUUID()}.json`)
    writeFileSync(kept, '{}')
    const old = (Date.now() - SESSION_TTL_MS - 60_000) / 1_000
    utimesSync(kept, old, old)
    rmSync(sessions, { recursive: true })
    symlinkSync(target, sessions, 'junction')
    purgeExpired(dir)
    retireSession(join(dir, `${randomUUID()}.json`))
    retireSession(join(dir, basename(kept)))
    purgeAgentSessions(dir)
    expect(() => writeSessionAtomic(dir, {})).toThrow(NoSessionDir)
    expect(existsSync(kept)).toBe(true)
    expect(readdirSync(join(target, agentId))).toHaveLength(1)
  })
})
