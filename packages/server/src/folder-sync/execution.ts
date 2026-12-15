import {
  FOLDER_SYNC_OPERATION_KINDS,
  type FolderSyncOperationKind,
} from '@inkeep/openknowledge-core/public-api';

export interface FolderSyncExecution {
  readonly executable: ReadonlySet<FolderSyncOperationKind>;
}

export const NO_FOLDER_SYNC_EXECUTION: FolderSyncExecution = Object.freeze({
  executable: new Set<FolderSyncOperationKind>(),
});

export const DOCUMENT_FOLDER_SYNC_EXECUTION: FolderSyncExecution = Object.freeze({
  executable: new Set<FolderSyncOperationKind>([
    'document_create',
    'document_update',
    'document_mode',
    'document_rename',
    'document_delete',
  ]),
});

export const CATALOG_FOLDER_SYNC_EXECUTION: FolderSyncExecution = Object.freeze({
  executable: new Set<FolderSyncOperationKind>([
    'document_create',
    'document_update',
    'document_mode',
    'document_rename',
    'document_delete',
    'asset_rename',
    'asset_delete',
    'symlink_create',
    'symlink_delete',
    'folder_delete',
  ]),
});

export const ALL_FOLDER_SYNC_EXECUTION: FolderSyncExecution = Object.freeze({
  executable: new Set<FolderSyncOperationKind>(FOLDER_SYNC_OPERATION_KINDS),
});
