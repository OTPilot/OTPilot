import { execFileSync } from 'node:child_process'
import { win32 } from 'node:path'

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
$reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)
$request = ConvertFrom-Json -InputObject ($reader.ReadToEnd())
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
  if ($acl.GetOwner($sidType).Value -notin $trusted) { throw 'untrusted owner' }
  $descriptor = [Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorBinaryForm(), 0)
  if ($null -eq $descriptor.DiscretionaryAcl) { throw 'null discretionary ACL' }
  $ownFull = $false
  foreach ($ace in $acl.GetAccessRules($true, $true, $sidType)) {
    $effectiveHere = -not ($ace.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly)
    if ($ace.AccessControlType -eq 'Deny') {
      if ($private) { throw 'unexpected deny on private storage' }
      continue
    }
    if ($ace.IdentityReference.Value -notin $trusted -and ($private -or ($effectiveHere -and ([int]$ace.FileSystemRights -band $mutation)))) {
      throw 'untrusted access'
    }
    if ($effectiveHere -and $ace.IdentityReference.Value -eq $user.Value -and ($ace.FileSystemRights -band $full) -eq $full) { $ownFull = $true }
  }
  if ($private -and -not $ownFull) { throw 'no private access for this user' }
}

function Assert-Directory([string] $path, [bool] $private) {
  $attrs = [IO.File]::GetAttributes($path)
  if (($attrs -band [IO.FileAttributes]::ReparsePoint) -or -not ($attrs -band [IO.FileAttributes]::Directory)) { throw 'not an ordinary directory' }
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
    throw 'agent session directory does not exist'
  }
}

# --- Step 3+4: write .gitignore and session file (only on write, after all validation) ---
# The .gitignore is written lazily so that a sessionDir()-only call never leaves
# any file behind. This guarantees that ACL-rejection tests see an empty directory.
if ($request.file) {
  if ($request.file -cnotmatch '^[0-9a-f-]{36}\.json$') { throw 'invalid session filename' }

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
    $acl = $stream.GetAccessControl()
    Assert-SafeAcl $acl $true
    if (-not $acl.AreAccessRulesProtected -or $acl.GetOwner($sidType).Value -ne $user.Value) { throw 'unexpected file ACL' }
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
`

export function windowsSessionFiles(root: string, file?: string, content?: string, agentId?: string) {
  const systemRoot = process.env.SystemRoot
  if (!systemRoot || !win32.isAbsolute(systemRoot)) throw new Error('Windows system directory unavailable')
  const system32 = win32.join(systemRoot, 'System32')
  execFileSync(win32.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { cwd: system32, input: JSON.stringify({ root, file, content, agentId: agentId ?? null }), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, timeout: 15_000 })
}
