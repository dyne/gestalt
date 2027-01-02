import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';
import { assertWindowsReadReply, windowsReadArguments, windowsReadFailure } from '../runtime/windows-scratch-read.mjs';

export type WindowsReadHelper = () => Promise<string>;
type WindowsRequest = Record<string, unknown>;
type ReadReply = { stdout: Buffer; stderr: Buffer };
type WindowsRead = (executable: string, argv: string[]) => Promise<ReadReply>;
const execute = promisify(execFile);
const unexpectedPrincipal = 'ACL permits another principal';

/** A rejected write grant on the first namespace parent, distinct from an unsafe file ACL. */
export class WindowsParentAclError extends Error {}

export class WindowsStorageAclError extends Error {
  constructor(storagePath: unknown, cause?: unknown) {
    super(`Windows private storage: ${unexpectedPrincipal} (${storagePath})`, { cause });
  }
}

function canonicalLocalDrivePath(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const plain = value.startsWith('\\\\?\\') ? value.slice(4) : value;
  if (!/^[a-z]:\\/i.test(plain) || /[\x00-\x1f\x7f<>:"|?*\/]/.test(plain.slice(2)) ||
      path.win32.normalize(plain) !== plain) return false;
  if (plain.length === 3) return true;
  return plain.slice(3).split('\\').every(component => component && !/[ .]$/.test(component) &&
    !/^(?:con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])(?:\.|$)/i.test(component));
}

function completeReadRejection(error: unknown): string | undefined {
  const result = error as (Partial<ReadReply> & { code?: unknown; signal?: unknown; killed?: unknown }) | undefined;
  if (result?.code !== 1 || result.signal !== null || result.killed !== false ||
      !Buffer.isBuffer(result.stdout) || result.stdout.length !== 0 || !Buffer.isBuffer(result.stderr)) return undefined;
  return result.stderr.toString('utf8');
}

function unsupportedAce(diagnostic: string | undefined, pathCount: number): boolean {
  if (diagnostic === undefined) return false;
  const match = /^GESTALT_STORAGE_CHECK_V1 ace error=50 index=(0|[1-9][0-9]{0,2})\n$/.exec(diagnostic);
  return match !== null && match[0] === diagnostic && Number(match[1]) < pathCount;
}

// Selection is independent of host platform so the routing contract can be
// exercised without launching a Windows executable.
export async function routeWindowsStorageRead(request: WindowsRequest, helper: WindowsReadHelper | undefined,
  legacy: (request: WindowsRequest) => Promise<void>, read: WindowsRead): Promise<void> {
  const paths = request.operation === 'assert-private' ? [request.path] : request.operation === 'assert-namespace' ? request.paths : null;
  if (!helper || !Array.isArray(paths) || !paths.length || paths.length > 128 ||
      !Array.from(paths).every(canonicalLocalDrivePath)) return legacy(request);
  const argv = windowsReadArguments(request);
  // Bound the total UTF-16 length conservatively for quoting, including argv[0]
  // and the trailing NUL. Ineligible requests retain their original adapter.
  const units = (value: string) => 2 * value.length + 3;
  const argumentUnits = 1 + argv.reduce((length, value) => length + units(value), 0);
  if (argumentUnits >= 32767) return legacy(request);
  const executable = await helper();
  const unc = /^\\\\\?\\UNC\\/i.test(executable) ? '\\\\' + executable.slice(8) : executable;
  if (!/\.exe$/i.test(executable) || /[\x00-\x1f\x7f]/.test(executable))
    throw new Error('Windows storage read helper must be an absolute executable path');
  if (/^\\\\[^?.\\][^\\]*\\[^\\]+\\/.test(unc)) return legacy(request);
  if (!canonicalLocalDrivePath(executable)) throw new Error('Windows storage read helper must be an absolute executable path');
  if (argumentUnits + units(executable) > 32767) return legacy(request);
  let reply: ReadReply;
  try { reply = await read(executable, argv); }
  catch (error) {
    const diagnostic = completeReadRejection(error);
    if (unsupportedAce(diagnostic, paths.length)) return legacy(request);
    if (request.operation === 'assert-private' && diagnostic === 'GESTALT_STORAGE_CHECK_V1 ace error=5 index=0\n')
      throw new WindowsStorageAclError(request.path, error);
    if (request.operation === 'assert-namespace' && diagnostic === 'GESTALT_STORAGE_CHECK_V1 ace error=5 index=0\n')
      throw new WindowsParentAclError(windowsReadFailure(error), { cause: error });
    throw new Error(windowsReadFailure(error), { cause: error });
  }
  if (reply.stderr.length !== 0) throw new Error('Windows native storage read produced unexpected diagnostics');
  assertWindowsReadReply(reply.stdout);
}

// Original implementation, MIT licensed (see docs/native-platform-adapters.md).
// Fixed source only: request values are JSON data, never PowerShell or C# source.
const privateDirectoryFunctions = String.raw`
  function Assert-PrivateAcl($acl) {
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) { throw 'Storage owner differs from current user' }
    $full = $false
    foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
      if ($rule.AccessControlType -eq 'Allow') {
        # Existing user profiles can inherit access for the built-in Administrators group.
        if ($rule.IdentityReference.Value -notin $privatePrincipals) { throw 'ACL permits another principal' }
        if ($rule.IdentityReference.Value -eq $sid.Value -and (($rule.FileSystemRights -band 2032127) -eq 2032127)) { $full = $true }
      }
    }
    if (-not $full) { throw 'Current user lacks private full control' }
  }
  function New-PrivateDirectory($destination) {
    if ([IO.Directory]::Exists($destination) -or [IO.File]::Exists($destination)) { throw 'Destination already exists' }
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetOwner($sid)
    $acl.SetAccessRuleProtection($true, $false)
    $rule = New-Object Security.AccessControl.FileSystemAccessRule($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    $acl.AddAccessRule($rule)
    $directory = New-Object IO.DirectoryInfo($destination)
    $directory.Create($acl)
    Assert-PrivateAcl ($directory.GetAccessControl())
  }
`;

const windowsMoveApi = String.raw`
  # Define fixed P/Invoke signatures with Reflection.Emit: no runtime C#/TS
  # compiler, downloaded DLL, source interpolation or persistent build product.
  $assemblyName = New-Object Reflection.AssemblyName('GestaltNativeSystem')
  $assembly = [AppDomain]::CurrentDomain.DefineDynamicAssembly($assemblyName, [Reflection.Emit.AssemblyBuilderAccess]::Run)
  $module = $assembly.DefineDynamicModule('GestaltNativeSystem')
  $type = $module.DefineType('GestaltNativeSystem', [Reflection.TypeAttributes]::Public)
  $attributes = [Reflection.MethodAttributes]::Public -bor [Reflection.MethodAttributes]::Static -bor [Reflection.MethodAttributes]::PinvokeImpl
  $move = $type.DefinePInvokeMethod('MoveFileExW', 'kernel32.dll', $attributes, [Reflection.CallingConventions]::Standard, [bool], [Type[]]@([string], [string], [uint32]), [Runtime.InteropServices.CallingConvention]::Winapi, [Runtime.InteropServices.CharSet]::Unicode)
  $move.SetImplementationFlags([Reflection.MethodImplAttributes]::PreserveSig)
`;

const windowsProfileScript = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  $request = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:GESTALT_NATIVE_REQUEST)) | ConvertFrom-Json
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $privatePrincipals = @($sid.Value, 'S-1-5-18', 'S-1-5-32-544')
${privateDirectoryFunctions}
${windowsMoveApi}
  $open = $type.DefinePInvokeMethod('CreateFileW', 'kernel32.dll', $attributes, [Reflection.CallingConventions]::Standard, [Microsoft.Win32.SafeHandles.SafeFileHandle], [Type[]]@([string],[uint32],[uint32],[IntPtr],[uint32],[uint32],[IntPtr]), [Runtime.InteropServices.CallingConvention]::Winapi, [Runtime.InteropServices.CharSet]::Unicode)
  $open.SetImplementationFlags([Reflection.MethodImplAttributes]::PreserveSig)
  $native = $type.CreateType()
  # Open the directory itself, without following reparse points or sharing delete access.
  function Open-Directory($dir) {
    $handle = $native::CreateFileW($dir, 1, 3, [IntPtr]::Zero, 3, 0x02200000, [IntPtr]::Zero)
    if ($handle.IsInvalid) { throw "Cannot lock directory: $dir" }
    $item = Get-Item -LiteralPath $dir -Force
    if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Redirected profile directory refused' }
    if ($item.GetAccessControl().GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) { throw 'Profile directory owner differs from current user' }
    return $handle
  }
  if ($request.name -cnotmatch '\A(?:[a-z0-9][a-z0-9-]{0,62}\.yml|\.launch-[a-f0-9]{64}\.json)\z') { throw 'Invalid profile name' }
  $homeHandle = Open-Directory $request.path
  # A Codex sandbox grant can be paired with an unmapped capability SID.
  # Neither is trusted. Keep both directories pinned and require an independent private DACL.
  $homeAcl = [IO.Directory]::GetAccessControl($request.path)
  $sandbox = New-Object Security.Principal.NTAccount([Environment]::MachineName, 'CodexSandboxUsers')
  try { $sandboxSid = $sandbox.Translate([Security.Principal.SecurityIdentifier]).Value }
  catch [Security.Principal.IdentityNotMappedException] { throw 'Untrusted namespace parent' }
  $modify = [Security.AccessControl.FileSystemRights]::Modify -bor [Security.AccessControl.FileSystemRights]::Synchronize
  $found = $false
  foreach ($rule in $homeAcl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    $id = $rule.IdentityReference
    if ($rule.AccessControlType -ne 'Allow' -or $id.Value -in $privatePrincipals) { continue }
    if ($rule.IsInherited -or $rule.FileSystemRights -ne $modify -or $rule.PropagationFlags -ne 'None') { throw 'Untrusted namespace parent' }
    if ($id.Value -eq $sandboxSid) { $found = $true; continue }
    if ($id.Value -match '^S-1-5-21-') {
      try { [void]$id.Translate([Security.Principal.NTAccount]) }
      catch [Security.Principal.IdentityNotMappedException] { continue }
    }
    throw 'Untrusted namespace parent'
  }
  if (!$found) { throw 'Untrusted namespace parent' }
  $root = [IO.Path]::Combine($request.path, 'skill-profiles')
  if (![IO.Directory]::Exists($root)) { New-PrivateDirectory $root }
  $rootHandle = Open-Directory $root
  $acl = [IO.Directory]::GetAccessControl($root)
  Assert-PrivateAcl $acl
  if (!$acl.AreAccessRulesProtected) { throw 'Skill profiles require a private directory with inheritance disabled' }
  $file = [IO.Path]::Combine($root, $request.name)
  $lock = [IO.File]::Open($file + '.lock', 'CreateNew', 'Write', 'None')
  try {
    if ([IO.File]::Exists($file)) {
      $item = Get-Item -LiteralPath $file -Force
      if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked profile refused' }
      Assert-PrivateAcl ($item.GetAccessControl())
    }
    if ($request.remove) { [IO.File]::Delete($file) }
    else {
      $stage = $file + '.' + [Guid]::NewGuid() + '.tmp'
      $stream = [IO.File]::Open($stage, 'CreateNew', 'Write', 'None')
      try {
        try {
          [Console]::OpenStandardInput().CopyTo($stream)
          if ($stream.Length -ne $request.size) { throw 'Incomplete profile' }
          $stream.Flush($true)
        } finally { $stream.Dispose() }
        Assert-PrivateAcl ([IO.File]::GetAccessControl($stage))
        if (!$native::MoveFileExW($stage, $file, 9)) { throw 'Could not replace profile' }
      } finally { [IO.File]::Delete($stage) }
    }
  } finally {
    $lock.Dispose()
    [IO.File]::Delete($file + '.lock')
  }
  $rootHandle.Dispose()
  $homeHandle.Dispose()
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
`;

export const windowsSystemScript = String.raw`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try {
  $request = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:GESTALT_NATIVE_REQUEST)) | ConvertFrom-Json
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $privatePrincipals = @($sid.Value, 'S-1-5-18', 'S-1-5-32-544')
${privateDirectoryFunctions}
  if ($request.operation -eq 'assert-namespace') {
    $trusted = @($sid.Value, 'S-1-5-18', 'S-1-5-32-544', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464')
    $adminMembers = $null
    function Is-TrustedNamespacePrincipal([string]$identity) {
      if ($identity -in $trusted) { return $true }
      if ($identity -notmatch '^S-1-(5-21|12-1)-') { return $false }
      if ($null -eq $script:adminMembers) {
        $script:adminMembers = @(Get-LocalGroupMember -SID 'S-1-5-32-544' -ErrorAction Stop | Where-Object { $_.ObjectClass -eq 'User' } | ForEach-Object { $_.SID.Value })
      }
      return $identity -in $script:adminMembers
    }
    $mutating = [Security.AccessControl.FileSystemRights]::Delete -bor [Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles -bor [Security.AccessControl.FileSystemRights]::ChangePermissions -bor [Security.AccessControl.FileSystemRights]::TakeOwnership -bor [Security.AccessControl.FileSystemRights]::WriteData -bor [Security.AccessControl.FileSystemRights]::WriteAttributes -bor [Security.AccessControl.FileSystemRights]::WriteExtendedAttributes
    foreach ($ancestor in $request.paths) {
      $item = Get-Item -LiteralPath $ancestor -Force
      if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw "Redirected namespace parent: $ancestor" }
      $acl = $item.GetAccessControl()
      $raw = New-Object Security.AccessControl.RawSecurityDescriptor($acl.GetSecurityDescriptorBinaryForm(), 0)
      if ($null -eq $raw.DiscretionaryAcl) { throw "Unrestricted namespace parent ACL: $ancestor" }
      if (-not (Is-TrustedNamespacePrincipal $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value)) { throw "Untrusted namespace parent owner: $ancestor" }
      foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
        if (($rule.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -ne 0) { continue }
        if ($rule.AccessControlType -eq 'Allow' -and ($rule.FileSystemRights -band $mutating) -ne 0 -and -not (Is-TrustedNamespacePrincipal $rule.IdentityReference.Value)) { throw "Untrusted namespace parent can redirect managed storage: $ancestor" }
      }
    }
  } elseif ($request.operation -eq 'create-directory') {
    New-PrivateDirectory $request.path
  } elseif ($request.operation -eq 'repair-setup-sandbox-acl') {
    $item = Get-Item -LiteralPath $request.path -Force
    if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Expected an ordinary setup home directory' }
    $acl = $item.GetAccessControl()
    if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) { throw 'Storage owner differs from current user' }
    $otherAllows = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | Where-Object {
      $_.AccessControlType -eq 'Allow' -and $_.IdentityReference.Value -notin $privatePrincipals
    })
    if ($otherAllows.Count -gt 0) {
      $raw = New-Object Security.AccessControl.RawSecurityDescriptor($acl.GetSecurityDescriptorBinaryForm(), 0)
      if (-not $acl.AreAccessRulesCanonical -or @($raw.DiscretionaryAcl | Where-Object { $_.AceType -notin @('AccessAllowed', 'AccessDenied') }).Count -gt 0) {
        throw 'ACL permits another principal'
      }
      $account = New-Object Security.Principal.NTAccount([Environment]::MachineName, 'CodexSandboxUsers')
      try { $sandboxSid = $account.Translate([Security.Principal.SecurityIdentifier]) }
      catch [Security.Principal.IdentityNotMappedException] { throw 'ACL permits another principal' }
      $readExecute = [Security.AccessControl.FileSystemRights]::ReadAndExecute -bor [Security.AccessControl.FileSystemRights]::Synchronize
      foreach ($rule in $otherAllows) {
        # Codex grants read/execute on the directory, optionally inherited by its children.
        if ($rule.IdentityReference.Value -ne $sandboxSid.Value -or $rule.IsInherited -or
            $rule.FileSystemRights -ne $readExecute -or $rule.PropagationFlags -ne 'None') { throw 'ACL permits another principal' }
        $acl.RemoveAccessRuleSpecific($rule)
      }
      Assert-PrivateAcl $acl
      $item.SetAccessControl($acl)
    }
  } elseif ($request.operation -eq 'assert-private') {
    $item = Get-Item -LiteralPath $request.path -Force
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Reparse point refused' }
    Assert-PrivateAcl ($item.GetAccessControl())
  } elseif ($request.operation -eq 'replace' -or $request.operation -eq 'connect-pipe') {
${windowsMoveApi}
    $peer = $type.DefinePInvokeMethod('GetNamedPipeServerProcessId', 'kernel32.dll', $attributes, [Reflection.CallingConventions]::Standard, [bool], [Type[]]@([Microsoft.Win32.SafeHandles.SafePipeHandle], [uint32].MakeByRefType()), [Runtime.InteropServices.CallingConvention]::Winapi, [Runtime.InteropServices.CharSet]::Auto)
    $peer.SetImplementationFlags([Reflection.MethodImplAttributes]::PreserveSig)
    $native = $type.CreateType()
    if ($request.operation -eq 'replace') {
      if (-not $native.GetMethod('MoveFileExW').Invoke($null, [object[]]@($request.source, $request.path, [uint32]9))) { throw 'Destination-local MoveFileExW failed' }
    } else {
      $pipe = New-Object IO.Pipes.NamedPipeClientStream('.', $request.name, [IO.Pipes.PipeDirection]::InOut, [IO.Pipes.PipeOptions]::Asynchronous, [Security.Principal.TokenImpersonationLevel]::Identification)
      try {
        $pipe.Connect(5000)
        $acl = $pipe.GetAccessControl()
        if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) { throw 'Pipe owner differs from current user' }
        foreach ($rule in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
          if ($rule.AccessControlType -eq 'Allow' -and $rule.IdentityReference.Value -notin @($sid.Value, 'S-1-5-18')) { throw 'Pipe ACL permits another principal' }
        }
        $peerArguments = [object[]]@($pipe.SafePipeHandle, [uint32]0)
        if (-not $native.GetMethod('GetNamedPipeServerProcessId').Invoke($null, $peerArguments)) { throw 'GetNamedPipeServerProcessId failed' }
        [uint32]$serverPid = $peerArguments[1]
        if ($serverPid -ne $request.owner.pid) { throw 'Pipe server PID differs from expected owner' }
        $server = [Diagnostics.Process]::GetProcessById($serverPid)
        if ($server.StartTime.ToUniversalTime().Ticks.ToString() -ne $request.owner.started -or
            -not [String]::Equals($server.MainModule.FileName, $request.owner.executable, [StringComparison]::OrdinalIgnoreCase)) { throw 'Pipe server creation identity differs from expected owner' }
        [Console]::Error.WriteLine('GESTALT_NATIVE_READY')
        $inputTask = [Console]::OpenStandardInput().CopyToAsync($pipe)
        $outputTask = $pipe.CopyToAsync([Console]::OpenStandardOutput())
        # Parent stdin EOF also closes the proxy, including abrupt controller exit.
        $completed = [Threading.Tasks.Task]::WhenAny($inputTask, $outputTask).GetAwaiter().GetResult()
        [void]$completed.GetAwaiter().GetResult()
      } finally { $pipe.Dispose() }
    }
  } else { throw 'Unknown native system operation' }
} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
`;

export function startWindowsSystem(request: WindowsRequest) {
  if (process.platform !== 'win32') throw new Error('Windows OS adapter requires Windows');
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !path.isAbsolute(systemRoot)) throw new Error('Windows SystemRoot is unavailable');
  const nativeRequest = { ...request };
  for (const key of ['path', 'source']) if (typeof nativeRequest[key] === 'string') nativeRequest[key] = path.toNamespacedPath(nativeRequest[key]);
  return spawn(path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(request.operation === 'write-profile' ? windowsProfileScript : windowsSystemScript, 'utf16le').toString('base64'),
  ], {
    shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, GESTALT_NATIVE_REQUEST: Buffer.from(JSON.stringify(nativeRequest)).toString('base64') },
  });
}

/** Replace or delete a profile while both directory handles remain open. */
export function writeSandboxProfile(home: string, name: string, input?: Buffer): Promise<void> {
  return legacyWindowsSystem({ operation: 'write-profile', path: home, name, remove: !input, size: input?.length }, input);
}

async function legacyWindowsSystem(request: WindowsRequest, input?: Buffer): Promise<void> {
  const child = startWindowsSystem(request);
  child.stdin.on('error', () => { /* An ACL refusal can close stdin early. */ });
  child.stdin.end(input);
  let error = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', bytes => { error = (error + bytes).slice(-8192); });
  child.stdout.resume();
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => {
      if (code === 0) return resolve();
      const diagnostic = error.trim();
      if (request.operation === 'assert-private' && diagnostic === unexpectedPrincipal)
        return reject(new WindowsStorageAclError(request.path));
      if (request.operation === 'assert-namespace' && Array.isArray(request.paths) &&
          diagnostic === `Untrusted namespace parent can redirect managed storage: ${request.paths[0]}`)
        return reject(new WindowsParentAclError(`Windows private storage: ${diagnostic}`));
      const location = ['assert-private', 'create-directory', 'repair-setup-sandbox-acl'].includes(String(request.operation))
        ? ` (${request.path})` : '';
      reject(new Error(`Windows private storage: ${diagnostic || `exit ${code}`}${location}`));
    });
  });
}

export async function windowsSystem(request: WindowsRequest, helper?: WindowsReadHelper): Promise<void> {
  if (process.platform !== 'win32') throw new Error('Windows OS adapter requires Windows');
  return routeWindowsStorageRead(request, helper, legacyWindowsSystem, (executable, argv) =>
    execute(executable, argv, { encoding: 'buffer', timeout: 10000, maxBuffer: 16384, windowsHide: true, shell: false }));
}
