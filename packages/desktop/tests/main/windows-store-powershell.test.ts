import { win32 } from 'node:path';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { listWindowsTerminalShellsOnThisComputer } from '../../src/main/windows-terminal-shells.ts';
import {
  resolveShellWithDetails,
  windowsShellExistsReportingOncePerCode,
} from '../../src/utility/shell-resolution.ts';

const windowsDisk = vi.hoisted(() => {
  type Entry =
    | { readonly kind: 'file' }
    | { readonly kind: 'directory'; readonly entries: readonly string[] }
    | { readonly kind: 'app-execution-alias'; readonly target: string }
    | { readonly kind: 'symbolic-link'; readonly target: string }
    | { readonly kind: 'unreachable-folder' };

  const roots = ['c:\\users\\ok\\', 'c:\\program files\\', 'c:\\windows\\', '\\\\fileserver\\'];
  const entries = new Map<string, Entry>();
  const keyOf = (path: string) => path.replaceAll('/', '\\').toLowerCase();

  const fixture = (path: unknown): Entry | 'absent' | 'not-modelled' => {
    if (typeof path !== 'string') return 'not-modelled';
    const key = keyOf(path);
    if (!roots.some((root) => key.startsWith(root))) return 'not-modelled';
    const folder = entries.get(key.slice(0, key.lastIndexOf('\\')));
    if (folder?.kind === 'unreachable-folder') return folder;
    return entries.get(key) ?? 'absent';
  };

  const windowsError = (
    code: 'ENOENT' | 'EACCES' | 'EINVAL' | 'UNKNOWN',
    syscall: string,
    path: string,
  ) =>
    Object.assign(new Error(`${code}: ${syscall} '${path}'`), {
      code,
      errno: { ENOENT: -4058, EACCES: -4092, EINVAL: -4071, UNKNOWN: -4094 }[code],
      syscall,
      path,
    });

  const stats = (kind: 'file' | 'directory' | 'symbolic-link', size: number) => ({
    size,
    isFile: () => kind === 'file',
    isDirectory: () => kind === 'directory',
    isSymbolicLink: () => kind === 'symbolic-link',
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
    isFIFO: () => false,
    isSocket: () => false,
  });

  const throwIfNoEntry = (options: unknown) =>
    !(typeof options === 'object' && options !== null && 'throwIfNoEntry' in options) ||
    options.throwIfNoEntry !== false;

  const followed = (path: string): Entry | 'absent' | 'not-modelled' => {
    const entry = fixture(path);
    if (entry === 'absent' || entry === 'not-modelled' || entry.kind !== 'symbolic-link') {
      return entry;
    }
    return fixture(entry.target);
  };

  return {
    add(path: string, entry: Entry) {
      entries.set(keyOf(path), entry);
    },
    clear() {
      entries.clear();
    },
    fixture,
    existsSync(path: string): boolean {
      const entry = followed(path);
      if (entry === 'absent' || entry === 'not-modelled') return false;
      return entry.kind === 'file' || entry.kind === 'directory';
    },
    statSync(path: string, options?: unknown) {
      const entry = followed(path);
      if (entry === 'absent' || entry === 'not-modelled') {
        if (!throwIfNoEntry(options)) return undefined;
        throw windowsError('ENOENT', 'stat', path);
      }
      if (entry.kind === 'app-execution-alias') throw windowsError('EACCES', 'stat', path);
      if (entry.kind === 'unreachable-folder') throw windowsError('UNKNOWN', 'stat', path);
      if (entry.kind === 'symbolic-link')
        throw new Error(`a link to a link is not modelled: ${path}`);
      return stats(entry.kind, entry.kind === 'file' ? 1 : 0);
    },
    lstatSync(path: string, options?: unknown) {
      const entry = fixture(path);
      if (entry === 'absent' || entry === 'not-modelled') {
        if (!throwIfNoEntry(options)) return undefined;
        throw windowsError('ENOENT', 'lstat', path);
      }
      if (entry.kind === 'unreachable-folder') throw windowsError('UNKNOWN', 'lstat', path);
      if (entry.kind === 'app-execution-alias' || entry.kind === 'symbolic-link') {
        return stats('symbolic-link', entry.target.length);
      }
      return stats(entry.kind, entry.kind === 'file' ? 1 : 0);
    },
    readlinkSync(path: string) {
      const entry = fixture(path);
      if (entry === 'absent' || entry === 'not-modelled') {
        throw windowsError('ENOENT', 'readlink', path);
      }
      if (entry.kind !== 'app-execution-alias' && entry.kind !== 'symbolic-link') {
        throw windowsError('EINVAL', 'readlink', path);
      }
      return entry.target;
    },
    accessSync(path: string) {
      const entry = fixture(path);
      if (entry === 'absent' || entry === 'not-modelled') {
        throw windowsError('ENOENT', 'access', path);
      }
    },
    readdirSync(path: string, options?: unknown) {
      if (options !== undefined) {
        throw new Error(`readdirSync with options is not modelled for ${path}`);
      }
      const entry = fixture(path);
      if (entry === 'absent' || entry === 'not-modelled') {
        throw windowsError('ENOENT', 'scandir', path);
      }
      if (entry.kind !== 'directory') throw windowsError('EINVAL', 'scandir', path);
      return [...entry.entries];
    },
  };
});

vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const onWindowsDisk =
    <Args extends unknown[], Result>(
      modelled: (...args: Args) => Result,
      passThrough: (...args: Args) => Result,
    ) =>
    (...args: Args): Result =>
      windowsDisk.fixture(args[0]) === 'not-modelled' ? passThrough(...args) : modelled(...args);
  const overrides = {
    existsSync: onWindowsDisk(windowsDisk.existsSync, real.existsSync as (path: string) => boolean),
    statSync: onWindowsDisk(windowsDisk.statSync, real.statSync as typeof windowsDisk.statSync),
    lstatSync: onWindowsDisk(windowsDisk.lstatSync, real.lstatSync as typeof windowsDisk.lstatSync),
    readlinkSync: onWindowsDisk(
      windowsDisk.readlinkSync,
      real.readlinkSync as typeof windowsDisk.readlinkSync,
    ),
    accessSync: onWindowsDisk(windowsDisk.accessSync, real.accessSync as (path: string) => void),
    readdirSync: onWindowsDisk(
      windowsDisk.readdirSync,
      real.readdirSync as typeof windowsDisk.readdirSync,
    ),
  };
  return { ...real, ...overrides, default: { ...real, ...overrides } };
});

const USER = 'C:\\Users\\ok';
const LOCAL_APP_DATA = win32.join(USER, 'AppData', 'Local');
const WINDOWS_APPS = win32.join(LOCAL_APP_DATA, 'Microsoft', 'WindowsApps');
const PACKAGE_FAMILY = 'Microsoft.PowerShell_8wekyb3d8bbwe';
const ALIAS_ON_PATH = win32.join(WINDOWS_APPS, 'pwsh.exe');
const PACKAGE_ALIAS = win32.join(WINDOWS_APPS, PACKAGE_FAMILY, 'pwsh.exe');
const PACKAGE_EXECUTABLE =
  'C:\\Program Files\\WindowsApps\\Microsoft.PowerShell_7.7.0.0_arm64__8wekyb3d8bbwe\\pwsh.exe';
const WINDOWS_POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
const CMD = 'C:\\Windows\\System32\\cmd.exe';

const STORE_ONLY_ENV = {
  SystemRoot: 'C:\\Windows',
  ComSpec: CMD,
  ProgramFiles: 'C:\\Program Files',
  'ProgramFiles(x86)': 'C:\\Program Files (x86)',
  USERPROFILE: USER,
  LOCALAPPDATA: LOCAL_APP_DATA,
  PATH: WINDOWS_APPS,
};

function storeOnlyPowerShellOnThisComputer(): void {
  windowsDisk.add(WINDOWS_POWERSHELL, { kind: 'file' });
  windowsDisk.add(CMD, { kind: 'file' });
  windowsDisk.add(PACKAGE_EXECUTABLE, { kind: 'file' });
  windowsDisk.add(WINDOWS_APPS, { kind: 'directory', entries: ['pwsh.exe', PACKAGE_FAMILY] });
  windowsDisk.add(win32.join(WINDOWS_APPS, PACKAGE_FAMILY), {
    kind: 'directory',
    entries: ['pwsh.exe'],
  });
  windowsDisk.add(ALIAS_ON_PATH, { kind: 'app-execution-alias', target: PACKAGE_EXECUTABLE });
  windowsDisk.add(PACKAGE_ALIAS, { kind: 'app-execution-alias', target: PACKAGE_EXECUTABLE });
  onTestFinished(() => windowsDisk.clear());
}

const LINK_ON_PATH = win32.join(USER, 'bin', 'pwsh.exe');
const REMOVED_INSTALL = win32.join(USER, 'tools', 'powershell', 'pwsh.exe');

function pwshLinkWhoseTargetWasRemoved(): void {
  windowsDisk.add(WINDOWS_POWERSHELL, { kind: 'file' });
  windowsDisk.add(CMD, { kind: 'file' });
  windowsDisk.add(LINK_ON_PATH, { kind: 'symbolic-link', target: REMOVED_INSTALL });
  onTestFinished(() => windowsDisk.clear());
}

function runningOnWindows(): void {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  if (platform === undefined) throw new Error('process.platform has no descriptor');
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  onTestFinished(() => {
    Object.defineProperty(process, 'platform', platform);
  });
  for (const [name, value] of Object.entries(STORE_ONLY_ENV)) vi.stubEnv(name, value);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
}

function newTabShell(windowsShell: 'pwsh' | undefined, whereAnswersPwsh: string | null) {
  return resolveShellWithDetails(STORE_ONLY_ENV, {
    platform: 'win32',
    windowsShell,
    pathProbe: (command) => (command === 'pwsh' ? whereAnswersPwsh : null),
  });
}

describe('a PowerShell 7 installed only from the Microsoft Store', () => {
  test('is listed in Settings as found on this computer', async () => {
    storeOnlyPowerShellOnThisComputer();
    runningOnWindows();

    const listed = await listWindowsTerminalShellsOnThisComputer();

    expect(listed.shells.slice(0, 3)).toEqual([
      { shell: 'pwsh', status: 'found' },
      { shell: 'windows_powershell', status: 'found' },
      { shell: 'cmd', status: 'found' },
    ]);
    expect(listed.shells[3]?.shell).toBe('git_bash');
    expect(listed.shells[3]?.status).not.toBe('found');
  });

  test('starts when chosen and where.exe answers its alias', () => {
    storeOnlyPowerShellOnThisComputer();

    expect(newTabShell('pwsh', ALIAS_ON_PATH)).toEqual({ shell: ALIAS_ON_PATH, rung: 'chosen' });
  });

  test('starts when chosen and only its package alias folder holds it', () => {
    storeOnlyPowerShellOnThisComputer();

    expect(newTabShell('pwsh', null)).toEqual({ shell: PACKAGE_ALIAS, rung: 'chosen' });
  });

  test('is the Automatic shell when where.exe answers its alias', () => {
    storeOnlyPowerShellOnThisComputer();

    expect(newTabShell(undefined, ALIAS_ON_PATH)).toEqual({
      shell: ALIAS_ON_PATH,
      rung: 'pwsh-path',
    });
  });

  test('is the Automatic shell when only its package alias folder holds it', () => {
    storeOnlyPowerShellOnThisComputer();

    expect(newTabShell(undefined, null)).toEqual({
      shell: PACKAGE_ALIAS,
      rung: 'pwsh-known-install',
    });
  });
});

describe('a pwsh link on PATH whose target was removed', () => {
  test('is not started when chosen', () => {
    pwshLinkWhoseTargetWasRemoved();

    expect(newTabShell('pwsh', LINK_ON_PATH)).toEqual({
      shell: WINDOWS_POWERSHELL,
      rung: 'windows-powershell',
      unavailableChoice: 'pwsh',
      rejected: ['pwsh-path'],
    });
  });

  test('is passed over by Automatic, which says it found PowerShell 7 on PATH and rejected it', () => {
    pwshLinkWhoseTargetWasRemoved();

    expect(newTabShell(undefined, LINK_ON_PATH)).toEqual({
      shell: WINDOWS_POWERSHELL,
      rung: 'windows-powershell',
      rejected: ['pwsh-path'],
    });
  });

  test('leaves Automatic with nothing rejected when where.exe finds no PowerShell 7', () => {
    pwshLinkWhoseTargetWasRemoved();

    expect(newTabShell(undefined, null)).toEqual({
      shell: WINDOWS_POWERSHELL,
      rung: 'windows-powershell',
    });
  });
});

const OFFLINE_SHARE = '\\\\fileserver\\tools';

function offlineShareOnPath(): void {
  windowsDisk.add(OFFLINE_SHARE, { kind: 'unreachable-folder' });
  onTestFinished(() => windowsDisk.clear());
}

describe('a folder on PATH that cannot be reached', () => {
  test('a shell check there answers not installed, and its repeated failure is reported once', () => {
    offlineShareOnPath();
    const warn = vi.fn();
    const shellExists = windowsShellExistsReportingOncePerCode({ warn });

    expect([
      shellExists(win32.join(OFFLINE_SHARE, 'bash.exe')),
      shellExists(win32.join(OFFLINE_SHARE, 'pwsh.exe')),
    ]).toEqual([false, false]);
    expect(warn.mock.calls).toEqual([
      [{ event: 'windows-shell-exists-check-failed', file: 'bash.exe', code: 'UNKNOWN' }],
    ]);
  });
});
