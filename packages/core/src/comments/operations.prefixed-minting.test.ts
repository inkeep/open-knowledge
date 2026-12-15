import { describe, expect, test, vi } from 'vitest';
import { type CommentOperation, commentOperationTarget } from './operations.ts';

vi.mock('../resource-id-minting.ts', () => ({ RESOURCE_ID_MINTING: 'prefixed' }));

const operationId = '11111111-2222-4333-8444-555555555555';
const payload = {
  docId: 'doc',
  target: { kind: 'document' },
  visibility: 'shared',
  body: 'hello',
} as const;

describe('commentOperationTarget once Cloud issues prefixed IDs', () => {
  test.each<[string, CommentOperation, { threadId: string; messageId: string }]>([
    [
      'a create names its thread and first message by its operation ID as prefixed IDs',
      { kind: 'create', operationId, payload },
      {
        threadId: 'thr_0h248h28h28csr8h2nanananan',
        messageId: 'cmt_0h248h28h28csr8h2nanananan',
      },
    ],
    [
      'a reply names its message by its operation ID as a prefixed ID in the thread it answers',
      { kind: 'reply', operationId, threadId: 'thread', payload: { body: 'b' } },
      { threadId: 'thread', messageId: 'cmt_0h248h28h28csr8h2nanananan' },
    ],
    [
      'an edit names the message it changes',
      {
        kind: 'edit',
        operationId,
        threadId: 'thread',
        messageId: 'message',
        payload: { body: 'b' },
      },
      { threadId: 'thread', messageId: 'message' },
    ],
  ])('%s', (_name, operation, expected) => {
    expect(commentOperationTarget(operation)).toEqual(expected);
  });
});
