import { basename, dirname } from 'node:path';
import { isReservedConfigSegment, LOCAL_DIR } from '@inkeep/openknowledge-core';
import { brainLockDir, folderOfBrainState } from '@inkeep/openknowledge-core/brain-discovery';

export function getLocalDir(brainDir: string): string {
  return brainLockDir(brainDir, 'folder');
}

export function brainDirOfLockDir(lockDir: string): string {
  return folderOfBrainState(
    basename(lockDir) === LOCAL_DIR && isReservedConfigSegment(basename(dirname(lockDir)))
      ? dirname(dirname(lockDir))
      : lockDir,
  );
}

export function resolveLockDir(brainDir: string): string {
  return getLocalDir(brainDir);
}
