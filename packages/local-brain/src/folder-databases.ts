import { lstatSync, readdirSync } from 'node:fs';
import { localBrainsFolder } from '@inkeep/openknowledge-core/brain-discovery';
import {
  type InspectedBinding,
  inspectLocalStore,
  type LocalStoreInspection,
} from '@inkeep/openknowledge-sqlite-storage/local-store-inspector';
import {
  compareRecordedDirectory,
  readBrainDirectoryIdentity,
} from './brain-directory-identity.ts';
import { isExternalFolderReplacement } from './imported-folder-check.ts';
import type { RootIdentity } from './inventory.ts';
import { isBrainId, isMissingPathError } from './locator.ts';
import { brainDatabasePath, isRegularFile } from './state-root.ts';

export interface FolderDatabase {
  readonly projectId: string;
  readonly databasePath: string;
  readonly rootPath: string;
}

export type DatabaseInspectionFailure = Extract<LocalStoreInspection, { ok: false }>['reason'];

export interface UninspectableDatabase {
  readonly projectId: string;
  readonly databasePath: string;
  readonly reason: DatabaseInspectionFailure;
  readonly detail: string;
}

export interface FolderDatabases {
  readonly found: readonly FolderDatabase[];
  readonly uninspectable: readonly UninspectableDatabase[];
}

export interface FindFolderDatabasesOptions {
  readonly stateRoot: string;
  readonly boundTo: (rootPath: string) => boolean;
  readonly states?: readonly InspectedBinding['state'][];
  readonly skip?: ReadonlySet<string>;
  readonly nativeBinding?: string;
}

export type ActiveBinding =
  | { readonly state: 'absent' }
  | { readonly state: 'unbound' }
  | { readonly state: 'replaced' }
  | { readonly state: 'bound'; readonly rootPath: string }
  | {
      readonly state: 'uninspectable';
      readonly reason: DatabaseInspectionFailure;
      readonly detail: string;
    };

function inspect(databasePath: string, nativeBinding: string | undefined): LocalStoreInspection {
  return inspectLocalStore(databasePath, nativeBinding === undefined ? {} : { nativeBinding });
}

function brainIds(stateRoot: string): string[] {
  try {
    return readdirSync(localBrainsFolder(stateRoot));
  } catch (error) {
    if (isMissingPathError(error)) return [];
    throw error;
  }
}

export function findFolderDatabases(options: FindFolderDatabasesOptions): FolderDatabases {
  const found: FolderDatabase[] = [];
  const uninspectable: UninspectableDatabase[] = [];
  for (const brainId of brainIds(options.stateRoot).sort()) {
    if (!isBrainId(brainId) || options.skip?.has(brainId)) continue;
    const databasePath = brainDatabasePath(options.stateRoot, brainId);
    let regularFile: boolean;
    try {
      regularFile = isRegularFile(databasePath);
    } catch (error) {
      uninspectable.push({
        projectId: brainId,
        databasePath,
        reason: 'unreadable',
        detail: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    if (!regularFile) continue;
    const inspection = inspect(databasePath, options.nativeBinding);
    if (!inspection.ok) {
      uninspectable.push({
        projectId: brainId,
        databasePath,
        reason: inspection.reason,
        detail: inspection.detail,
      });
      continue;
    }
    const binding = inspection.bindings.find(
      (candidate) =>
        candidate.projectId === brainId &&
        options.boundTo(candidate.rootPath) &&
        (options.states === undefined || options.states.includes(candidate.state)),
    );
    if (binding) found.push({ projectId: brainId, databasePath, rootPath: binding.rootPath });
  }
  return { found, uninspectable };
}

export function activeBinding(
  databasePath: string,
  brainId: string,
  nativeBinding: string | undefined,
  root: RootIdentity,
): ActiveBinding {
  let isFile: boolean;
  try {
    const stat = lstatSync(databasePath);
    isFile = stat.isFile() && !stat.isSymbolicLink();
  } catch (error) {
    if (isMissingPathError(error)) return { state: 'absent' };
    return {
      state: 'uninspectable',
      reason: 'unreadable',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  if (!isFile)
    return {
      state: 'uninspectable',
      reason: 'unreadable',
      detail: 'The database path is not a regular file.',
    };
  const inspection = inspectLocalStore(databasePath, {
    includeRootIdentity: true,
    ...(nativeBinding === undefined ? {} : { nativeBinding }),
  });
  if (!inspection.ok)
    return { state: 'uninspectable', reason: inspection.reason, detail: inspection.detail };
  const binding = inspection.bindings.find(
    (candidate) => candidate.projectId === brainId && candidate.state === 'active',
  );
  if (!binding) return { state: 'unbound' };
  const recorded = binding.rootIdentity;
  if (
    recorded &&
    recorded.path === root.path &&
    isExternalFolderReplacement(
      recorded.inode,
      root.inode,
      compareRecordedDirectory({ recorded, current: readBrainDirectoryIdentity(root) }),
    )
  )
    return { state: 'replaced' };
  return { state: 'bound', rootPath: binding.rootPath };
}
