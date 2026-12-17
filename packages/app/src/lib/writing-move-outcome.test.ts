import {
  createPublicApiClient,
  PUBLIC_API_ERROR_STATUS_MAP,
} from '@inkeep/openknowledge-core/public-api';
import { describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { writeAccountBoundCopy } from '@/editor/account-bound-copy-io';
import * as actualRecovery from '@/editor/recovered-edits-preservation';
import {
  cloudBrainScope,
  installWebStorageInNode,
  TEST_CLOUD_BRAIN_ID,
  TEST_CLOUD_SERVER,
} from '@/editor/stored-names.test-helper';
import {
  markPendingBrainFailed,
  noteCopyDelivered,
  notePendingWriting,
  noteWritingCarryFailed,
  readPendingBrains,
  recordAcceptedBrain,
} from './pending-brain-record';
import { pendingWritingCopyKey } from './pending-brain-record-state';
import {
  moveFailedWritingInto,
  PendingWritingPartlyMovedError,
  PendingWritingSourceNotClearedError,
  PendingWritingTargetOccupiedError,
  PendingWritingUnreadableError,
  pendingWritingFiles,
} from './pending-brain-recovery';
import { runWritingMove, writingMoveFailureOf } from './writing-move-outcome';

const CODE_BY_STATUS = new Map(
  Object.entries(PUBLIC_API_ERROR_STATUS_MAP).map(([code, status]) => [status as number, code]),
);

async function importAnswered(status: number): Promise<unknown> {
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'except-outputs',
    origin: 'https://project.example',
    fetch: async () =>
      Response.json({ code: CODE_BY_STATUS.get(status), message: 'Refused.' }, { status }),
  });
  return client.brains.files.import({ brainId: 'b1', path: 'untitled.md', base64: 'YQ==' }).then(
    () => expect.unreachable('the import resolved'),
    (error: unknown) => error,
  );
}

async function importRefused(
  status: number,
  code: string,
  data?: Record<string, unknown>,
): Promise<unknown> {
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'except-outputs',
    origin: 'https://project.example',
    fetch: async () => Response.json({ code, message: 'Refused.', data }, { status }),
  });
  return client.brains.files.import({ brainId: 'b1', path: 'untitled.md', base64: 'YQ==' }).then(
    () => expect.unreachable('the import resolved'),
    (error: unknown) => error,
  );
}

describe('why the brain refused an import of setup writing', () => {
  test.each([
    ['every free name is taken', 'name-taken', 409, 'DOCUMENT_ALREADY_EXISTS', undefined],
    [
      'a name differing only in letter case',
      'name-taken',
      409,
      'NAME_COLLISION',
      { clashesWith: 'Untitled.md' },
    ],
    ['too many uploads running', 'busy', 409, 'CONCURRENT_OPERATION', undefined],
    ['the writing is too large', 'too-large', 413, 'PAYLOAD_TOO_LARGE', { reason: 'too_large' }],
    ['the brain is out of storage', 'out-of-storage', 507, 'STORAGE_LIMIT_REACHED', undefined],
    ['the storage quota is used up', 'out-of-storage', 507, 'STORAGE_FULL', undefined],
  ] as const)('a refusal because %s reads as %s', async (_name, failure, status, code, data) => {
    expect(writingMoveFailureOf(await importRefused(status, code, data))).toBe(failure);
  });
});

describe('why setup writing could not be moved', () => {
  test.each([
    ['an unexplained conflict', 'refused', 409],
    ['writing too large for the brain', 'too-large', 413],
    ['a brain that is full', 'out-of-storage', 507],
    ['too many requests', 'busy', 429],
    ['a brain this account cannot write to', 'refused', 403],
    ['a brain that is briefly unavailable', 'transient', 503],
    ['a gateway that gave up waiting', 'transient', 504],
  ] as const)('an import refused for %s reads as %s', async (_name, failure, status) => {
    expect(writingMoveFailureOf(await importAnswered(status))).toBe(failure);
  });

  test('an import answered 507 under a code this build does not know may have applied, so it is transient', async () => {
    expect(writingMoveFailureOf(await importRefused(507, 'A_CODE_THIS_BUILD_DOES_NOT_KNOW'))).toBe(
      'transient',
    );
  });

  test('a page the brain made again already holds with other writing is a name taken', () => {
    expect(writingMoveFailureOf(new PendingWritingTargetOccupiedError('b2', ['untitled']))).toBe(
      'name-taken',
    );
  });

  test('a dropped connection is transient, and an unreadable copy is unreadable', () => {
    expect(writingMoveFailureOf(new TypeError('Failed to fetch'))).toBe('transient');
    expect(writingMoveFailureOf(new PendingWritingUnreadableError('b1', ['beta']))).toBe(
      'unreadable',
    );
  });
});

describe('the outcome of moving setup writing', () => {
  test.each([
    { saved: [], expected: { kind: 'moved', pages: [] } },
    { saved: ['sent.md'], expected: { kind: 'moved', pages: ['sent-1.md'] } },
    { saved: ['launch.md'], expected: { kind: 'not-moved', failure: 'reload-required' } },
    {
      saved: ['sent.md', 'launch.md'],
      expected: { kind: 'partly-moved', pages: ['sent-1.md'], failure: 'reload-required' },
    },
  ])(
    'when the Markdown reader is unavailable, moves $saved according to prior deliveries',
    async ({ saved, expected }) => {
      const target = { brainId: 'b2', workspaceAlias: 'team', alias: 'new', name: 'New' };
      const send = vi.fn<typeof fetch>();
      const client = createPublicApiClient({
        connection: { connectionType: 'browser' },
        validation: 'full',
        origin: 'https://project.example',
        fetch: send,
      });
      installWebStorageInNode();
      vi.stubGlobal('window', { okDesktop: { config: { cloudServer: TEST_CLOUD_SERVER } } });
      const accountId = crypto.randomUUID();
      const brainId = TEST_CLOUD_BRAIN_ID;
      recordAcceptedBrain(accountId, {
        brainId,
        workspaceAlias: 'team',
        workspaceId: 'w1',
        name: 'Old',
        alias: 'old',
        description: '',
        createdAt: 1000,
        audience: 'team',
      });
      notePendingWriting(accountId, brainId, 2000);
      markPendingBrainFailed(accountId, brainId, 'setup-failed');
      noteWritingCarryFailed(accountId, brainId, target);
      const draft = new Y.Doc();
      draft.getText('source').insert(0, '# Launch');
      let attempts = 0;
      vi.doMock(import('@/editor/recovered-edits-preservation'), () => {
        attempts++;
        if (attempts === 1) throw new TypeError('Failed to fetch dynamically imported module');
        return { ...actualRecovery };
      });
      try {
        for (const documentPath of saved) {
          const copy = {
            accountId,
            storageScope: cloudBrainScope(accountId),
            branch: 'main',
            documentPath,
          };
          await writeAccountBoundCopy(copy, Y.encodeStateAsUpdate(draft));
          if (documentPath === 'sent.md')
            noteCopyDelivered(
              accountId,
              brainId,
              target.brainId,
              pendingWritingCopyKey(copy),
              'sent-1.md',
            );
        }
        const result = await runWritingMove(() =>
          moveFailedWritingInto(accountId, brainId, target, client),
        );
        expect(result).toEqual(expected);
        expect(send).not.toHaveBeenCalled();
        if (expected.kind === 'moved') {
          expect(attempts).toBe(0);
          expect(readPendingBrains(accountId)).toEqual([]);
          expect(await pendingWritingFiles(accountId, brainId)).toEqual([]);
        } else {
          expect(attempts).toBe(1);
          expect(await pendingWritingFiles(accountId, brainId)).toContainEqual({
            documentPath: 'launch.md',
            markdown: '# Launch',
          });
        }
      } finally {
        draft.destroy();
        vi.doUnmock('@/editor/recovered-edits-preservation');
        vi.unstubAllGlobals();
      }
    },
  );

  test('reports the pages that arrived before a move stopped', async () => {
    expect(
      await runWritingMove(() =>
        Promise.reject(
          new PendingWritingPartlyMovedError('b1', ['alpha'], new TypeError('Failed to fetch')),
        ),
      ),
    ).toEqual({ kind: 'partly-moved', pages: ['alpha'], failure: 'transient' });
  });

  test('a move that sent nothing is not moved, and a clean-up failure keeps the pages it made', async () => {
    expect(
      await runWritingMove(() =>
        Promise.reject(new PendingWritingPartlyMovedError('b1', [], new TypeError('offline'))),
      ),
    ).toEqual({ kind: 'not-moved', failure: 'transient' });
    expect(
      await runWritingMove(() =>
        Promise.reject(new PendingWritingSourceNotClearedError('b1', ['untitled'], new Error())),
      ),
    ).toEqual({ kind: 'old-copy-kept', pages: ['untitled'] });
  });
});
