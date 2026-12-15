import {
  accessSync,
  chmodSync,
  constants,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, win32 } from 'node:path';

type ExecutableFacts = {
  platform: NodeJS.Platform;
  pathExt?: string;
  isExecutableFile: (path: string) => boolean;
};

export function probeRunningAsRoot(uid: number | undefined): boolean {
  return uid === 0;
}

export function findExecutable(
  command: string,
  path: string | undefined,
  { platform, pathExt, isExecutableFile }: ExecutableFacts,
): boolean {
  if (platform === 'win32') {
    const extensions = (pathExt ?? '.COM;.EXE;.BAT;.CMD')
      .split(';')
      .map((extension) => extension.trim())
      .filter((extension) => extension !== '');
    return (path ?? '')
      .split(';')
      .some(
        (directory) =>
          directory !== '' &&
          extensions.some((extension) =>
            isExecutableFile(win32.join(directory, command + extension)),
          ),
      );
  }
  return (path ?? '/usr/bin:/bin')
    .split(':')
    .some((directory) => isExecutableFile(posix.join(directory, command)));
}

export function probePid1Reaps(comm: string | undefined): boolean {
  return comm?.trim() !== 'sleep';
}

export function probeLinkCreation(makeLink: () => void): boolean {
  try {
    makeLink();
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'EPERM') return false;
    throw error;
  }
}

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function makeLinkInFreshFolder(): void {
  const probe = mkdtempSync(join(tmpdir(), 'ok-link-probe-'));
  try {
    writeFileSync(join(probe, 'target.md'), '');
    symlinkSync(join(probe, 'target.md'), join(probe, 'link.md'));
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

export function keepsBothSpellings(first: string, second: string): boolean {
  const probe = mkdtempSync(join(tmpdir(), 'ok-spelling-probe-'));
  try {
    writeFileSync(join(probe, first), '');
    writeFileSync(join(probe, second), '');
    return readdirSync(probe).length === 2;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

export function folderModeDeniesWrites(): boolean {
  const probe = mkdtempSync(join(tmpdir(), 'ok-folder-mode-probe-'));
  chmodSync(probe, 0o500);
  try {
    writeFileSync(join(probe, 'probe'), '');
    return false;
  } catch {
    return true;
  } finally {
    chmodSync(probe, 0o700);
    rmSync(probe, { recursive: true, force: true });
  }
}

function pid1Comm(): string | undefined {
  try {
    return readFileSync('/proc/1/comm', 'utf8');
  } catch {
    return undefined;
  }
}

export const executableFacts: ExecutableFacts = {
  platform: process.platform,
  pathExt: process.env.PATHEXT,
  isExecutableFile,
};

export const runningAsRoot = probeRunningAsRoot(process.getuid?.());
export const hasLsof = findExecutable('lsof', process.env.PATH, executableFacts);
export const hasUvx = findExecutable('uvx', process.env.PATH, executableFacts);
export const pid1Reaps = probePid1Reaps(pid1Comm());

let linksCanBeMade: boolean | undefined;

export function canMakeLinks(): boolean {
  linksCanBeMade ??= probeLinkCreation(makeLinkInFreshFolder);
  return linksCanBeMade;
}
