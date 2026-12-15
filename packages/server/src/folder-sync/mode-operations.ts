import { randomUUID } from 'node:crypto';
import type { FolderSyncOperation } from '@inkeep/openknowledge-core/public-api';
import { splitDocFilename } from '../doc-extensions.ts';
import { foldCatalogName } from '../storage/asset-naming-policy.ts';
import type { DocId } from '../storage/doc-id.ts';
import type { DocName } from '../storage/providers.ts';
import { runCatalogOperation } from './asset-operations.ts';
import { emptyCatalog, itemPostState, observedOrThrow } from './document-operations.ts';
import {
  contentlessExecutor,
  type FolderSyncExecuteResult,
  type FolderSyncExecutors,
  type FolderSyncJob,
} from './operations.ts';
import { documentVersion } from './versions.ts';

type ModeOperation = Extract<FolderSyncOperation, { readonly kind: 'document_mode' }>;

function modeOperation(
  job: FolderSyncJob,
  operation: ModeOperation,
): Promise<FolderSyncExecuteResult> {
  const bit = job.executableBit;
  if (bit === undefined) throw new Error('A document_mode operation ran without an admitted bit');
  const docId = operation.item.resource.itemId as DocId;
  return runCatalogOperation(
    job,
    () => {
      const name =
        job.host.registry.nameForId(docId) ?? (splitDocFilename(operation.path).name as DocName);
      return { ...emptyCatalog(job), executableDocs: [{ id: docId, name, ...bit }] };
    },
    (transaction) => {
      const after = observedOrThrow(job, transaction, docId);
      return {
        item: operation.item.resource,
        result: {
          state: 'present',
          path: foldCatalogName(after.path),
          version: documentVersion(job.host.projectId, after),
        },
        produced: [itemPostState(job, after)],
        commitId: randomUUID(),
      };
    },
    { deleted: [], renamed: [], created: [] },
  );
}

export const MODE_FOLDER_SYNC_EXECUTORS: FolderSyncExecutors = {
  document_mode: contentlessExecutor('document_mode', modeOperation),
};
