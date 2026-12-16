import { randomUUID } from 'node:crypto';
import { listPublicApiProcedures, publicApiContract } from '@inkeep/openknowledge-core/public-api';
import { assert, describe, expect, onTestFinished, test, vi } from 'vitest';
import { setRuntimeLoggerFactory } from '../runtime-logger.ts';
import {
  createKeyedChangeLedger,
  createKeyedChanges,
  type KeyedChangeRecord,
} from './keyed-changes.ts';
import { type KeyedOperationErrors, runKeyedOperation } from './keyed-operation.ts';
import type { OperationContext } from './operations.ts';

const KEY = '6f1c1a52-58f5-4f0f-9a43-2f1a3c0e9b11';
const FOLDER_ID = randomUUID();
const OPERATION = 'brains_folders_move';

const RECEIPT = { folder: { id: FOLDER_ID, path: 'notes/b' } };

function operationContext(): OperationContext {
  return {
    request: new Request(`https://brain.example/v1/brains/local/folders/${FOLDER_ID}/move`, {
      method: 'POST',
    }),
    actor: { actor: { id: 'person' } },
  } as unknown as OperationContext;
}

const errors: KeyedOperationErrors = {
  IDEMPOTENCY_KEY_REUSED: undefined,
  BRAIN_BUSY: undefined,
};

const moveInputSchema = listPublicApiProcedures(publicApiContract).find(
  ({ route }) => route.operationId === OPERATION,
)?.input;
assert(moveInputSchema);
const { params, body } = moveInputSchema.parse({
  params: { brainId: 'local', folderId: FOLDER_ID },
  body: { path: 'notes/b', idempotencyKey: KEY },
}) as { params: Record<string, unknown>; body: Record<string, unknown> };
const MOVE_INPUT = { ...params, ...body };

function transports(changes = createKeyedChanges()) {
  const context = operationContext();
  let applied = 0;
  return {
    applied: () => applied,
    viaOperation: () =>
      runKeyedOperation(
        changes,
        { operation: OPERATION, input: MOVE_INPUT, context },
        errors,
        async () => {
          applied += 1;
          return RECEIPT;
        },
      ),
  };
}

describe('a keyed v1 move', () => {
  test('reports a lost answer on receipt failure without repeating the move', async () => {
    const error = vi.fn();
    const previous = setRuntimeLoggerFactory(() => ({ error, info() {}, warn() {}, debug() {} }));
    onTestFinished(() => {
      setRuntimeLoggerFactory(previous);
    });
    const rows = new Map<string, KeyedChangeRecord>();
    const restart = () =>
      transports(
        createKeyedChanges({
          ledger: createKeyedChangeLedger({
            list: () => rows,
            put(name, record) {
              if (record.state === 'answered') throw new Error('receipt storage failed');
              rows.set(name, record);
            },
            delete: (name) => rows.delete(name),
          }),
        }),
      );
    const expectUnknown = async (api: ReturnType<typeof transports>) => {
      await expect(api.viaOperation()).rejects.toMatchObject({ code: 'WRITE_OUTCOME_UNKNOWN' });
    };
    const api = restart();
    await Promise.all([expectUnknown(api), expectUnknown(api)]);
    expect(api.applied()).toBe(1);
    const next = restart();
    await expectUnknown(next);
    expect(next.applied()).toBe(0);
  });
});
