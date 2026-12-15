import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  FolderSyncOperationSchema,
  FolderSyncReceiptSchema,
} from '@inkeep/openknowledge-core/public-api';
import { expect, test } from 'vitest';
import type { FolderSyncDocumentObservation } from '../storage/folder-sync-store.ts';
import type { ExecCatalogRequest } from '../storage/providers.ts';
import { MODE_FOLDER_SYNC_EXECUTORS } from './mode-operations.ts';
import type { FolderSyncHost, FolderSyncJob, FolderSyncTerminalRecord } from './operations.ts';
import { documentVersion } from './versions.ts';

const BRAIN = 'project';
const PAGE = '0b8f6a4e-2a51-4a37-9a5e-0c9b1f1d2a01';
const REF = {
  bindingId: 'binding',
  incarnationId: 'incarnation',
  batchId: 'batch',
  operationId: 'operation',
  operationHash: `sha256:${'b'.repeat(64)}`,
};

test.each([
  ['knows the document', 'run.md'],
  ['has lost the document', undefined],
] as const)(
  'a document_mode operation reports applied only with the bit assigned to the document it guards when the replica %s',
  async (_case, replicaName) => {
    const observed: FolderSyncDocumentObservation = {
      docId: PAGE,
      epoch: 'epoch',
      headSeq: 1,
      pathRevision: 1,
      deleted: false,
      parentFolderId: null,
      path: 'run.md',
    };
    const catalogBits = new Map([['run.md', { id: PAGE, executable: false }]]);
    let outcome: FolderSyncTerminalRecord | undefined;
    const operation = FolderSyncOperationSchema.parse({
      operationId: REF.operationId,
      kind: 'document_mode',
      dependsOn: [],
      guards: [],
      path: observed.path,
      item: {
        resource: { kind: 'document', itemId: PAGE },
        expected: { kind: 'snapshot', version: documentVersion(BRAIN, observed) },
      },
      executable: true,
    });
    const runExecCommit: FolderSyncHost['registry']['runExecCommit'] = async (
      commit,
      request: ExecCatalogRequest,
    ) => {
      const modes = request.executableDocs ?? [];
      const missing = modes.find(({ id, name }) => catalogBits.get(name)?.id !== id);
      if (missing !== undefined)
        return commit({ ok: false, reason: 'not-found', subject: missing.name });
      return commit({
        ok: true,
        docIds: new Map([[storedDocumentPath(observed.path), { id: PAGE, epoch: 'epoch' }]]),
        sql: () => {
          for (const { id, name, executable } of modes) catalogBits.set(name, { id, executable });
        },
        settle: () => ({
          removedDocs: [],
          deletedDocs: [],
          deletedAssets: [],
          discardedUploads: [],
          movedDocs: [],
        }),
        executableChanges: modes.map(({ name, executable }) => ({ name, executable })),
      });
    };
    const host = {
      projectId: BRAIN,
      store: {
        observe: async (read: (transaction: unknown) => unknown) => read(undefined),
        write: async (_authority: unknown, body: (transaction: unknown) => unknown) =>
          body(undefined),
        catalog: {
          document: () => observed,
          asset: () => undefined,
          path: () => ({
            parent: { kind: 'root' as const },
            occupant: { kind: 'document' as const, itemId: PAGE },
          }),
        },
        fence: {
          assertOperationExecutable: () => ({
            ref: REF,
            kind: operation.kind,
            descriptor: JSON.stringify(operation),
            sequence: 1,
            executionGeneration: 1,
            dependencies: [],
            produced: [],
          }),
          recordOperationReceipt: (_transaction: unknown, record: { receipt: unknown }) => {
            outcome = {
              operationId: REF.operationId,
              operationHash: REF.operationHash,
              kind: operation.kind,
              state: 'applied',
              cleanup: 'complete',
              receipt: FolderSyncReceiptSchema.parse(record.receipt),
            };
          },
          readOperationOutcome: () => outcome,
          recordOperationRefusal: () => {},
          readPredecessorPostState: () => {
            throw new Error('No predecessor is expected');
          },
        },
      },
      registry: {
        pathForId: () => replicaName,
        runExecCommit,
      },
      persistence: {
        commitStagedWrites: async (commit: {
          readonly catalog?: {
            readonly sql: (transaction: unknown) => void;
            readonly complete?: (transaction: unknown) => void;
          };
        }) => {
          commit.catalog?.sql(undefined);
          commit.catalog?.complete?.(undefined);
          return { kind: 'committed', committed: [], unsettled: [] };
        },
      },
      settle: async () => [],
    } as unknown as FolderSyncHost;
    const executor = MODE_FOLDER_SYNC_EXECUTORS.document_mode;
    if (executor === undefined) throw new Error('document_mode executor is unavailable');

    const result = await executor.run({
      host,
      ref: REF,
      executable: host.store.fence.assertOperationExecutable(undefined, REF),
      operation,
      executableBit: { executable: true },
      principalId: 'owner',
      authority: undefined,
      isAuthorityRefusal: () => false,
      attribution: { actor: 'owner', session: 'folder-sync', summary: undefined },
    } as unknown as FolderSyncJob);

    expect(result.kind).toBe('outcome');
    expect(outcome?.state).toBe('applied');
    expect(catalogBits.get('run.md')).toEqual({ id: PAGE, executable: true });
  },
);
