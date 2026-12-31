import { execFileSync } from 'node:child_process'
import { win32 } from 'node:path'
import { saveError, type SaveCode } from './sessionFiles.js'

/**
 * How the script says why it stopped: its exit code, never its output (which
 * holds paths and is in the system's language). Any other code is `other`.
 */
const EXIT: Record<number, SaveCode> = { 40: 'unsafe', 41: 'denied', 42: 'busy', 43: 'disk_full', 44: 'content', 45: 'other' }

// Windows PowerShell 5.1 uses .NET Framework's ACL-at-creation APIs. File data
// and paths travel on a UTF-8 stdin pipe only, not in the command line, env,
// shell source, a temporary script or PowerShell's output.
//
// Script ordering (critical for security):
//   1. Create/validate .otpilot and sessions/ with private ACLs (or fail).
//   2. Create/validate per-agent subdir with private ACL (or fail).
//   3. ONLY when writing a file: write .gitignore with CreateNew (O_EXCL) first
//      (after all validation), then write the session file atomically.
//
// The .gitignore is written lazily (on first write, not on sessionDir), so
// that sessionDir() alone never leaves any file behind in an empty directory.
// This guarantees "no file written if ACL check fails" for rejection tests.
const script = String.raw`
$ErrorActionPreference = 'Stop'
$phase = 'read'
try {
$reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)
$request = ConvertFrom-Json -InputObject ($reader.ReadToEnd())
$phase = 'check' # nothing is written until 'write'
$sidType = [Security.Principal.SecurityIdentifier]
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$trusted = @($user.Value, 'S-1-5-18', 'S-1-5-32-544') # user, SYSTEM, local Administrators
$full = [Security.AccessControl.FileSystemRights]::FullControl
$mutation = [int][Security.AccessControl.FileSystemRights]'Write, Delete, DeleteSubdirectoriesAndFiles, ChangePermissions, TakeOwnership' -bor 0x50000000

function New-PrivateAcl([bool] $directory) {
  $acl = if ($directory) { [Security.AccessControl.DirectorySecurity]::new() } else { [Security.AccessControl.FileSecurity]::new() }
  $inherit = if ($directory) { [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit' } else { [Security.AccessControl.InheritanceFlags]::None }
  $acl.SetOwner($user)
  $acl.SetAccessRuleProtection($true, $false)
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user, $full, $inherit, [Security.AccessControl.PropagationFlags]::None, 'Allow'))
  return $acl
}

function Assert-SafeAcl($acl, [bool] $private) {
  if ($acl.GetOwner($sidType).Value -notin $trusted) { throw [Security.SecurityException]::new('untrusted owner') }
  $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
  if ($null -eq $descriptor.DiscretionaryAcl) { throw [Security.SecurityException]::new('null discretionary ACL') }
  $ownFull = $false
  foreach ($ace in $acl.GetAccessRules($true, $true, $sidType)) {
    $effectiveHere = -not ($ace.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly)
    if ($ace.AccessControlType -eq 'Deny') {
      if ($private) { throw [Security.SecurityException]::new('unexpected deny on private storage') }
      continue
    }
    if ($ace.IdentityReference.Value -notin $trusted -and ($private -or ($effectiveHere -and ([int]$ace.FileSystemRights -band $mutation)))) {
      throw [Security.SecurityException]::new('untrusted access')
    }
    if ($effectiveHere -and $ace.IdentityReference.Value -eq $user.Value -and ($ace.FileSystemRights -band $full) -eq $full) { $ownFull = $true }
  }
  if ($private -and -not $ownFull) { throw [Security.SecurityException]::new('no private access for this user') }
}

function Assert-Directory([string] $path, [bool] $private) {
  $attrs = [IO.File]::GetAttributes($path)
  if (($attrs -band [IO.FileAttributes]::ReparsePoint) -or -not ($attrs -band [IO.FileAttributes]::Directory)) { throw [Security.SecurityException]::new('not an ordinary directory') }
  Assert-SafeAcl ([IO.Directory]::GetAccessControl($path)) $private
}

$profileRoot = $request.root
$parent = [IO.Path]::Combine($profileRoot, '.otpilot')
$sessionsDir = [IO.Path]::Combine($parent, 'sessions')
# Optional per-agent subdirectory (must be a simple slug, validated by the caller).
$agentId = $request.agentId
$dir = if ($agentId) { [IO.Path]::Combine($sessionsDir, $agentId) } else { $sessionsDir }

# --- Step 1: validate profileRoot as an ordinary directory, then create/validate .otpilot and sessions/ ---
# profileRoot is not required to be private (home-dir ACLs are managed by the OS),
# but it must be an ordinary directory (not a reparse point) owned by a trusted principal
# and not writable by untrusted users.
Assert-Directory $profileRoot $false
foreach ($path in @($parent, $sessionsDir)) {
  if (-not [IO.Directory]::Exists($path) -and -not $request.file) {
    $null = [IO.Directory]::CreateDirectory($path, (New-PrivateAcl $true))
  }
  # .otpilot is validated loosely (existing installs may have inherited ACEs);
  # sessions/ and per-agent subdirs must be strictly private.
  Assert-Directory $path ($path -eq $sessionsDir)
}

# --- Step 2: per-agent subdir ---
if ($agentId) {
  if (-not [IO.Directory]::Exists($dir) -and -not $request.file) {
    $null = [IO.Directory]::CreateDirectory($dir, (New-PrivateAcl $true))
  }
  if ([IO.Directory]::Exists($dir)) {
    Assert-Directory $dir $true
  } elseif ($request.file) {
    throw [Security.SecurityException]::new('agent session directory does not exist')
  }
}

# --- Step 3+4: write .gitignore and session file (only on write, after all validation) ---
# The .gitignore is written lazily so that a sessionDir()-only call never leaves
# any file behind. This guarantees that ACL-rejection tests see an empty directory.
if ($request.file) {
  if ($request.file -cnotmatch '^[0-9a-f-]{36}\.json$') { throw 'invalid session filename' }
  $phase = 'write'

  # .gitignore: CreateNew (O_EXCL equivalent) — never follows a symlink.
  $gi = [IO.Path]::Combine($sessionsDir, '.gitignore')
  if (-not [IO.File]::Exists($gi)) {
    try {
      $stream = [IO.FileStream]::new($gi, 'CreateNew', $full, 'None', 4096, 'None', (New-PrivateAcl $false))
      try { $bytes = [Text.Encoding]::UTF8.GetBytes("*"+[char]10); $stream.Write($bytes, 0, $bytes.Length) } finally { $stream.Dispose() }
    } catch [IO.IOException] { <# already created by another process - fine #> }
  }

  # Session file: staging → atomic rename.
  # NOTE: parentheses around the -replace expression are required; otherwise
  # PowerShell passes 3 arguments to [IO.Path]::Combine instead of 2.
  $finalPath = [IO.Path]::Combine($dir, $request.file)
  $stagingFile = [IO.Path]::Combine($dir, ($request.file -replace '\.json$', '.staging'))
  $stream = [IO.FileStream]::new($stagingFile, 'CreateNew', $full, 'None', 4096, 'None', (New-PrivateAcl $false))
  try {
    $phase = 'acl'
    $acl = $stream.GetAccessControl()
    Assert-SafeAcl $acl $true
    if (-not $acl.AreAccessRulesProtected -or $acl.GetOwner($sidType).Value -ne $user.Value) { throw [Security.SecurityException]::new('unexpected file ACL') }
    $phase = 'write'
    $bytes = [Text.Encoding]::UTF8.GetBytes([string]$request.content)
    $stream.Write($bytes, 0, $bytes.Length)
    $stream.Flush()
  } catch {
    $stream.Dispose()
    try { [IO.File]::Delete($stagingFile) } catch { }
    throw
  } finally { $stream.Dispose() }
  [IO.File]::Move($stagingFile, $finalPath)
}
} catch {
  # Method calls wrap the .NET exception: look down the chain.
  $code = 45
  $noCommand = $false
  for ($e = $_.Exception; $e; $e = $e.InnerException) {
    if ($e -is [Security.SecurityException]) { $code = 40; break }
    # Refused while checking a folder or the new file's ACL: privacy can't be
    # verified. Only a refused write is 'denied'.
    if ($e -is [UnauthorizedAccessException]) { $code = if ($phase -eq 'write') { 41 } else { 40 }; break }
    if ($e -is [Management.Automation.CommandNotFoundException]) { $noCommand = $true }
    if ($e -is [IO.IOException]) {
      $win32 = $e.HResult -band 0xFFFF
      if ($win32 -eq 32 -or $win32 -eq 33) { $code = 42; break } # sharing / lock violation
      if ($win32 -eq 39 -or $win32 -eq 112) { $code = 43; break } # disk full
    }
  }
  # Any other failure while checking the folders or the new file's ACL leaves
  # privacy unverified too.
  if ($phase -in 'check', 'acl' -and $code -eq 45 -and -not $noCommand) { $code = 40 }
  # A request that can't be read is its size or JSON, unless the command that
  # reads it didn't load.
  if ($phase -eq 'read') { $code = if ($noCommand) { 45 } else { 44 } }
  exit $code
}
`

/** What execFileSync threw, as a code. */
function failureCode(e: unknown): SaveCode {
  const { code, status } = e as { code?: unknown; status?: unknown }
  if (code === 'ETIMEDOUT') return 'timeout'
  if (typeof status === 'number') return EXIT[status] ?? 'other'
  return typeof code === 'string' ? 'no_start' : 'other'
}

export function windowsSessionFiles(root: string, file?: string, content?: string, agentId?: string) {
  const systemRoot = process.env.SystemRoot
  if (!systemRoot || !win32.isAbsolute(systemRoot)) throw saveError('no_start')
  const system32 = win32.join(systemRoot, 'System32')
  const input = JSON.stringify({ root, file, content, agentId: agentId ?? null })
  try {
    execFileSync(win32.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      // Killed at the timeout; execFileSync returns once it has exited, so
      // nothing is written after this call.
      { cwd: system32, input, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, timeout: 15_000 })
  } catch (e) { throw saveError(failureCode(e)) }
}
