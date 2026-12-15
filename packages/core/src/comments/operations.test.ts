import { describe, expect, test } from 'vitest';
import { isResourceId, isResourceIdOfUuid } from '../resource-ids.ts';
import {
  type CommentOperation,
  CommentOperationSchema,
  commentOperationTarget,
} from './operations.ts';

const operationId = '11111111-2222-4333-8444-555555555555';
const payload = {
  docId: 'doc',
  target: { kind: 'document' },
  visibility: 'shared',
  body: 'hello',
} as const;

describe('commentOperationTarget', () => {
  test('a create names its thread and first message by its operation ID', () => {
    const target = commentOperationTarget({
      kind: 'create',
      operationId,
      clientCreatedAt: 1,
      payload,
    });
    expect(isResourceId('commentThread', target.threadId)).toBe(true);
    expect(isResourceIdOfUuid('commentThread', target.threadId, operationId)).toBe(true);
    expect(isResourceId('commentMessage', target.messageId)).toBe(true);
    expect(isResourceIdOfUuid('commentMessage', target.messageId, operationId)).toBe(true);
  });

  test('a reply names its message by its operation ID in the thread it answers', () => {
    const target = commentOperationTarget({
      kind: 'reply',
      operationId,
      clientCreatedAt: 1,
      threadId: 'thread',
      payload: { body: 'b' },
    });
    expect(target.threadId).toBe('thread');
    expect(isResourceId('commentMessage', target.messageId)).toBe(true);
    expect(isResourceIdOfUuid('commentMessage', target.messageId, operationId)).toBe(true);
  });

  test('an edit names the message it changes', () => {
    const operation: CommentOperation = {
      kind: 'edit',
      operationId,
      clientCreatedAt: 1,
      threadId: 'thread',
      messageId: 'message',
      payload: { body: 'b' },
    };
    expect(commentOperationTarget(operation)).toEqual({ threadId: 'thread', messageId: 'message' });
  });
});

describe('a comment operation ID', () => {
  const create = (id: string) => ({
    kind: 'create',
    operationId: id,
    payload: {
      documentId: 'doc_01jcx3r7m8e9fq2v5w6yz0abcd',
      target: { kind: 'document' },
      visibility: 'shared',
      body: 'hi',
    },
  });

  test('stays a UUID the client mints, never a prefixed ID', () => {
    expect(CommentOperationSchema.safeParse(create(operationId)).success).toBe(true);
    expect(CommentOperationSchema.safeParse(create('thr_01jcx3r7m8e9fq2v5w6yz0abcd')).success).toBe(
      false,
    );
  });
});
