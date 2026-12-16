import { type BigIntStats, existsSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { brainLockDir, brainStateRoot } from '@inkeep/openknowledge-core/brain-discovery';
import type { LocatorVersionCeiling } from '@inkeep/openknowledge-core/server';
import type { InspectedBinding } from '@inkeep/openknowledge-sqlite-storage/local-store-inspector';
import type { BrainDirectoryComparison } from './brain-directory-identity.ts';
import { brainRootFor, canonical } from './brain-root.ts';
import {
  type BrainConversionStatus,
  conversionStatusSync,
  isConversionOf,
} from './conversion-read.ts';
import type { RootStat } from './inventory.ts';
import {
  type BrainLocator,
  brainLocatorPath,
  isMissingPathError,
  NewerBrainLocatorError,
  readBrainLocatorSync,
} from './locator-read.ts';
import { importMappingPath, readImportMappingSync } from './mapping-read.ts';

export type RecordedFolderState =
  | { readonly kind: 'present'; readonly stat: BigIntStats }
  | { readonly kind: 'missing' | 'changed' }
  | { readonly kind: 'unstatable' | 'unreadable'; readonly error: unknown };

export function hasExternalLocator(folder: string): boolean {
  return brainStateRoot(folder) !== folder && existsSync(brainLocatorPath(folder));
}

export function isExternalFolderReplacement(
  recordedInode: string,
  currentInode: string,
  comparison: BrainDirectoryComparison,
): boolean {
  return comparison === 'different' || recordedInode !== currentInode;
}

export function recordedFolderState(
  binding: InspectedBinding,
  stateRoot: string,
  ceiling: LocatorVersionCeiling,
): RecordedFolderState {
  let stat: BigIntStats;
  try {
    stat = lstatSync(binding.rootPath, { bigint: true });
  } catch (error) {
    return isMissingPathError(error) ? { kind: 'missing' } : { kind: 'unstatable', error };
  }
  if (!stat.isDirectory() || canonical(binding.rootPath) !== binding.rootPath)
    return { kind: 'changed' };
  let marker: BrainLocator | null;
  try {
    marker =
      binding.state === 'preparing'
        ? readImportMappingSync(
            importMappingPath(stateRoot, {
              path: binding.rootPath,
              device: String(stat.dev),
              inode: String(stat.ino),
            }),
            ceiling,
          )
        : readBrainLocatorSync(binding.rootPath, ceiling);
  } catch (error) {
    return { kind: 'unreadable', error };
  }
  return marker?.projectId === binding.projectId && marker.generation === binding.generation
    ? { kind: 'present', stat }
    : { kind: 'changed' };
}

export interface ImportedFolderQuestion {
  readonly projectId: string;
  readonly binding: InspectedBinding;
  readonly stateRoot: string;
  readonly ceiling: LocatorVersionCeiling;
}

export interface ImportedBrainRoot {
  readonly projectRoot: string;
  readonly lockDir: string;
}

export type ImportedFolderReading =
  | { readonly kind: 'present'; readonly stat: RootStat }
  | { readonly kind: 'missing' | 'changed' }
  | { readonly kind: 'unstatable'; readonly detail: string }
  | { readonly kind: 'unreadable'; readonly detail: string; readonly newerRelease: boolean };

export type ImportedFolderObservation =
  | { readonly kind: 'newer-release'; readonly message: string }
  | { readonly kind: 'converted'; readonly conversion: BrainConversionStatus }
  | {
      readonly kind: 'preparing';
      readonly root?: ImportedBrainRoot;
      readonly lockText: string | null;
    }
  | { readonly kind: 'inactive' }
  | {
      readonly kind: 'active';
      readonly folder: ImportedFolderReading;
      readonly root?: ImportedBrainRoot;
    };

export function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function brainRootOf(folder: string): ImportedBrainRoot | undefined {
  const brainRoot = brainRootFor(folder);
  return brainRoot === undefined
    ? undefined
    : { projectRoot: brainRoot, lockDir: brainLockDir(brainRoot, 'folder') };
}

function serverLockText(lockDir: string): string | null {
  try {
    return readFileSync(join(lockDir, 'server.lock'), 'utf8');
  } catch {
    return null;
  }
}

function folderReading(folder: RecordedFolderState): ImportedFolderReading {
  switch (folder.kind) {
    case 'present': {
      const { dev, ino, birthtimeNs, ctimeNs } = folder.stat;
      return { kind: 'present', stat: { dev, ino, birthtimeNs, ctimeNs } };
    }
    case 'missing':
    case 'changed':
      return { kind: folder.kind };
    case 'unstatable':
      return { kind: 'unstatable', detail: errorDetail(folder.error) };
    case 'unreadable':
      return {
        kind: 'unreadable',
        detail: errorDetail(folder.error),
        newerRelease: folder.error instanceof NewerBrainLocatorError,
      };
  }
}

export function observeImportedFolder({
  projectId: brainId,
  binding,
  stateRoot,
  ceiling,
}: ImportedFolderQuestion): ImportedFolderObservation {
  let conversion: BrainConversionStatus | null;
  try {
    conversion = conversionStatusSync(binding.rootPath, stateRoot, ceiling);
  } catch (error) {
    if (error instanceof NewerBrainLocatorError)
      return { kind: 'newer-release', message: error.message };
    throw error;
  }
  if (conversion && isConversionOf(conversion, brainId)) return { kind: 'converted', conversion };
  if (binding.state === 'preparing') {
    const root = brainRootOf(binding.rootPath);
    return root === undefined
      ? { kind: 'preparing', lockText: null }
      : { kind: 'preparing', root, lockText: serverLockText(root.lockDir) };
  }
  if (binding.state !== 'active') return { kind: 'inactive' };
  const folder = folderReading(recordedFolderState(binding, stateRoot, ceiling));
  if (folder.kind !== 'present') return { kind: 'active', folder };
  const root = brainRootOf(binding.rootPath);
  return root === undefined ? { kind: 'active', folder } : { kind: 'active', folder, root };
}
