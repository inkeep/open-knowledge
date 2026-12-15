import { randomUUID } from 'node:crypto';
import { listPublicApiProcedures, publicApiContract } from '@inkeep/openknowledge-core/public-api';
import { assert, describe, expect, onTestFinished, test, vi } from 'vitest';
import { keyedHttpChange } from '../http/keyed-http-change.ts';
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
    viaHttp: () =>
      keyedHttpChange(
        changes,
        {
          caller: 'person',
          operation: OPERATION,
          body: { kind: 'folder', fromPath: 'notes/a', toPath: 'notes/b', idempotencyKey: KEY },
        },
        async () => {
          applied += 1;
          return Response.json(RECEIPT);
        },
      ),
  };
}

describe('a keyed move sent through both transports', () => {
  test.each(['viaOperation', 'viaHttp'] as const)(
    '%s reports a lost answer on receipt failure without repeating the move',
    async (transport) => {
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
        if (transport === 'viaOperation') {
          await expect(api.viaOperation()).rejects.toMatchObject({
            code: 'WRITE_OUTCOME_UNKNOWN',
          });
        } else {
          const response = await api.viaHttp();
          expect(response.status).toBe(504);
          expect(await response.json()).toMatchObject({ reason: 'write_outcome_unknown' });
        }
      };
      const api = restart();
      await Promise.all([expectUnknown(api), expectUnknown(api)]);
      expect(api.applied()).toBe(1);
      const next = restart();
      await expectUnknown(next);
      expect(next.applied()).toBe(0);
      if (transport === 'viaHttp') {
        expect(error).toHaveBeenCalledExactlyOnceWith(
          {
            event: 'keyed-change.receipt-failed',
            operation: OPERATION,
            error_kind: 'unknown',
          },
          expect.any(String),
        );
      }
    },
  );

  test('a same-key move repeated through the other transport is refused as a reused key and not applied again', async () => {
    expect(MOVE_INPUT).toMatchObject({
      brainId: 'local',
      folderId: FOLDER_ID,
      idempotencyKey: KEY,
    });
    const operationFirst = transports();
    expect(await operationFirst.viaOperation()).toEqual(RECEIPT);
    const httpRepeat = await operationFirst.viaHttp();
    expect(httpRepeat.status).toBe(409);
    expect(await httpRepeat.json()).toMatchObject({
      type: 'urn:openknowledge:error:idempotency-key-reused',
      committed: false,
    });
    expect(operationFirst.applied()).toBe(1);

    const httpFirst = transports();
    expect(await (await httpFirst.viaHttp()).json()).toEqual(RECEIPT);
    await expect(httpFirst.viaOperation()).rejects.toMatchObject({
      code: 'IDEMPOTENCY_KEY_REUSED',
    });
    expect(httpFirst.applied()).toBe(1);
  });
});
