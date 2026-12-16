import { randomUUID } from 'node:crypto';
import type { FolderSyncOperation, FolderSyncReceipt } from '@inkeep/openknowledge-core/public-api';
import type {
  ExecCatalogRequest,
  ExecSymlinkTargetKind,
  SymlinkTargetRefusal,
} from '../storage/providers.ts';
import { runCatalogOperation } from './asset-operations.ts';
import {
  catalogPlanRefusal,
  emptyCatalog,
  type FolderSyncCommitRefusal,
  guardContext,
  pathPostState,
} from './document-operations.ts';
import { expectedOccupantId, type PathGuard } from './guards.ts';
import {
  contentlessExecutor,
  type FolderSyncExecuteResult,
  type FolderSyncExecutors,
  type FolderSyncJob,
} from './operations.ts';

type LinkOperation<Kind extends 'symlink_create' | 'symlink_delete' | 'folder_delete'> = Extract<
  FolderSyncOperation,
  { readonly kind: Kind }
>;

const SYMLINK_TARGET_REFUSALS = {
  'invalid-path': 'invalid_name',
  'parent-not-found': 'parent_changed',
  'name-taken': 'destination_conflict',
  'reserved-path': 'symlink_reserved_path',
  'absolute-target': 'symlink_outside_brain',
  'outside-project': 'symlink_outside_brain',
  loop: 'symlink_loop',
  'into-own-ancestor': 'symlink_into_own_ancestor',
  'kind-mismatch': 'symlink_kind_mismatch',
} as const satisfies Record<SymlinkTargetRefusal, FolderSyncCommitRefusal>;

const NO_TARGET = { targetKind: 'unknown', hops: 0 } as const;

function receiptOf(
  job: FolderSyncJob,
  transaction: unknown,
  item: FolderSyncReceipt['item'],
  state: 'present' | 'tombstone',
  path: string,
  folders: readonly string[] = [],
): FolderSyncReceipt {
  const after = pathPostState(job, transaction, path);
  return {
    item,
    result: { state, path, version: after.version },
    produced: [...folders.map((folder) => pathPostState(job, transaction, folder)), after],
    commitId: randomUUID(),
  };
}

function removedItemId(job: FolderSyncJob, transaction: unknown, guard: PathGuard): string {
  const itemId = expectedOccupantId(guardContext(job, new Map()), transaction, guard);
  if (itemId === undefined) throw new Error('A folder sync removal guarded no occupant');
  return itemId;
}

function createOperation(
  job: FolderSyncJob,
  operation: LinkOperation<'symlink_create'>,
): Promise<FolderSyncExecuteResult> {
  const check = job.host.registry.checkSymlinkTarget;
  if (check === undefined)
    return Promise.resolve({ kind: 'not-supported', operation: operation.kind });
  const { path, target } = operation;
  const folders = operation.effects.createsFolders;
  let planned: { readonly targetKind: ExecSymlinkTargetKind; readonly hops: number } = NO_TARGET;
  const catalog = (): ExecCatalogRequest => {
    const checked = check(path, target);
    planned = checked.ok ? checked : NO_TARGET;
    return {
      ...emptyCatalog(job),
      createdFolders: folders,
      createdSymlinks: [{ path, target, ...planned }],
    };
  };
  return runCatalogOperation(
    job,
    catalog,
    (transaction) => {
      const { occupant } = job.host.store.catalog.path(transaction, path);
      if (occupant?.kind !== 'symlink') throw new Error('A created folder sync link vanished');
      const item = { kind: 'symlink', itemId: occupant.itemId } as const;
      return receiptOf(job, transaction, item, 'present', path, folders);
    },
    { deleted: [], renamed: [], created: [], changedFolders: folders, changedSymlinks: [path] },
    {
      planRefusal: (reason) => {
        if (reason === 'not-found') return undefined;
        const checked = check(path, target);
        if (!checked.ok) return SYMLINK_TARGET_REFUSALS[checked.reason];
        return reason === 'reserved-name' ? 'symlink_reserved_path' : catalogPlanRefusal(reason);
      },
      admit: () => {
        const checked = check(path, target);
        if (!checked.ok) return SYMLINK_TARGET_REFUSALS[checked.reason];
        return checked.targetKind === planned.targetKind && checked.hops === planned.hops
          ? undefined
          : 'retry';
      },
    },
  );
}

function deleteSymlinkOperation(
  job: FolderSyncJob,
  operation: LinkOperation<'symlink_delete'>,
): Promise<FolderSyncExecuteResult> {
  const { path } = operation;
  return runCatalogOperation(
    job,
    { ...emptyCatalog(job), removedSymlinks: [path] },
    (transaction) =>
      receiptOf(
        job,
        transaction,
        { kind: 'symlink', itemId: removedItemId(job, transaction, operation.symlink) },
        'tombstone',
        path,
      ),
    { deleted: [], renamed: [], created: [], changedSymlinks: [path] },
  );
}

function deleteFolderOperation(
  job: FolderSyncJob,
  operation: LinkOperation<'folder_delete'>,
): Promise<FolderSyncExecuteResult> {
  const { path } = operation;
  return runCatalogOperation(
    job,
    { ...emptyCatalog(job), deletedFolders: [path] },
    (transaction) =>
      receiptOf(
        job,
        transaction,
        { kind: 'folder', itemId: removedItemId(job, transaction, operation.folder) },
        'tombstone',
        path,
      ),
    { deleted: [], renamed: [], created: [], changedFolders: [path] },
    { planRefusal: (reason) => (reason === 'not-found' ? undefined : 'folder_not_empty') },
  );
}

export const LINK_FOLDER_SYNC_EXECUTORS: FolderSyncExecutors = {
  symlink_create: contentlessExecutor('symlink_create', createOperation),
  symlink_delete: contentlessExecutor('symlink_delete', deleteSymlinkOperation),
  folder_delete: contentlessExecutor('folder_delete', deleteFolderOperation),
};
