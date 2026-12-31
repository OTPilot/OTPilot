import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { NoSessionDir, saveCode, sessionDir, writeSession } from '../src/sessionFiles.js'
import { agentSessionDir, purgeAgentSessions, purgeExpired, retireSession, SESSION_TTL_MS, writeSessionAtomic } from '../src/sessionStore.js'

/**
 * A fault injected into the session script, on its way to the real PowerShell:
 * `code` runs before or after the staging file becomes the session, while the
 * request is read, while the folders are checked or after the new file's ACL is read.
 */
const fault = vi.hoisted(() => ({ at: undefined as undefined | { when: 'before' | 'after' | 'read' | 'check' | 'acl'; code: string; timeoutMs?: number } }))
vi.mock('node:child_process', async real => {
  const mod = await real<typeof import('node:child_process')>()
  return { ...mod, execFileSync: (file: string, args: string[], options: any) => {
    const f = fault.at
    const i = args.indexOf('-EncodedCommand') + 1
    const script = Buffer.from(args[i], 'base64').toString('utf16le')
    const move = '[IO.File]::Move($stagingFile, $finalPath)'
    if (!f || !script.includes(move)) return mod.execFileSync(file, args, options)
    const anchor = { before: move, after: move, read: '$request = ConvertFrom-Json', check: '$profileRoot = $request.root', acl: '$acl = $stream.GetAccessControl()' }[f.when]
    const after = f.when === 'after' || f.when === 'acl'
    const changed = script.replace(anchor, () => after ? `${anchor}\n  ${f.code}` : `${f.code}\n  ${anchor}`)
    if (changed === script) throw new Error(`no place for the fault: ${f.when}`)
    return mod.execFileSync(file, args.map((a, n) => n === i ? Buffer.from(changed, 'utf16le').toString('base64') : a),
      { ...options, ...(f.timeoutMs ? { timeout: f.timeoutMs } : {}) })
  } }
})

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
  afterEach(() => { fault.at = undefined; rmSync(root, { force: true, recursive: true }) })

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

  const expired = (dir: string) => {
    const file = join(dir, `${randomUUID()}.json`)
    writeFileSync(file, '{}')
    const old = (Date.now() - SESSION_TTL_MS - 60_000) / 1_000
    utimesSync(file, old, old)
    return file
  }

  it("the sweep removes another agent's expired session and keeps its live one", () => {
    const mine = agentSessionDir('mine', root)
    const other = agentSessionDir('earlier', root)
    const live = writeSessionAtomic(other, { cookies: [] })
    const gone = expired(other)
    purgeExpired(mine)
    expect(existsSync(gone)).toBe(false)
    expect(existsSync(live)).toBe(true)
  })

  it('the sweep skips a junction in place of an agent folder and goes on to the rest', () => {
    const mine = agentSessionDir('mine', root)
    const target = mkdtempSync(join(root, 'target-'))
    const kept = expired(target)
    symlinkSync(target, join(dirname(mine), 'a-junction'), 'junction')
    const gone = expired(agentSessionDir('z-last', root))
    purgeExpired(mine)
    expect(existsSync(kept)).toBe(true)
    expect(existsSync(gone)).toBe(false)
  })

  /** The code a write fails with, and what it left in the session folder. */
  function failedWrite(dir: string) {
    try { writeSessionAtomic(dir, { cookies: [] }) } catch (e) {
      return { code: saveCode(e), message: String((e as Error).message), left: readdirSync(dir).filter(n => n !== '.gitignore') }
    }
    throw new Error('the write did not fail')
  }

  it('a file held by another handle is `busy`, and nothing stays', () => {
    const dir = agentSessionDir('busy', root)
    fault.at = { when: 'before', code: "$held = [IO.File]::Open($stagingFile, 'Open', 'Read', 'None')" }
    expect(failedWrite(dir)).toMatchObject({ code: 'busy', left: [] })
    fault.at = undefined
    expect(existsSync(writeSessionAtomic(dir, { cookies: [] }))).toBe(true)
  })

  it.each([
    ['disk_full', "throw [IO.IOException]::new('x', -2147024784)"],
    ['denied', "throw [UnauthorizedAccessException]::new('x')"],
    ['other', "throw 'x'"],
    ['other', 'exit 7'],
  ])('the script says why it stopped with a code: %s', (code, inject) => {
    const dir = agentSessionDir('codes', root)
    fault.at = { when: 'before', code: inject }
    const r = failedWrite(dir)
    expect(r).toMatchObject({ code, left: [] })
    expect(r.message).not.toContain(root)
  })

  it.each([
    ['check', "throw [UnauthorizedAccessException]::new('x')", 'unsafe'],
    ['acl', "throw [UnauthorizedAccessException]::new('x')", 'unsafe'],
    ['acl', "throw [Security.SecurityException]::new('x')", 'unsafe'],
    ['check', "throw [NotSupportedException]::new('x')", 'unsafe'],
    ['check', "throw [IO.DirectoryNotFoundException]::new('x')", 'unsafe'],
    ['acl', "throw [NotSupportedException]::new('x')", 'unsafe'],
    ['acl', "throw [IO.DirectoryNotFoundException]::new('x')", 'unsafe'],
    ['check', 'Nope-NotACommand', 'other'],
    ['check', "throw [IO.IOException]::new('x', -2147024864)", 'busy'],
    ['acl', "throw [IO.IOException]::new('x', -2147024784)", 'disk_full'],
    ['read', 'Nope-NotACommand', 'other'],
    ['read', "throw 'x'", 'content'],
  ] as const)('failing in the %s phase with %s is %s', (when, inject, code) => {
    const dir = agentSessionDir('phases', root)
    fault.at = { when, code: inject }
    expect(failedWrite(dir)).toMatchObject({ code, left: [] })
  })

  it('a deny ACE on the folder is `unsafe`', () => {
    const dir = agentSessionDir('deny', root)
    ps(dir, `
      $acl = [IO.Directory]::GetAccessControl($path)
      $me = [Security.Principal.WindowsIdentity]::GetCurrent().User
      $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($me, 'CreateFiles', 'Deny'))
      [IO.Directory]::SetAccessControl($path, $acl)
    `)
    expect(() => writeSessionAtomic(dir, {})).toThrow(NoSessionDir)
    expect(readdirSync(dir)).toEqual([])
  })

  it('a foreign ACE on the folder is `unsafe`, never retried as something else', () => {
    const dir = agentSessionDir('unsafe', root)
    ps(dir, `
      $acl = [IO.Directory]::GetAccessControl($path)
      $everyone = [Security.Principal.SecurityIdentifier]::new('S-1-1-0')
      $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($everyone, 'ReadAndExecute', 'Allow'))
      [IO.Directory]::SetAccessControl($path, $acl)
    `)
    expect(() => writeSessionAtomic(dir, {})).toThrow(NoSessionDir)
    expect(readdirSync(dir)).toEqual([])
  })

  it.each(['before', 'after'] as const)('a PowerShell killed by its timeout %s the rename leaves nothing and writes nothing later', async when => {
    const dir = agentSessionDir(`timeout-${when}`, root)
    const reached = join(root, 'reached')
    const late = join(root, 'late')
    fault.at = { when, timeoutMs: 10_000, code: `[IO.File]::WriteAllText([IO.Path]::Combine($profileRoot, 'reached'), 'x'); Start-Sleep -Seconds 20; [IO.File]::WriteAllText([IO.Path]::Combine($profileRoot, 'late'), 'x')` }
    expect(failedWrite(dir)).toMatchObject({ code: 'timeout', left: [] })
    expect(existsSync(reached)).toBe(true) // it was at that point when killed
    await new Promise(r => setTimeout(r, 22_000))
    expect(existsSync(late)).toBe(false)
    expect(readdirSync(dir)).toEqual([])
  })

  it.each([1, 5, 20])('writes a %i MB session through Windows PowerShell 5.1', mb => {
    const dir = agentSessionDir(`size-${mb}`, root)
    const value = 'sintético "\\ '.repeat(128)
    const origins = [{ origin: 'https://app.example', localStorage: Array.from({ length: Math.ceil(mb * 1024 * 1024 / value.length) }, (_, i) => ({ name: `k${i}`, value })) }]
    const state = { cookies: [], origins }
    const started = performance.now()
    const file = writeSessionAtomic(dir, state)
    process.stdout.write(`session ${mb} MB (${JSON.stringify(state).length} chars): ${Math.round(performance.now() - started)} ms\n`)
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(state)
  })
})
