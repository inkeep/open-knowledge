import { lstatSync, realpathSync, statSync } from 'node:fs';
import { homedir as nodeHomedir } from 'node:os';
import { join, posix, resolve, win32 } from 'node:path';
import { currentSetUpCommand, OPENKNOWLEDGE_DIR } from '@inkeep/openknowledge-core';
import { brainStateRoot, isFolderStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import { knownFilesystemErrorCode } from './fs-errno.ts';

export class HomeBrainRootError extends Error {
  readonly projectRoot: string;

  constructor(brainRoot: string) {
    super(
      `Refusing to set up an OpenKnowledge brain in your home directory (${brainRoot}).\n` +
        `  A brain here would write brain config into your home directory and\n` +
        `  skills into your editors' user-global directories (~/.cursor, ~/.codex, ~/.claude).\n` +
        `  Make a folder for this brain, then run '${currentSetUpCommand()}' inside it.`,
    );
    this.name = 'HomeProjectRootError';
    this.projectRoot = brainRoot;
  }
}

export class FilesystemRootBrainError extends Error {
  readonly projectRoot: string;

  constructor(brainRoot: string) {
    super(
      `Refusing to set up an OpenKnowledge brain at the top of a drive (${brainRoot}).\n` +
        `  A brain here would scan every file on the drive.\n` +
        `  Make a folder for this brain, then run '${currentSetUpCommand()}' inside it.`,
    );
    this.name = 'FilesystemRootProjectError';
    this.projectRoot = brainRoot;
  }
}

const MACOS_DATA_VOLUME = '/System/Volumes/Data';

export function canonicalizeForCompare(p: string): string {
  try {
    return realpathSync.native(p);
  } catch {
    return p;
  }
}

export function isHomeDir(dir: string, home: string = nodeHomedir()): boolean {
  return canonicalizeForCompare(resolve(dir)) === canonicalizeForCompare(home);
}

export function isFilesystemRoot(
  dir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const path = platform === 'win32' ? win32 : posix;
  const resolved = path.resolve(dir);
  const abs = platform === process.platform ? canonicalizeForCompare(resolved) : resolved;
  return path.dirname(abs) === abs || (platform === 'darwin' && abs === MACOS_DATA_VOLUME);
}

const LINUX_REMOVABLE_MEDIA_PARENTS = ['/media/', '/run/media/', '/mnt/'] as const;

export interface VolumeRootProbe {
  readonly platform?: NodeJS.Platform;
  readonly deviceOf?: (path: string) => number | bigint;
}

export function isVolumeRoot(dir: string, probe: VolumeRootProbe = {}): boolean {
  const platform = probe.platform ?? process.platform;
  const deviceOf = probe.deviceOf ?? ((path: string) => statSync(path).dev);
  const path = platform === 'win32' ? win32 : posix;
  const resolved = path.resolve(dir);
  const parent = path.dirname(resolved);
  if (parent === resolved || deviceOf(resolved) === deviceOf(parent)) return false;
  return (
    platform !== 'linux' ||
    LINUX_REMOVABLE_MEDIA_PARENTS.some((mediaParent) => resolved.startsWith(mediaParent))
  );
}

export function assertSafeBrainRoot(dir: string, home?: string): void {
  if (isHomeDir(dir, home)) throw new HomeBrainRootError(resolve(dir));
  if (isFilesystemRoot(dir)) throw new FilesystemRootBrainError(resolve(dir));
}

export function inspectBrainForCleanup(
  dir: string,
  home: string = nodeHomedir(),
): { kind: 'eligible' | 'home' | 'invalid' } | { kind: 'unreadable'; path: string; code: string } {
  if (isHomeDir(dir, home)) return { kind: 'home' };
  if (isFilesystemRoot(dir) || isFolderStateRoot(dir, home)) return { kind: 'invalid' };
  for (const root of [brainStateRoot(dir, home), dir]) {
    const path = join(root, OPENKNOWLEDGE_DIR);
    try {
      if (lstatSync(path, { throwIfNoEntry: false })?.isDirectory()) return { kind: 'eligible' };
    } catch (error) {
      return { kind: 'unreadable', path, code: knownFilesystemErrorCode(error) };
    }
  }
  return { kind: 'invalid' };
}
