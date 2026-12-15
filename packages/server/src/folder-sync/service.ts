import {
  ASSET_CATALOG_FOLDER_SYNC_EXECUTORS,
  ASSET_PUBLICATION_FOLDER_SYNC_EXECUTORS,
} from './asset-operations.ts';
import { DOCUMENT_FOLDER_SYNC_EXECUTORS } from './document-operations.ts';
import type { FolderSyncExecution } from './execution.ts';
import { LINK_FOLDER_SYNC_EXECUTORS } from './link-operations.ts';
import { MODE_FOLDER_SYNC_EXECUTORS } from './mode-operations.ts';
import {
  createFolderSyncOperations,
  type FolderSyncExecutors,
  type FolderSyncHost,
  type FolderSyncOperations,
} from './operations.ts';
import { createFolderSyncSnapshots, type FolderSyncSnapshots } from './snapshot.ts';

export interface FolderSyncService {
  readonly operations: FolderSyncOperations;
  readonly snapshots: FolderSyncSnapshots;
}

function executorsFor(host: FolderSyncHost): FolderSyncExecutors {
  return {
    ...DOCUMENT_FOLDER_SYNC_EXECUTORS,
    ...ASSET_CATALOG_FOLDER_SYNC_EXECUTORS,
    ...LINK_FOLDER_SYNC_EXECUTORS,
    ...MODE_FOLDER_SYNC_EXECUTORS,
    ...(host.assets === undefined ? {} : ASSET_PUBLICATION_FOLDER_SYNC_EXECUTORS),
  };
}

export function createFolderSyncService(
  host: FolderSyncHost,
  execution: FolderSyncExecution,
  executors: FolderSyncExecutors = executorsFor(host),
): FolderSyncService {
  const missing = [...execution.executable].filter((kind) => executors[kind] === undefined);
  if (missing.length > 0)
    throw new Error(`This runtime cannot execute folder sync variants: ${missing.join(', ')}`);
  return {
    operations: createFolderSyncOperations(host, execution, executors),
    snapshots: createFolderSyncSnapshots(host),
  };
}
