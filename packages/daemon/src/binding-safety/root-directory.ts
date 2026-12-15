import { mkdir } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { isErrno, isMissingEntry } from '../errno.ts';
import { toPosix, WriteEscapeError } from '../folder-escape.ts';
import type { SafetyPermit } from './safety-model.ts';

export function assertAdmitted(permit: SafetyPermit): void {
  permit.cross(() => undefined);
}

export async function ensureDirectoryInRoot(
  permit: SafetyPermit,
  rootPath: string,
  absDir: string,
  assertPathAdmitted?: () => void,
): Promise<void> {
  const relativeDir = relative(rootPath, absDir);
  if (relativeDir === '..' || relativeDir.startsWith(`..${sep}`) || isAbsolute(relativeDir))
    throw new WriteEscapeError(toPosix(relativeDir), 'path-traversal');
  assertAdmitted(permit);
  let current = rootPath;
  for (const segment of relativeDir.split(sep)) {
    if (segment === '') continue;
    current = join(current, segment);
    try {
      await permit.cross(() => {
        assertPathAdmitted?.();
        return mkdir(current);
      });
    } catch (error) {
      if (isErrno(error, 'EEXIST')) continue;
      if (isMissingEntry(error)) assertAdmitted(permit);
      throw error;
    }
  }
}
