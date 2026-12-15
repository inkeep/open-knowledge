import { execFile } from 'node:child_process';
import { access, constants as fsConstants, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { posix as pathPosix, win32 as pathWin32 } from 'node:path';
import { windowsCmdWrap, windowsCommandCandidates } from './acp/launch.ts';
import { withHiddenWindowsConsole } from './child-process-windows-hide.ts';
import { getLogger } from './logger.ts';
import { createSingleFlight, type SingleFlight } from './single-flight.ts';

export const CURSOR_BUNDLE_PATHS_BY_PLATFORM: Partial<
  Record<NodeJS.Platform, ReadonlyArray<(home: string) => string>>
> = {
  darwin: [
    () => '/Applications/Cursor.app/Contents/Resources/app/bin/cursor',
    (home) => `${home}/Applications/Cursor.app/Contents/Resources/app/bin/cursor`,
  ],
  win32: [
    (home) => `${home}\\AppData\\Local\\Programs\\cursor\\resources\\app\\bin\\cursor.cmd`,
    () => 'C:\\Program Files\\Cursor\\resources\\app\\bin\\cursor.cmd',
  ],
};

export async function resolveCursorBinaryDefault(timeoutMs: number): Promise<string | null> {
  const candidates = CURSOR_BUNDLE_PATHS_BY_PLATFORM[process.platform];
  if (candidates && candidates.length > 0) {
    const home = homedir();
    for (const buildPath of candidates) {
      const candidate = buildPath(home);
      try {
        await access(candidate, fsConstants.X_OK);
        return candidate;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code !== 'ENOENT' && code !== 'EACCES' && code !== 'EPERM') {
          getLogger('cursor-launch').warn(
            { code, candidate },
            'unexpected fs.access error on bundle probe',
          );
        }
      }
    }
  }
  return findCursorCommand(timeoutMs);
}

type CheckFile = (candidate: string) => Promise<boolean>;

const pendingChecks = new WeakMap<CheckFile, SingleFlight<boolean>>();

function checkOnce(checkFile: CheckFile, candidate: string): Promise<boolean> {
  let flight = pendingChecks.get(checkFile);
  if (flight === undefined) {
    flight = createSingleFlight<boolean>();
    pendingChecks.set(checkFile, flight);
  }
  return flight.run(candidate, () => checkFile(candidate)).promise;
}

async function isFile(candidate: string): Promise<boolean> {
  try {
    return (await stat(candidate)).isFile();
  } catch {
    return false;
  }
}

async function firstFileWithin(
  candidates: readonly string[],
  timeoutMs: number,
  checkFile: CheckFile,
): Promise<string | null> {
  let expired = false;
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      expired = true;
      getLogger('cursor-launch').warn(
        { timeoutMs },
        'Cursor command lookup gave up at its time limit',
      );
      resolve(null);
    }, timeoutMs);
  });
  const search = (async () => {
    for (const candidate of candidates) {
      if (expired) return null;
      if (await checkOnce(checkFile, candidate)) return candidate;
    }
    return null;
  })();
  try {
    return await Promise.race([search, deadline]);
  } finally {
    clearTimeout(timer);
  }
}

export async function findCursorCommand(
  timeoutMs: number,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  checkFile: CheckFile = isFile,
): Promise<string | null> {
  if (platform === 'win32') {
    const candidates = windowsCommandCandidates('cursor', env.PATH).filter((candidate) =>
      pathWin32.isAbsolute(candidate),
    );
    return firstFileWithin(candidates, timeoutMs, checkFile);
  }
  return new Promise((resolve) => {
    execFile(
      'which',
      ['cursor'],
      withHiddenWindowsConsole({ timeout: timeoutMs, encoding: 'utf-8', env }),
      (err, stdout) => {
        if (err) {
          resolve(null);
          return;
        }
        const first = stdout.split(/\r?\n/)[0]?.trim();
        resolve(first && first.length > 0 ? first : null);
      },
    );
  });
}

export interface CursorSpawnInvocation {
  readonly exec: string;
  readonly args: ReadonlyArray<string>;
  readonly windowsVerbatimArguments: boolean;
}

export function resolveCursorSpawnInvocation(
  resolvedPath: string,
  userPath: string,
  platform: NodeJS.Platform,
): CursorSpawnInvocation {
  if (platform === 'darwin' && /\.app\/?$/.test(resolvedPath)) {
    const bundle = resolvedPath.replace(/\/$/, '');
    return {
      exec: '/usr/bin/open',
      args: ['-a', bundle, userPath],
      windowsVerbatimArguments: false,
    };
  }
  if (platform === 'win32' && /\.(cmd|bat)$/i.test(resolvedPath)) {
    const { cmd, args } = windowsCmdWrap(resolvedPath, [userPath]);
    return { exec: cmd, args, windowsVerbatimArguments: true };
  }
  return { exec: resolvedPath, args: [userPath], windowsVerbatimArguments: false };
}

export function isPathWithinDir(
  userPath: string,
  contentDir: string,
  platform: NodeJS.Platform,
): boolean {
  if (!userPath || typeof userPath !== 'string') return false;
  if (userPath.includes('\0')) return false;
  if (!contentDir || typeof contentDir !== 'string') return false;
  if (platform === 'win32') {
    if (!/^([a-zA-Z]:[\\/]|\\\\)/.test(userPath)) return false;
    if (!/^([a-zA-Z]:[\\/]|\\\\)/.test(contentDir)) return false;
  } else {
    if (!userPath.startsWith('/')) return false;
    if (!contentDir.startsWith('/')) return false;
  }
  const p = platform === 'win32' ? pathWin32 : pathPosix;
  try {
    const canonicalUser = p.resolve(userPath);
    const canonicalDir = p.resolve(contentDir);
    if (platform === 'win32') {
      const userRoot = p.parse(canonicalUser).root.toLowerCase();
      const dirRoot = p.parse(canonicalDir).root.toLowerCase();
      if (!userRoot || !dirRoot || userRoot !== dirRoot) return false;
    }
    if (canonicalUser === canonicalDir) return true;
    const rel = p.relative(canonicalDir, canonicalUser);
    if (rel === '' || rel === '.') return true;
    if (rel === '..' || rel.startsWith(`..${p.sep}`)) return false;
    if (platform === 'win32' && (/^[a-zA-Z]:[\\/]/.test(rel) || rel.startsWith('\\\\'))) {
      return false;
    }
    if (platform !== 'win32' && rel.startsWith('/')) return false;
    return true;
  } catch (err) {
    getLogger('cursor-launch').warn({ err }, 'unexpected path-resolution error');
    return false;
  }
}
