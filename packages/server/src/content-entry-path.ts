import { resolve, sep } from 'node:path';
import { isReservedBrainStatePath } from './content/managed-doc-enum.ts';
import {
  assertNoSymlinkEscape,
  canonicalRelPathForNewTarget,
  PathContainmentError,
  PrivateStateSymlinkError,
} from './fs-safety.ts';
import type { PinoLogger } from './logger.ts';
import { isValidRelativeContentPath } from './relative-content-path.ts';

export function resolveLexicalContentEntryPath(contentDir: string, path: string): string {
  if (!isValidRelativeContentPath(path)) {
    throw new PathContainmentError('path must be a relative content path');
  }
  const resolvedContentDir = resolve(contentDir);
  const fullPath = resolve(resolvedContentDir, path);

  if (fullPath !== resolvedContentDir && !fullPath.startsWith(`${resolvedContentDir}${sep}`)) {
    throw new PathContainmentError('path must not escape content directory');
  }
  return fullPath;
}

export function resolveUncheckedFolderEntryPath(contentDir: string, path: string): string {
  const fullPath = resolveLexicalContentEntryPath(contentDir, path);
  assertNoSymlinkEscape(fullPath, resolve(contentDir));
  return fullPath;
}

export function createCanonicalTargetReservation(options: {
  readonly contentDir: string;
  readonly resolveContentEntryPath: (dir: string, kind: 'folder', path: string) => string;
  readonly log: PinoLogger;
}): (lexicalRelPath: string) => boolean {
  const { contentDir, resolveContentEntryPath, log } = options;
  return (lexicalRelPath) => {
    let fullPath: string;
    try {
      fullPath = resolveContentEntryPath(contentDir, 'folder', lexicalRelPath);
    } catch (err) {
      return err instanceof PrivateStateSymlinkError;
    }
    return isReservedBrainStatePath(
      canonicalRelPathForNewTarget(fullPath, resolve(contentDir), log),
    );
  };
}
