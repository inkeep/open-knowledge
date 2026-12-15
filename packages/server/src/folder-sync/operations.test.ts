import { expect, onTestFinished, test, vi } from 'vitest';
import { setRuntimeLoggerFactory } from '../runtime-logger.ts';
import { FolderSyncFenceError } from '../storage/folder-sync-store.ts';
import {
  createFolderSyncOperations,
  type FolderSyncHost,
  type FolderSyncTerminalRecord,
} from './operations.ts';

const ref = {
  bindingId: 'binding',
  incarnationId: 'incarnation',
  batchId: 'batch',
  operationId: 'operation',
  operationHash: 'hash',
};
const pendingCleanup: FolderSyncTerminalRecord = {
  operationId: ref.operationId,
  operationHash: ref.operationHash,
  kind: 'document_update',
  state: 'applied',
  cleanup: 'pending',
  receipt: {
    item: { kind: 'document', itemId: 'doc' },
    result: { state: 'present', path: 'note.md', version: 'version' },
    produced: [],
    commitId: 'commit',
  },
};

function fixture(readAfterCleanup: () => FolderSyncTerminalRecord) {
  let cleaned = false;
  const retryCleanup = vi.fn(async () => {
    cleaned = true;
  });
  const host = {
    store: {
      readBinding: async () => ({ incarnationId: ref.incarnationId }),
      observe: async (read: (transaction: unknown) => unknown) => read(undefined),
      fence: {
        assertOperationExecutable: () => {
          throw new FolderSyncFenceError('operation-terminal', 'already applied');
        },
        readOperationOutcome: () => (cleaned ? readAfterCleanup() : pendingCleanup),
      },
    },
  } as unknown as FolderSyncHost;
  const operations = createFolderSyncOperations(
    host,
    { executable: new Set(['document_update']) },
    {
      document_update: {
        accepts: () => true,
        run: async () => {
          throw new Error('terminal operation must not execute again');
        },
        retryCleanup,
      },
    },
  );
  return { execute: () => operations.execute({ principalId: 'owner', ref }), retryCleanup };
}

test.each(['Error', 'ProjectDbBusyError', 'FenceTokenChangedError'])(
  'replay logs the reference and preserves the original %s on a failed cleanup read',
  async (name) => {
    const logged: unknown[] = [];
    const previous = setRuntimeLoggerFactory(() => ({
      warn: (record) => {
        logged.push(record);
      },
      error: () => {},
      info: () => {},
      debug: () => {},
    }));
    onTestFinished(() => setRuntimeLoggerFactory(previous));
    const cause = Object.assign(new Error('outcome storage failed'), { name });
    const failed = fixture(() => {
      throw cause;
    });
    await expect(failed.execute()).rejects.toBe(cause);
    expect(logged).toEqual([{ err: cause, ...ref }]);
    expect(failed.retryCleanup).toHaveBeenCalledOnce();
  },
);

test('replay returns the refreshed cleanup outcome after successful cleanup', async () => {
  const complete: FolderSyncTerminalRecord = { ...pendingCleanup, cleanup: 'complete' };
  const recovered = fixture(() => complete);
  await expect(recovered.execute()).resolves.toEqual({ kind: 'outcome', record: complete });
  expect(recovered.retryCleanup).toHaveBeenCalledOnce();
});
