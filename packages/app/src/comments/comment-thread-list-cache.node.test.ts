import { CommentThreadAnswerSchema } from '@inkeep/openknowledge-core/comments-api';
import { describe, expect, test } from 'vitest';
import { FIXTURE_BRAIN_ID } from '../test-utils/file-items.test-helper.ts';
import { storedThread } from './comment-thread-list-cache-shape.ts';

const thread = {
  brainId: FIXTURE_BRAIN_ID,
  id: 'thread-1',
  documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
  target: { kind: 'document' as const },
  visibility: 'shared' as const,
  createdBy: { userId: 'usr_ada', name: '', image: null, email: '' },
  actor: null,
  status: 'open' as const,
  createdAt: new Date(1000).toISOString(),
  updatedAt: null,
  path: null,
  passage: null,
  messages: [
    {
      brainId: FIXTURE_BRAIN_ID,
      documentId: 'doc_01m7p56r9wf3jtg6dpvx1et023',
      id: 'message-1',
      threadId: 'thread-1',
      createdBy: { userId: 'usr_ada', name: '', image: null, email: '' },
      actor: null,
      resolvedDocuments: [],
      resolvedMentions: [],
      body: 'first',
      createdAt: new Date(1000).toISOString(),
      updatedAt: null,
    },
  ],
};

describe('a comment list stored for the next start', () => {
  test('keeps the shape an earlier app build reads, with no thread or message ID', () => {
    const stored = storedThread(thread) as Record<string, unknown>;
    const messages = stored.messages as Record<string, unknown>[];

    expect(stored).not.toHaveProperty('id');
    expect(stored.threadId).toBe('thread-1');
    expect(messages[0]).not.toHaveProperty('id');
    expect(messages[0]?.messageId).toBe('message-1');
  });

  test('reads a stored thread back with its own `id` and without the named IDs it was stored by', () => {
    expect(CommentThreadAnswerSchema.parse(storedThread(thread))).toEqual(thread);
  });
});
