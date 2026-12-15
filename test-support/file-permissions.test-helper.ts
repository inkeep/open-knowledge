import { execFileSync } from 'node:child_process';
import { chmodSync, statSync } from 'node:fs';
import { win32 } from 'node:path';
import {
  encodePowerShellCommand,
  psQuoteArg,
} from '../packages/core/src/handoff/terminal-launch.ts';

type DeniedRight =
  | 'AppendData'
  | 'Delete'
  | 'DeleteSubdirectoriesAndFiles'
  | 'ReadData'
  | 'ReadAttributes'
  | 'Traverse'
  | 'WriteData';

function powershell(script: string): string {
  return execFileSync(
    win32.join(
      process.env.SystemRoot ?? 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    ),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodePowerShellCommand(script)],
    { encoding: 'utf8', windowsHide: true, timeout: 10_000 },
  ).trim();
}

export function restrictFilePermissions(
  path: string,
  mode: number,
  denied: readonly DeniedRight[],
): () => void {
  if (process.platform !== 'win32') {
    const previous = statSync(path).mode & 0o777;
    chmodSync(path, mode);
    return () => chmodSync(path, previous);
  }
  const target = psQuoteArg(path);
  const previous = powershell(`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$acl = Get-Acl -LiteralPath ${target}
$previous = $acl.Sddl
$sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$rule = New-Object System.Security.AccessControl.FileSystemAccessRule($sid, [System.Security.AccessControl.FileSystemRights]${psQuoteArg(denied.join(', '))}, [System.Security.AccessControl.AccessControlType]::Deny)
$acl.AddAccessRule($rule)
Set-Acl -LiteralPath ${target} -AclObject $acl
[Console]::Write($previous)
`);
  return () => {
    powershell(`
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$acl = Get-Acl -LiteralPath ${target}
$acl.SetSecurityDescriptorSddlForm(${psQuoteArg(previous)}, [System.Security.AccessControl.AccessControlSections]::Access)
Set-Acl -LiteralPath ${target} -AclObject $acl
`);
  };
}
