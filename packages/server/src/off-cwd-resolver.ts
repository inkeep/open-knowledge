import { realpath as fsRealpath } from 'node:fs/promises';
import { relative, resolve, sep } from 'node:path';
import {
  brainStateFoldersDir,
  isEphemeralBrainDir,
} from '@inkeep/openknowledge-core/brain-discovery';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { openKnowledgeUserHomeDir } from '@inkeep/openknowledge-core/server';
import { brainDirOfLockDir } from './config/paths.ts';
import { isProcessAlive } from './process-alive.ts';
import { lockBaseUrl } from './process-lock.ts';
import { discoverLockDirs } from './process-scan.ts';
import { lockAdvertisesUi, readServerLock } from './server-lock.ts';
import { singleFileSessionFolder } from './single-file-open.ts';

export interface OffCwdCandidate {
  readonly lockDir: string;
  readonly contentDir: string;
  readonly baseUrl: string;
  readonly alive: boolean;
}

export interface OffCwdResolverDeps {
  readonly discover: () => Promise<readonly string[]>;
  readonly inspect: (lockDir: string) => Promise<OffCwdCandidate | null>;
  readonly realpath: (p: string) => Promise<string>;
}

export interface OffCwdResolution {
  readonly baseUrl: string;
  readonly path: DocumentPath;
}

function isPathInside(target: string, dir: string): boolean {
  if (target === dir) return true;
  const prefix = dir.endsWith(sep) ? dir : dir + sep;
  return target.startsWith(prefix);
}

async function isManagedLockDir(lockDir: string): Promise<boolean> {
  const [dir, home, folders] = await Promise.all(
    [lockDir, openKnowledgeUserHomeDir(), brainStateFoldersDir()].map((p) =>
      fsRealpath(p).catch(() => p),
    ),
  );
  return isPathInside(dir, home) || isPathInside(dir, folders);
}

function toDocumentPath(contentDir: string, target: string): DocumentPath {
  return storedDocumentPath(relative(contentDir, target).split(sep).join('/'));
}

export async function resolveOffCwdTarget(
  absTarget: string,
  deps: OffCwdResolverDeps,
): Promise<OffCwdResolution | null> {
  const target = await deps.realpath(resolve(absTarget)).catch(() => resolve(absTarget));
  const lockDirs = await deps.discover();
  const candidates = await Promise.all(lockDirs.map((d) => deps.inspect(d).catch(() => null)));

  let best: OffCwdCandidate | null = null;
  for (const c of candidates) {
    if (c === null || !c.alive) continue;
    if (!isPathInside(target, c.contentDir)) continue;
    if (best === null || c.contentDir.length > best.contentDir.length) best = c;
  }
  if (best === null) return null;
  return { baseUrl: best.baseUrl, path: toDocumentPath(best.contentDir, target) };
}

export function createOffCwdResolverDeps(): OffCwdResolverDeps {
  return {
    discover: () => discoverLockDirs(),
    realpath: (p) => fsRealpath(p).catch(() => p),
    inspect: async (lockDir) => {
      const lock = readServerLock(lockDir);
      if (!lock || lock.draining || !lockAdvertisesUi(lock)) return null;
      const baseUrl = lockBaseUrl(lock);
      if (!baseUrl) return null;
      const brainDir = (await isManagedLockDir(lockDir))
        ? lock.worktreeRoot
        : brainDirOfLockDir(lockDir);
      const folder = isEphemeralBrainDir(brainDir)
        ? (singleFileSessionFolder(brainDir) ?? brainDir)
        : brainDir;
      const contentDir = await fsRealpath(folder).catch(() => folder);
      return { lockDir, contentDir, baseUrl, alive: isProcessAlive(lock.pid) };
    },
  };
}
