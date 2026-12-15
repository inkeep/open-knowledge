import { join } from 'node:path';
import type { BrainOpenRefusalCode } from '@inkeep/openknowledge-core';
import { brainStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import { brainLocatorFileNames } from '@inkeep/openknowledge-core/constants/product';
import type { LocatorVersionCeiling } from '@inkeep/openknowledge-core/server';
import type { RootIdentity } from './inventory.ts';
import {
  checkedLocatorDirectory,
  earlierLocatorDirectory,
  isMissingPathError,
  readLocatorFileSync,
  refuseUnreadable,
  UnreadableBrainMetadataError,
  UnrecognisedBrainIdError,
} from './locator-read.ts';
import { importMappingPath, readImportMappingSync } from './mapping-read.ts';

function listed(paths: readonly string[]): string {
  if (paths.length <= 1) return paths.join('');
  return `${paths.slice(0, -1).join(', ')} and ${paths.at(-1)}`;
}

export class EarlierBrainError extends Error {
  readonly code = 'brain-from-earlier-version' satisfies BrainOpenRefusalCode;
  readonly folder: string;
  readonly records: readonly string[];

  constructor(folder: string, records: readonly string[]) {
    super(
      `The brain for ${folder} was made by an earlier version of OpenKnowledge and can no longer be opened. ` +
        'The files in the folder are unchanged. ' +
        `To add the folder again as a new brain, delete ${listed(records)}, then open the folder again. ` +
        'Its pages come back from the files; comments and page history from the earlier brain do not.',
    );
    this.name = 'EarlierBrainError';
    this.folder = folder;
    this.records = records;
  }
}

function isFileSystemError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'syscall' in error;
}

function namesUnrecognisedBrain(path: string, read: (path: string) => unknown): boolean {
  try {
    read(path);
    return false;
  } catch (error) {
    if (error instanceof UnrecognisedBrainIdError) return true;
    if (error instanceof UnreadableBrainMetadataError) throw error;
    if (!isFileSystemError(error) || isMissingPathError(error)) return false;
    refuseUnreadable(path, error);
    throw error;
  }
}

export function earlierBrainRefusal(
  root: RootIdentity,
  stateRoot: string,
  ceiling: LocatorVersionCeiling,
): EarlierBrainError | undefined {
  const base = root.metadataRoot ?? root.path;
  const directories = [
    checkedLocatorDirectory(brainStateRoot(base)),
    earlierLocatorDirectory(base),
  ].filter((directory) => directory !== null);
  const locators = directories.flatMap((directory) =>
    brainLocatorFileNames().map((name) => join(directory, name)),
  );
  const mapping = importMappingPath(stateRoot, root);
  const records = [
    ...locators.filter((path) =>
      namesUnrecognisedBrain(path, (locator) => readLocatorFileSync(locator, ceiling)),
    ),
    ...(namesUnrecognisedBrain(mapping, (record) => readImportMappingSync(record, ceiling))
      ? [mapping]
      : []),
  ];
  return records.length === 0 ? undefined : new EarlierBrainError(root.path, records);
}
