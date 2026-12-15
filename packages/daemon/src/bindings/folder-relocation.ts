import { existsSync, readdirSync, realpathSync, renameSync, rmdirSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { currentHomePath } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import { CustodyStore } from '../custody-store.ts';
import { decodeFsIdentity, encodeFsIdentity } from '../fs-identity.ts';
import type { DaemonLogger } from '../logger.ts';
import { locateFolder, type RecordedRoot, sameOriginalFolder } from './recorded-folder.ts';

export type FolderRelocation =
  | { readonly kind: 'relocated'; readonly recorded: RecordedRoot }
  | { readonly kind: 'not-original' | 'not-recorded' | 'target-occupied' };

export interface FolderRelocationTarget {
  readonly fromStateDir: string;
  readonly toStateDir: string;
  readonly workspaceId: string;
  readonly folder: string;
}

interface RelocationOptions {
  readonly logger?: DaemonLogger;
}

function bindingDirOf(stateDir: string): string {
  return join(realpathSync(dirname(stateDir)), basename(stateDir));
}

function moves(target: FolderRelocationTarget): boolean {
  return resolve(target.fromStateDir) !== resolve(target.toStateDir);
}

function openCustody(stateDir: string, options: RelocationOptions): CustodyStore {
  return CustodyStore.open(
    join(stateDir, 'custody.db'),
    options.logger === undefined ? undefined : { logger: options.logger },
  );
}

function recordRoot(
  stateDir: string,
  workspaceId: string,
  root: RecordedRoot,
  bindingDir: string,
  options: RelocationOptions,
): void {
  const custody = openCustody(stateDir, options);
  try {
    custody.relocateRoot({
      workspaceId,
      rootPath: root.path,
      rootIdentity: encodeFsIdentity(root.identity),
      bindingDir,
    });
  } finally {
    custody.close();
  }
}

function readRecordedRoot(
  stateDir: string,
  workspaceId: string,
  options: RelocationOptions,
): RecordedRoot | null {
  const custody = openCustody(stateDir, options);
  try {
    const stored = custody.safetyFor(workspaceId).read();
    const identity =
      stored?.rootIdentity === null || stored?.rootIdentity === undefined
        ? null
        : decodeFsIdentity(stored.rootIdentity);
    return stored?.rootPath === null || stored?.rootPath === undefined || identity === null
      ? null
      : { path: stored.rootPath, identity };
  } finally {
    custody.close();
  }
}

function inCurrentHome(target: FolderRelocationTarget): FolderRelocationTarget {
  return {
    ...target,
    fromStateDir: currentHomePath(target.fromStateDir),
    toStateDir: currentHomePath(target.toStateDir),
  };
}

export function relocateFolderCustody(
  requested: FolderRelocationTarget,
  options: RelocationOptions = {},
): FolderRelocation {
  const target = inCurrentHome(requested);
  if (!existsSync(join(target.fromStateDir, 'custody.db'))) return { kind: 'not-recorded' };
  const moving = moves(target);
  if (moving && existsSync(target.toStateDir) && readdirSync(target.toStateDir).length > 0)
    return { kind: 'target-occupied' };
  const found = locateFolder(target.folder);
  const recorded = readRecordedRoot(target.fromStateDir, target.workspaceId, options);
  if (found === null || recorded === null || !sameOriginalFolder(recorded, found))
    return { kind: 'not-original' };
  recordRoot(
    target.fromStateDir,
    target.workspaceId,
    found,
    bindingDirOf(target.toStateDir),
    options,
  );
  if (!moving) return { kind: 'relocated', recorded };
  try {
    if (existsSync(target.toStateDir)) rmdirSync(target.toStateDir);
    renameSync(target.fromStateDir, target.toStateDir);
  } catch (error) {
    try {
      recordRoot(
        target.fromStateDir,
        target.workspaceId,
        recorded,
        bindingDirOf(target.fromStateDir),
        options,
      );
    } catch (restoring) {
      throw new AggregateError(
        [error, restoring],
        'the folder sync state could not be moved, nor put back as it was',
      );
    }
    throw error;
  }
  return { kind: 'relocated', recorded };
}

export function returnFolderCustody(
  requested: FolderRelocationTarget,
  recorded: RecordedRoot,
  options: RelocationOptions = {},
): void {
  const target = inCurrentHome(requested);
  if (!moves(target)) return;
  renameSync(target.toStateDir, target.fromStateDir);
  recordRoot(
    target.fromStateDir,
    target.workspaceId,
    recorded,
    bindingDirOf(target.fromStateDir),
    options,
  );
}
