import { basename, dirname } from 'node:path';
import { isReservedConfigSegment, LOCAL_DIR } from '@inkeep/openknowledge-core';
import {
  brainLockDir,
  folderOfBrainState,
  isFolderStateRoot,
} from '@inkeep/openknowledge-core/brain-discovery';
import { readServerLock } from '../server-lock.ts';

export function getLocalDir(brainDir: string): string {
  return brainLockDir(brainDir, 'folder');
}

export function brainDirOfLockDir(lockDir: string): string {
  const root =
    basename(lockDir) === LOCAL_DIR && isReservedConfigSegment(basename(dirname(lockDir)))
      ? dirname(dirname(lockDir))
      : lockDir;
  const folder = folderOfBrainState(root);
  if (folder !== root || !isFolderStateRoot(root)) return folder;
  const server = readServerLock(lockDir);
  return server &&
    typeof server.worktreeRoot === 'string' &&
    getLocalDir(server.worktreeRoot) === lockDir
    ? server.worktreeRoot
    : root;
}

export function resolveLockDir(brainDir: string): string {
  return getLocalDir(brainDir);
}
