import { fishSingleQuote, shellCommandFamily, shellSingleQuote } from '@inkeep/openknowledge-core';

export function interactiveShellArgs(platform: NodeJS.Platform): readonly string[] {
  return platform === 'linux' ? ['-i'] : ['-l', '-i'];
}

const CSH_FAMILY_SHELL_NAMES: ReadonlySet<string> = new Set(['csh', 'tcsh']);

function isCshFamilyShell(shell: string): boolean {
  const shellName = shell.replace(/\\/g, '/').split('/').at(-1)?.toLowerCase() ?? '';
  return CSH_FAMILY_SHELL_NAMES.has(shellName);
}

export function shellSessionArgs(platform: NodeJS.Platform, shell: string): readonly string[] {
  return isCshFamilyShell(shell) && platform !== 'linux' ? ['-l'] : interactiveShellArgs(platform);
}

const CSH_LOGIN_STARTUP = [
  'if ( ! $?TERM ) setenv TERM dumb',
  'set loginsh',
  'set prompt = "%# "',
  'if ( -r /etc/csh.cshrc ) source /etc/csh.cshrc',
  'if ( -r /etc/csh.login ) source /etc/csh.login',
  'if ( -r ~/.tcshrc ) then',
  'source ~/.tcshrc',
  'else if ( -r ~/.cshrc ) then',
  'source ~/.cshrc',
  'endif',
  'if ( -r ~/.login ) source ~/.login',
].join('\n');

export function shellCommandArgs(
  platform: NodeJS.Platform,
  shell: string,
  command: string,
): string[] {
  if (!isCshFamilyShell(shell)) return [...interactiveShellArgs(platform), '-c', command];
  return platform === 'linux'
    ? ['-i', '-c', command]
    : ['-f', '-i', '-c', `${CSH_LOGIN_STARTUP}\n${command}`];
}

const LAUNCH_SCRIPT_ENV_NAME = 'OK_TERMINAL_LAUNCH_SCRIPT';
const LAUNCH_SCRIPT_READ = `\`command -p printenv ${LAUNCH_SCRIPT_ENV_NAME} 2>/dev/null || printenv ${LAUNCH_SCRIPT_ENV_NAME}\``;
const LAUNCH_SCRIPT_TRAMPOLINE = `exec /bin/sh -c 'test -n "${LAUNCH_SCRIPT_READ}" || exit 127; eval "${LAUNCH_SCRIPT_READ}"'`;

export interface PosixScriptLaunch {
  readonly args: string[];
  readonly env: Readonly<Record<string, string>>;
}

export function posixScriptLaunch(
  platform: NodeJS.Platform,
  shell: string,
  posixScript: string,
): PosixScriptLaunch {
  return {
    args: shellCommandArgs(platform, shell, LAUNCH_SCRIPT_TRAMPOLINE),
    env: { [LAUNCH_SCRIPT_ENV_NAME]: `unset ${LAUNCH_SCRIPT_ENV_NAME}; ${posixScript}` },
  };
}

export function quoteShellArg(shell: string, value: string): string {
  return shellCommandFamily(shell) === 'fish' ? fishSingleQuote(value) : shellSingleQuote(value);
}

function posixReassert(managedBinDirs: readonly string[], command: string): string {
  const guards = [...managedBinDirs]
    .reverse()
    .map((dir) => {
      const quoted = shellSingleQuote(dir);
      return `case "$PATH" in ${quoted}|${quoted}:*) ;; *) PATH=${quoted}"\${PATH:+:$PATH}" ;; esac`;
    })
    .join('; ');
  return `${guards}; export PATH; ${command}`;
}

function fishReassert(managedBinDirs: readonly string[], command: string): string {
  const dirs = managedBinDirs.map(fishSingleQuote).join(' ');
  return `begin; set -l __ok_path; for __ok_entry in $PATH; if not contains -- $__ok_entry ${dirs}; set -a __ok_path $__ok_entry; end; end; set -gx PATH ${dirs} $__ok_path; end; ${command}`;
}

export function commandWithManagedPath(
  shell: string,
  command: string,
  managedBinDirs: readonly string[],
): string {
  if (managedBinDirs.length === 0) return command;
  return shellCommandFamily(shell) === 'fish'
    ? fishReassert(managedBinDirs, command)
    : posixReassert(managedBinDirs, command);
}
