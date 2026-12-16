import assert from 'node:assert/strict';
import {
  type CommentThread,
  type CommentThreadPassage,
  presentCommentTarget,
} from '@inkeep/openknowledge-core/comments-api';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import {
  type CommentPassageThread,
  commentThreadPassagesInDocument,
} from '@inkeep/openknowledge-server/comments-api';
import { expect, test } from 'vitest';
import * as Y from 'yjs';
import { deriveSavedCommentAnchor } from './machines/anchor-status';

const quotes = {
  repeated: 'Review the copper sample.',
  removed: 'Remove the violet sample.',
  unique: 'Store the silver sample.',
};

const threads: readonly CommentPassageThread[] = Object.entries(quotes).map(
  ([threadId, quote]) => ({
    threadId,
    target: { kind: 'text', quote },
  }),
);

const brainId = '12345678-1234-4234-8234-123456789012';
const docId = 'doc_01m7p56r9wf3jtg6dpvx1et093';
const expectedAnchorStates = {
  repeated: 'ambiguous',
  removed: 'context-lost',
  unique: 'attached',
};

function passagesAfterEdit() {
  const document = new Y.Doc();
  try {
    document
      .getText('source')
      .insert(0, [quotes.repeated, quotes.unique, quotes.repeated].join('\n\n'));
    return commentThreadPassagesInDocument(document, threads).passages;
  } finally {
    document.destroy();
  }
}

function requirePassage(passage: CommentThreadPassage | null | undefined, threadId: string) {
  assert(passage, `Expected a saved passage reading for ${threadId}`);
  return passage;
}

function savedThread(
  thread: CommentPassageThread,
  passages: ReadonlyMap<string, CommentThreadPassage>,
): CommentThread {
  return {
    ...thread,
    target: presentCommentTarget(thread.target),
    id: thread.threadId,
    brainId,
    documentId: docId,
    visibility: 'shared',
    createdBy: { userId: 'sample-author', name: '', image: null, email: '' },
    actor: null,
    status: 'open',
    createdAt: '1970-01-01T00:00:01.000Z',
    updatedAt: null,
    path: null,
    messages: [],
    passage: requirePassage(passages.get(thread.threadId), thread.threadId),
  };
}

function clientReading(answer: unknown) {
  return createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://project.example',
    validation: 'full',
    fetch: () => Promise.resolve(Response.json(answer)),
  }).brains.comments;
}

test('a saved passage distinguishes repeated text from deleted text without choosing a match', () => {
  const passages = passagesAfterEdit();
  const repeated = requirePassage(passages.get('repeated'), 'repeated');
  const removed = requirePassage(passages.get('removed'), 'removed');

  expect(removed.kind).toBe('lost');
  expect(repeated.kind).not.toBe('current');
  expect(repeated).not.toEqual(removed);
});

test('saved cards distinguish repeated, deleted, and unique quotes in the comment list', async ({
  signal,
}) => {
  const passages = passagesAfterEdit();
  const items = threads.map((thread) => savedThread(thread, passages));
  const listed = await clientReading({ items, nextCursor: null }).list(
    { brainId, documentId: docId },
    { signal },
  );
  const anchors = listed.items.map(({ id: threadId, passage }) => [
    threadId,
    deriveSavedCommentAnchor({ kind: 'listed', passage: requirePassage(passage, threadId) })
      .anchorState,
  ]);

  expect(Object.fromEntries(anchors)).toEqual(expectedAnchorStates);
});

test('saved cards distinguish repeated, deleted, and unique quotes after individual thread reads', async ({
  signal,
}) => {
  const passages = passagesAfterEdit();
  const anchors = await Promise.all(
    threads.map(async (thread) => {
      const read = await clientReading(savedThread(thread, passages)).get(
        { brainId, threadId: thread.threadId },
        { signal },
      );
      return [
        thread.threadId,
        deriveSavedCommentAnchor({
          kind: 'read',
          passage: requirePassage(read.passage, thread.threadId),
        }).anchorState,
      ];
    }),
  );

  expect(Object.fromEntries(anchors)).toEqual(expectedAnchorStates);
});
