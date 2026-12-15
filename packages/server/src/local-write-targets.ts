import type { ContentFilter } from './content-filter.ts';
import { isExcludedFileOnDisk } from './local-target-index.ts';
import { createFileExistsOracle } from './local-target-inventory.ts';
import type { LocalWriteTargets } from './write-advisory-links.ts';

export function createLocalWriteTargets(options: {
  readonly contentDir: string;
  readonly contentFilter: ContentFilter | undefined;
}): LocalWriteTargets {
  return {
    fileExists: createFileExistsOracle([], options.contentDir, options.contentFilter),
    fileExcluded: (path) => isExcludedFileOnDisk(options.contentDir, options.contentFilter, path),
    imagePathExcluded: (path) => options.contentFilter?.isPathIgnored(path) === true,
  };
}
