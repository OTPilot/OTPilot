import { execFileSync } from 'node:child_process'
import { win32 } from 'node:path'

// Windows PowerShell 5.1 uses .NET Framework's ACL-at-creation APIs. File data
// and paths travel on a UTF-8 stdin pipe only, not in the command line, env,
// shell source, a temporary script or PowerShell's output.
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
$dir = [IO.Path]::Combine($parent, 'sessions')
Assert-Directory $profileRoot $false
foreach ($path in @($parent, $dir)) {
  if (-not [IO.Directory]::Exists($path) -and -not $request.file) {
    $null = [IO.Directory]::CreateDirectory($path, (New-PrivateAcl $true))
  }
  # Older installs can already have an ordinary .otpilot directory. It must
  # not be replaceable by an untrusted user; only sessions needs private reads.
  Assert-Directory $path ($path -eq $dir)
}
if ($request.file) {
  if ($request.file -cnotmatch '^[0-9a-f-]{36}\.json$') { throw 'invalid session filename' }
  $path = [IO.Path]::Combine($dir, $request.file)
  $stream = [IO.FileStream]::new($path, 'CreateNew', $full, 'None', 4096, 'None', (New-PrivateAcl $false))
  try {
    $acl = $stream.GetAccessControl()
    Assert-SafeAcl $acl $true
    if (-not $acl.AreAccessRulesProtected -or $acl.GetOwner($sidType).Value -ne $user.Value) { throw 'unexpected file ACL' }
    $bytes = [Text.Encoding]::UTF8.GetBytes([string]$request.content)
    $stream.Write($bytes, 0, $bytes.Length)
    $stream.Flush()
  } catch {
    $stream.Dispose()
    try { [IO.File]::Delete($path) } catch { }
    throw
  } finally { $stream.Dispose() }
}
`

export function windowsSessionFiles(root: string, file?: string, content?: string) {
  const systemRoot = process.env.SystemRoot
  if (!systemRoot || !win32.isAbsolute(systemRoot)) throw new Error('Windows system directory unavailable')
  const system32 = win32.join(systemRoot, 'System32')
  execFileSync(win32.join(system32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { cwd: system32, input: JSON.stringify({ root, file, content }), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, timeout: 15_000 })
}
