import { win32 } from 'node:path';
import type { WindowsTerminalShell } from '@inkeep/openknowledge-core/settings';
import { getWindowsEnvValue, windowsDirectory } from './windows-env.ts';

type WindowsEnv = Record<string, string | undefined>;

export const WINDOWS_SHELL_PATH_LOOKUPS = ['pwsh', 'git'] as const;

export type WindowsShellPathLookup = (typeof WINDOWS_SHELL_PATH_LOOKUPS)[number];

export interface DetectWindowsShellOptions {
  readonly shellExists: (path: string) => boolean;
  readonly listDirectory: (path: string) => readonly string[];
  readonly pathProbe: (command: WindowsShellPathLookup, env: WindowsEnv) => string | null;
}

const PROGRAM_FILES_KEYS = ['ProgramFiles', 'ProgramFiles(x86)'] as const;

function protectedRoots(env: WindowsEnv): readonly string[] {
  return [
    ...PROGRAM_FILES_KEYS.map((key) => getWindowsEnvValue(env, key)),
    getWindowsEnvValue(env, 'USERPROFILE'),
    windowsDirectory(env),
  ].filter((root) => root !== undefined);
}

function isUnder(roots: readonly string[], normalizedPath: string): boolean {
  const target = normalizedPath.toLowerCase();
  return roots.some((root) => target.startsWith(`${win32.normalize(root).toLowerCase()}\\`));
}

function isAbsoluteExe(path: string): boolean {
  return win32.isAbsolute(path) && win32.extname(path).toLowerCase() === '.exe';
}

function isOnLocalDrive(path: string): boolean {
  return /^[a-z]:\\/iu.test(path);
}

function* gitBashBesideGit(git: string) {
  if (!isAbsoluteExe(git)) return;
  const normalized = win32.normalize(git);
  if (!isOnLocalDrive(normalized)) return;
  const installDir = win32.dirname(win32.dirname(normalized));
  yield win32.join(installDir, 'bin', 'bash.exe');
  yield win32.join(installDir, 'usr', 'bin', 'bash.exe');
}

function* pwshCandidates(env: WindowsEnv, options: DetectWindowsShellOptions) {
  const onPath = options.pathProbe('pwsh', env);
  if (onPath !== null) yield onPath;
  const programFiles = getWindowsEnvValue(env, 'ProgramFiles');
  if (programFiles !== undefined) yield win32.join(programFiles, 'PowerShell', '7', 'pwsh.exe');
  const localAppData = getWindowsEnvValue(env, 'LOCALAPPDATA');
  if (localAppData === undefined) return;
  const windowsApps = win32.join(localAppData, 'Microsoft', 'WindowsApps');
  for (const entry of options.listDirectory(windowsApps)) {
    if (entry.toLowerCase().startsWith('microsoft.powershell_')) {
      yield win32.join(windowsApps, entry, 'pwsh.exe');
    }
  }
}

function* gitBashCandidates(env: WindowsEnv) {
  const localAppData = getWindowsEnvValue(env, 'LOCALAPPDATA');
  const installParents = [
    ...PROGRAM_FILES_KEYS.map((key) => getWindowsEnvValue(env, key)),
    localAppData === undefined ? undefined : win32.join(localAppData, 'Programs'),
  ];
  for (const parent of installParents) {
    if (parent === undefined) continue;
    yield win32.join(parent, 'Git', 'bin', 'bash.exe');
    yield win32.join(parent, 'Git', 'usr', 'bin', 'bash.exe');
  }
  const userProfile = getWindowsEnvValue(env, 'USERPROFILE');
  if (userProfile !== undefined) {
    yield win32.join(userProfile, 'scoop', 'apps', 'git', 'current', 'bin', 'bash.exe');
  }
}

function candidates(
  shell: WindowsTerminalShell,
  env: WindowsEnv,
  options: DetectWindowsShellOptions,
): Iterable<string> {
  switch (shell) {
    case 'pwsh':
      return pwshCandidates(env, options);
    case 'windows_powershell':
      return [
        win32.join(
          windowsDirectory(env),
          'System32',
          'WindowsPowerShell',
          'v1.0',
          'powershell.exe',
        ),
      ];
    case 'cmd':
      return [win32.join(windowsDirectory(env), 'System32', 'cmd.exe')];
    case 'git_bash':
      return gitBashCandidates(env);
  }
}

function firstAdmittedShell(
  candidateShells: Iterable<string>,
  admitted: (executable: string) => boolean,
  shellExists: (path: string) => boolean,
  checked: Set<string> = new Set(),
): string | null {
  for (const candidate of candidateShells) {
    if (!isAbsoluteExe(candidate)) continue;
    const executable = win32.normalize(candidate);
    const key = executable.toLowerCase();
    if (checked.has(key)) continue;
    checked.add(key);
    if (admitted(executable) && shellExists(executable)) return executable;
  }
  return null;
}

export function detectWindowsShell(
  shell: WindowsTerminalShell,
  env: WindowsEnv,
  options: DetectWindowsShellOptions,
): string | null {
  const checked = new Set<string>();
  if (shell === 'git_bash') {
    const git = options.pathProbe('git', env);
    const besideGitOnPath =
      git === null
        ? null
        : firstAdmittedShell(gitBashBesideGit(git), () => true, options.shellExists, checked);
    if (besideGitOnPath !== null) return besideGitOnPath;
  }
  const roots = protectedRoots(env);
  return firstAdmittedShell(
    candidates(shell, env, options),
    (executable) => isUnder(roots, executable),
    options.shellExists,
    checked,
  );
}

export function gitBashBesideGitOnPath(
  git: string,
  shellExists: (path: string) => boolean,
): string | null {
  return firstAdmittedShell(gitBashBesideGit(git), () => true, shellExists);
}
