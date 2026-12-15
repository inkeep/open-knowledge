import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readlinkSync, statSync } from 'node:fs';
import { userInfo } from 'node:os';
import { basename, win32 } from 'node:path';
import type { WindowsTerminalShell } from '@inkeep/openknowledge-core';
import {
  firstWhereExecutable,
  getWindowsEnvValue,
  windowsDirectory,
  windowsWhereExe,
  windowsWherePathArgs,
} from '../shared/windows-env.ts';
import { detectWindowsShell } from '../shared/windows-shells.ts';

const DARWIN_FALLBACK_SHELL = '/bin/zsh';

export interface ResolveShellOptions {
  platform: NodeJS.Platform;
  windowsShell?: WindowsTerminalShell;
  userInfoShell?: () => string | null;
  shellExists?: (path: string) => boolean;
  pathProbe?: (command: string, env: Record<string, string | undefined>) => string | null;
  listDirectory?: (path: string) => readonly string[];
  logger?: {
    warn: (o: Record<string, unknown>) => void;
    info?: (o: Record<string, unknown>) => void;
  };
}

export type ShellResolutionRung =
  | 'chosen'
  | 'pwsh-path'
  | 'pwsh-known-install'
  | 'windows-powershell'
  | 'comspec'
  | 'cmd'
  | 'env-shell'
  | 'platform-fallback'
  | 'passwd-shell'
  | 'bash'
  | 'sh';

export interface ShellResolution {
  shell: string;
  rung: ShellResolutionRung;
  unavailableChoice?: WindowsTerminalShell;
  rejected?: readonly ShellResolutionRung[];
}

const PATH_PROBE_TIMEOUT_MS = 5000;

function reportPathProbeFailure(
  command: string,
  error: unknown,
  logger?: ResolveShellOptions['logger'],
): void {
  const code = (error as { code?: string } | null)?.code ?? 'unknown';
  if (code === 'ETIMEDOUT') {
    logger?.warn({
      event: 'pty-host-shell-path-probe-timed-out',
      command,
      timeoutMs: PATH_PROBE_TIMEOUT_MS,
    });
  } else {
    logger?.warn({ event: 'pty-host-shell-path-probe-failed', command, code });
  }
}

export function defaultWindowsPathProbe(
  command: string,
  env: Record<string, string | undefined>,
  logger?: ResolveShellOptions['logger'],
): string | null {
  try {
    return firstWhereExecutable(
      execFileSync(windowsWhereExe(env), windowsWherePathArgs(command), {
        encoding: 'utf8',
        env: { ...process.env, ...env },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: PATH_PROBE_TIMEOUT_MS,
      }),
    );
  } catch (error) {
    reportPathProbeFailure(command, error, logger);
    return null;
  }
}

const CMD_FOR_SET_SAFE_FILE_NAME = /^[\p{L}\p{N}._+-]+$/u;

export function defaultWindowsFirstOnPath(
  fileNames: readonly string[],
  env: Record<string, string | undefined>,
  logger?: ResolveShellOptions['logger'],
): readonly (string | null)[] {
  if (!fileNames.every((fileName) => CMD_FOR_SET_SAFE_FILE_NAME.test(fileName))) {
    return fileNames.map(() => null);
  }
  try {
    const lines = execFileSync(
      win32.join(windowsDirectory(env), 'System32', 'cmd.exe'),
      ['/d', '/u', '/c', `for %f in (${fileNames.join(' ')}) do @echo(%~$PATH:f`],
      {
        env: { ...process.env, ...env },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: PATH_PROBE_TIMEOUT_MS,
      },
    )
      .toString('utf16le')
      .split('\r\n');
    return fileNames.map((_, index) => {
      const line = lines[index]?.trim() ?? '';
      return win32.isAbsolute(line) ? line : null;
    });
  } catch (error) {
    reportPathProbeFailure(fileNames[0] ?? '', error, logger);
    return fileNames.map(() => null);
  }
}

export function defaultListDirectory(path: string): readonly string[] {
  try {
    return readdirSync(path);
  } catch {
    return [];
  }
}

type WindowsShellExistsFailure = {
  readonly event: 'windows-shell-exists-check-failed';
  readonly file: string;
  readonly code: string;
};

function defaultWindowsShellExists(
  path: string,
  report: (failure: WindowsShellExistsFailure) => void,
): boolean {
  if (existsSync(path)) return true;
  try {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() !== true) return false;
    const target = win32.resolve(win32.dirname(path), readlinkSync(path));
    return statSync(target, { throwIfNoEntry: false })?.isFile() === true;
  } catch (error) {
    const code = (error as { code?: string } | null)?.code ?? 'unknown';
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      report({
        event: 'windows-shell-exists-check-failed',
        file: win32.basename(path),
        code,
      });
    }
    return false;
  }
}

export function windowsShellExistsReportingOncePerCode(
  logger: ResolveShellOptions['logger'],
): (path: string) => boolean {
  const reportedCodes = new Set<string>();
  return (path) =>
    defaultWindowsShellExists(path, (failure) => {
      if (reportedCodes.has(failure.code)) return;
      reportedCodes.add(failure.code);
      logger?.warn(failure);
    });
}

function isFalseStyleShell(shell: string): boolean {
  const command = basename(shell);
  return command === 'false' || command === 'nologin';
}

function isUsableShell(
  shell: string | null | undefined,
  shellExists: (path: string) => boolean,
): shell is string {
  return (
    typeof shell === 'string' && shell.length > 0 && !isFalseStyleShell(shell) && shellExists(shell)
  );
}

type WindowsPathProbe = (command: string, env: Record<string, string | undefined>) => string | null;

interface WindowsShellProbes {
  readonly shellExists: (path: string) => boolean;
  readonly pathProbe: WindowsPathProbe;
  readonly listDirectory: (path: string) => readonly string[];
}

function answeredOncePerCommand(probe: WindowsPathProbe): WindowsPathProbe {
  const answers = new Map<string, string | null>();
  return (command, probeEnv) => {
    const answered = answers.get(command);
    if (answered !== undefined) return answered;
    const answer = probe(command, probeEnv);
    answers.set(command, answer);
    return answer;
  };
}

function resolveWindowsShell(
  env: Record<string, string | undefined>,
  options: ResolveShellOptions,
): ShellResolution {
  const probes: WindowsShellProbes = {
    shellExists: options.shellExists ?? windowsShellExistsReportingOncePerCode(options.logger),
    pathProbe: answeredOncePerCommand(
      options.pathProbe ??
        ((command, probeEnv) => defaultWindowsPathProbe(command, probeEnv, options.logger)),
    ),
    listDirectory: options.listDirectory ?? defaultListDirectory,
  };
  const choice = options.windowsShell;
  if (choice === undefined) return automaticWindowsShell(env, probes);
  const chosen = detectWindowsShell(choice, env, probes);
  if (chosen !== null) return { shell: chosen, rung: 'chosen' };
  const automatic = automaticWindowsShell(env, probes);
  if (choice === 'pwsh' && isPowerShell7Rung(automatic.rung)) return automatic;
  return { ...automatic, unavailableChoice: choice };
}

function isPowerShell7Rung(rung: ShellResolutionRung): boolean {
  return rung === 'pwsh-path' || rung === 'pwsh-known-install';
}

function automaticWindowsShell(
  env: Record<string, string | undefined>,
  { shellExists, pathProbe, listDirectory }: WindowsShellProbes,
): ShellResolution {
  const rejected = new Set<ShellResolutionRung>();
  const found = (shell: string, rung: ShellResolutionRung): ShellResolution =>
    rejected.size > 0 ? { shell, rung, rejected: [...rejected] } : { shell, rung };

  const pathShell = pathProbe('pwsh', env);
  if (pathShell && win32.isAbsolute(pathShell)) {
    if (shellExists(pathShell)) return found(pathShell, 'pwsh-path');
    rejected.add('pwsh-path');
  }

  const programFiles = getWindowsEnvValue(env, 'ProgramFiles');
  if (programFiles) {
    const knownPwsh = win32.join(programFiles, 'PowerShell', '7', 'pwsh.exe');
    if (shellExists(knownPwsh)) return found(knownPwsh, 'pwsh-known-install');
  }

  const localAppData = getWindowsEnvValue(env, 'LOCALAPPDATA');
  if (localAppData) {
    const windowsApps = win32.join(localAppData, 'Microsoft', 'WindowsApps');
    const entries = listDirectory(windowsApps);
    for (const entry of entries) {
      if (!entry.toLowerCase().startsWith('microsoft.powershell_')) continue;
      const alias = win32.join(windowsApps, entry, 'pwsh.exe');
      if (shellExists(alias)) return found(alias, 'pwsh-known-install');
      rejected.add('pwsh-known-install');
    }
  }

  const systemRoot = windowsDirectory(env);
  const windowsPowerShell = win32.join(
    systemRoot,
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  if (shellExists(windowsPowerShell)) return found(windowsPowerShell, 'windows-powershell');

  const comspec = getWindowsEnvValue(env, 'ComSpec');
  if (comspec && win32.isAbsolute(comspec) && shellExists(comspec)) {
    return found(comspec, 'comspec');
  }

  return found(win32.join(systemRoot, 'System32', 'cmd.exe'), 'cmd');
}

export function resolveShellWithDetails(
  env: Record<string, string | undefined>,
  options: ResolveShellOptions,
): ShellResolution {
  if (options.platform === 'win32') return resolveWindowsShell(env, options);

  const configuredShell = env.SHELL;
  if (options.platform === 'darwin') {
    return typeof configuredShell === 'string' && configuredShell.length > 0
      ? { shell: configuredShell, rung: 'env-shell' }
      : { shell: DARWIN_FALLBACK_SHELL, rung: 'platform-fallback' };
  }
  if (options.platform !== 'linux') {
    return typeof configuredShell === 'string' && configuredShell.length > 0
      ? { shell: configuredShell, rung: 'env-shell' }
      : { shell: '/bin/sh', rung: 'platform-fallback' };
  }

  const shellExists = options.shellExists ?? existsSync;
  if (isUsableShell(configuredShell, shellExists)) {
    return { shell: configuredShell, rung: 'env-shell' };
  }

  let passwdShell: string | null = null;
  try {
    passwdShell = (options.userInfoShell ?? (() => userInfo().shell))();
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    options.logger?.warn({
      event: 'pty-host-user-info-shell-failed',
      code: typeof code === 'string' ? code : 'unknown',
    });
    passwdShell = null;
  }
  if (isUsableShell(passwdShell, shellExists)) {
    return { shell: passwdShell, rung: 'passwd-shell' };
  }
  return shellExists('/bin/bash')
    ? { shell: '/bin/bash', rung: 'bash' }
    : { shell: '/bin/sh', rung: 'sh' };
}

export function resolveShell(
  env: Record<string, string | undefined>,
  options: ResolveShellOptions,
): string {
  return resolveShellWithDetails(env, options).shell;
}
