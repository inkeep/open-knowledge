import { win32 } from 'node:path';
import {
  isCmdSafeBatchLaunch,
  resolveWindowsShellFamily,
  type TerminalLaunchCommand,
} from '@inkeep/openknowledge-core/handoff';

const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';

export function getWindowsEnvValue(
  env: Record<string, string | undefined>,
  wantedKey: string,
): string | undefined {
  return Object.entries(env).find(
    ([key, value]) => key.toLowerCase() === wantedKey.toLowerCase() && value !== undefined,
  )?.[1];
}

export function windowsDirectory(env: Record<string, string | undefined>): string {
  return getWindowsEnvValue(env, 'SystemRoot') ?? 'C:\\Windows';
}

export function windowsWhereExe(env: Record<string, string | undefined>): string {
  return win32.join(windowsDirectory(env), 'System32', 'where.exe');
}

export function windowsPathKey(env: Record<string, string | undefined>): string {
  return Object.keys(env).find((key) => key.toLowerCase() === 'path') ?? 'PATH';
}

function windowsList(value: string | undefined): string[] {
  return (value ?? '')
    .split(';')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function pathExtensions(env: Record<string, string | undefined>): string[] {
  const configured = windowsList(getWindowsEnvValue(env, 'PATHEXT'))
    .map((extension) => extension.toLowerCase())
    .filter((extension) => extension.startsWith('.') && extension !== '.ps1');
  return configured.length > 0 ? configured : windowsList(DEFAULT_PATHEXT.toLowerCase());
}

type FirstOnPath = (
  fileNames: readonly string[],
  env: Record<string, string | undefined>,
) => readonly (string | null)[];

function hasPathSeparator(executable: string): boolean {
  return /[\\/:]/u.test(executable);
}

function pathFolderRank(env: Record<string, string | undefined>): (path: string) => number {
  const directories = windowsList(getWindowsEnvValue(env, 'PATH')).map((directory) =>
    win32.resolve(directory).toLowerCase(),
  );
  return (path) => {
    const index = directories.indexOf(win32.dirname(path).toLowerCase());
    return index === -1 ? directories.length : index;
  };
}

function earliestOnPath(
  candidates: readonly (string | null)[],
  folderRank: (path: string) => number,
): { path: string; folder: number } | null {
  let chosen: { path: string; folder: number } | null = null;
  for (const path of candidates) {
    if (!path) continue;
    const folder = folderRank(path);
    if (chosen === null || folder < chosen.folder) chosen = { path, folder };
  }
  return chosen;
}

function programGitBashCanRun(
  executable: string,
  env: Record<string, string | undefined>,
  firstOnPath: FirstOnPath,
): string {
  if (hasPathSeparator(executable)) return executable;
  const extensions = pathExtensions(env);
  const found = firstOnPath(
    [
      executable,
      `${executable}.exe`,
      ...extensions.map((extension) => `${executable}${extension}`),
    ],
    env,
  );
  if (found[0] || found[1]) return executable;
  return earliestOnPath(found.slice(2), pathFolderRank(env))?.path ?? executable;
}

function programWindowsPowerShellCanRun(
  launch: TerminalLaunchCommand,
  env: Record<string, string | undefined>,
  firstOnPath: FirstOnPath,
): string {
  const { executable } = launch;
  if (hasPathSeparator(executable)) return executable;
  const [script, ...found] = firstOnPath(
    [`${executable}.ps1`, ...pathExtensions(env).map((extension) => `${executable}${extension}`)],
    env,
  );
  if (!script) return executable;
  const folderRank = pathFolderRank(env);
  const program = earliestOnPath(found, folderRank);
  if (program === null || program.folder < folderRank(script)) return executable;
  return isCmdSafeBatchLaunch({ ...launch, executable: program.path }) ? program.path : executable;
}

export function programWindowsShellCanRun(
  shell: string,
  launch: TerminalLaunchCommand,
  env: Record<string, string | undefined>,
  firstOnPath: FirstOnPath,
): string {
  if (resolveWindowsShellFamily(shell) === 'bash') {
    return programGitBashCanRun(launch.executable, env, firstOnPath);
  }
  if (/^powershell(?:\.exe)?$/iu.test(win32.basename(shell))) {
    return programWindowsPowerShellCanRun(launch, env, firstOnPath);
  }
  return launch.executable;
}

export function windowsWherePathArgs(bin: string): readonly string[] {
  return [`$PATH:${bin}`];
}

export function firstWhereExecutable(output: string): string | null {
  return (
    output
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find((line) => win32.isAbsolute(line) && line.toLowerCase().endsWith('.exe')) ?? null
  );
}
