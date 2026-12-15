import { describe, expect, test } from 'vitest';
import { createKeyedChanges } from './keyed-changes.ts';
import { type KeyedOperationErrors, runKeyedOperation } from './keyed-operation.ts';
import type { OperationContext } from './operations.ts';

const context = { actor: { actor: { id: 'usr_ada' } } } as unknown as OperationContext;
const errors = {
  CONFLICT: () => new Error('reused'),
  SERVICE_UNAVAILABLE: () => {
    throw new Error('busy');
  },
} as unknown as KeyedOperationErrors;

describe('a keyed operation replayed from an answer an earlier build stored', () => {
  test('a document create replay fills in the summary fields that build left out', async () => {
    const changes = createKeyedChanges();
    const change = {
      operation: 'brains_documents_create',
      input: { idempotencyKey: 'key-1', path: 'notes/plan.md' },
      context,
    };
    const earlierAnswer = { id: 'doc_1', summary: { value: 'Add plan' } };
    expect(await runKeyedOperation(changes, change, errors, async () => earlierAnswer)).toEqual(
      earlierAnswer,
    );

    const replayed = await runKeyedOperation(changes, change, errors, async () => {
      throw new Error('a replay must not apply again');
    });
    expect(replayed).toEqual({
      id: 'doc_1',
      summary: { value: 'Add plan', hint: null, truncatedFrom: null },
    });
  });
});
