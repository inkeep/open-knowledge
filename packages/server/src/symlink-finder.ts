import { lstatSync, type Stats } from 'node:fs';
import { join } from 'node:path';
import { isClientPathErrno } from './fs-safety.ts';
import type { SymlinkFinder } from './symlinked-path-refusal.ts';

export function symlinkFinder(contentDir: string): SymlinkFinder {
  return (contentRelativePath) => {
    let probe = contentDir;
    const walked: string[] = [];
    for (const segment of contentRelativePath.split('/')) {
      if (segment === '') continue;
      probe = join(probe, segment);
      walked.push(segment);
      let stat: Stats | undefined;
      try {
        stat = lstatSync(probe, { throwIfNoEntry: false });
      } catch (error) {
        if (isClientPathErrno(error)) return undefined;
        throw error;
      }
      if (stat === undefined) return undefined;
      if (stat.isSymbolicLink()) return walked.join('/');
    }
    return undefined;
  };
}
