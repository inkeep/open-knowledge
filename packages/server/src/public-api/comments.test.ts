import {
  COMMENT_BODY_MAX_LENGTH,
  COMMENT_CONTEXT_MAX_LENGTH,
  COMMENT_QUOTE_MAX_LENGTH,
  type CommentOperation,
  type CommentThread,
  commentOperationTarget,
  type StoredCommentMessage,
  type StoredCommentThread,
} from '@inkeep/openknowledge-core/comments-api';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  createPublicApiClient,
  listPublicApiProcedures,
  type PublicApiClient,
  publicApiContract,
} from '@inkeep/openknowledge-core/public-api';
import { resourceIdFromUuid } from '@inkeep/openknowledge-core/resource-ids';
import { ORPCError } from '@orpc/server';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { z } from 'zod';
import type { CommentsApiProviders, CommentsProviderFailure } from '../comments/providers.ts';
import { asCli } from '../connection-type.test-helper.ts';
import { everyDocumentGranted } from '../document-grants.test-helper.ts';
import { setRuntimeLoggerFactory } from '../runtime-logger.ts';
import type { BrainCapacityReader, BrainCapacityState } from '../storage/brain-capacity.ts';
import type { BrainPublicAuthorization } from './brain-authorization.ts';
import { type BrainCommentsPublicApiOptions, createBrainCommentsPublicApi } from './comments.ts';

const SENTINEL = 'SENTINEL-comments /Users/someone/.openknowledge/token=okp_live_secret';
const BRAIN_FULL_MESSAGE =
  'This brain is full. Ask the user to free space by deleting pages and emptying the trash in the app, or create a new brain.';
const ORIGIN = 'https://project.example';

const BRAIN_ID = 'brn_01jcx3r7m8e9fq2v5w6yz0brn1';
const PAT = { id: 'principal-1', name: 'Pat', image: null, email: '' };

const stored = (createdAt: number): StoredCommentThread => ({
  id: `thread-${createdAt}`,
  documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73',
  path: 'document-1.md',
  target: { kind: 'document' },
  visibility: 'shared',
  createdBy: 'principal-1',
  credit: { createdBy: PAT, actor: null },
  status: 'open',
  createdAt: new Date(createdAt).toISOString(),
  updatedAt: new Date(createdAt).toISOString(),
  messages: [],
});

const storedMessage = (threadId: string, id: string, body: string): StoredCommentMessage => ({
  id,
  threadId,
  createdBy: 'principal-1',
  credit: { createdBy: PAT, actor: null },
  body,
  resolvedDocuments: [],
  resolvedMentions: [],
  createdAt: new Date(5).toISOString(),
  updatedAt: null,
});

const servedMessage = (threadId: string, id: string, body: string) => ({
  brainId: BRAIN_ID,
  documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73',
  id,
  threadId,
  createdBy: PAT,
  actor: null,
  body,
  resolvedDocuments: [],
  resolvedMentions: [],
  createdAt: new Date(5).toISOString(),
  updatedAt: null,
});

const withOperationMessage = (
  thread: StoredCommentThread,
  operation: CommentOperation,
): StoredCommentThread =>
  operation.kind === 'create'
    ? thread
    : {
        ...thread,
        messages: [
          ...thread.messages,
          storedMessage(
            thread.id,
            commentOperationTarget(operation).messageId,
            operation.payload.body,
          ),
        ],
      };

const served = (createdAt: number): CommentThread => ({
  brainId: BRAIN_ID,
  id: `thread-${createdAt}`,
  documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73',
  path: 'document-1.md',
  passage: null,
  target: { kind: 'document' },
  visibility: 'shared',
  createdBy: PAT,
  actor: null,
  status: 'open',
  createdAt: new Date(createdAt).toISOString(),
  updatedAt: new Date(createdAt).toISOString(),
  messages: [],
});

const logged: { level: string; data: unknown }[] = [];

beforeEach(() => {
  logged.length = 0;
  const record = (name: string, level: string) => (data: unknown) => {
    if (name === 'public-api') logged.push({ level, data });
  };
  setRuntimeLoggerFactory((name) => ({
    error: record(name, 'error'),
    warn: record(name, 'warn'),
    info: record(name, 'info'),
    debug: record(name, 'debug'),
  }));
});

const resolved: BrainPublicAuthorization = {
  outcome: 'resolved',
  context: { workspaceId: 'workspace-1', actor: { kind: 'principal', id: 'principal-1' } },
};

function fixture(
  allowed = true,
  overrides: Partial<CommentsApiProviders> = {},
  gate?: (request: Request) => Promise<BrainPublicAuthorization>,
  registry: BrainCommentsPublicApiOptions['registry'] = {
    resolvePath: () => ({ ok: false, reason: 'not-found' }),
    pathForId: () => undefined,
  },
  documents: BrainCommentsPublicApiOptions['documents'] = {
    readDoc: async () => ({ ok: false, reason: 'not-found' }),
  },
  capacity?: BrainCapacityReader,
) {
  const threads = [stored(3), stored(2), stored(1)];
  const first = threads[0] ?? stored(3);
  const applyOperation = vi.fn<NonNullable<CommentsApiProviders['applyOperation']>>(
    async (_context, operation) => ({
      state: 'applied' as const,
      thread: withOperationMessage(first, operation),
    }),
  );
  const absent = async () => ({ ok: false as const, reason: 'thread-not-found' as const });
  const providers: CommentsApiProviders = {
    list: async (_context, { cursor }) =>
      cursor === undefined
        ? { ok: true, threads: threads.slice(0, 2), nextCursor: 'after-thread-2' }
        : { ok: true, threads: threads.slice(2), nextCursor: null },
    counts: async () => ({
      ok: true,
      counts: { docId: 'doc_01m7p56r9wf3jtg6dpvx1etd73', open: 3, resolved: 0 },
    }),
    applyOperation,
    read: absent,
    update: absent,
    deleteThread: absent,
    editMessage: absent,
    deleteMessage: absent,
    ...overrides,
  };
  const authorize = vi.fn(
    gate ??
      (async (): Promise<BrainPublicAuthorization> =>
        allowed ? resolved : { outcome: 'forbidden' }),
  );
  const handler = createBrainCommentsPublicApi({
    projectId: BRAIN_ID,
    acceptLocalAlias: true,
    providers,
    authorize,
    registry,
    documents,
    ...(capacity === undefined ? {} : { capacity }),
  });
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'full',
    origin: ORIGIN,
    fetch: (url, init) => handler(new Request(url, asCli(init))),
  });
  return { client, applyOperation, handler, authorize };
}

const providerFailures: Record<
  CommentsProviderFailure['reason'],
  {
    readonly failure: CommentsProviderFailure;
    readonly status: number;
    readonly code: string;
    readonly message: string;
    readonly data?: Readonly<Record<string, unknown>>;
    readonly recordedCause?: { readonly name: string; readonly code: string };
    readonly writesOnly?: true;
    readonly authorOnly?: true;
    readonly procedures?: readonly string[];
  }
> = {
  forbidden: {
    failure: { ok: false, reason: 'forbidden' },
    status: 403,
    code: 'FORBIDDEN',
    message: 'Comment access denied',
    data: { type: 'urn:openknowledge:error:forbidden' },
  },
  'not-author': {
    failure: { ok: false, reason: 'not-author' },
    status: 403,
    code: 'NOT_AUTHOR',
    message: 'Only the author can change or delete this comment',
    authorOnly: true,
  },
  'document-not-found': {
    failure: { ok: false, reason: 'document-not-found' },
    status: 404,
    code: 'NOT_FOUND',
    message: 'Comment resource not found',
    data: { resource: 'document', type: 'urn:openknowledge:error:document-not-found' },
  },
  'thread-not-found': {
    failure: { ok: false, reason: 'thread-not-found' },
    status: 404,
    code: 'NOT_FOUND',
    message: 'Comment resource not found',
    data: { resource: 'thread', type: 'urn:openknowledge:error:comment-thread-not-found' },
  },
  'message-not-found': {
    failure: { ok: false, reason: 'message-not-found' },
    status: 404,
    code: 'NOT_FOUND',
    message: 'Comment resource not found',
    data: { resource: 'message', type: 'urn:openknowledge:error:comment-message-not-found' },
  },
  'mention-invalid': {
    failure: { ok: false, reason: 'mention-invalid' },
    status: 400,
    code: 'BAD_REQUEST',
    message: 'Invalid comment mention',
    data: { type: 'urn:openknowledge:error:invalid-request' },
  },
  'too-large': {
    failure: { ok: false, reason: 'too-large' },
    status: 413,
    code: 'PAYLOAD_TOO_LARGE',
    message: 'Comment text is longer than a comment accepts',
    data: { committed: false, type: 'urn:openknowledge:error:payload-too-large' },
    procedures: ['list', 'get', 'messages.get', 'create', 'messages.create', 'messages.update'],
  },
  'invalid-cursor': {
    failure: { ok: false, reason: 'invalid-cursor' },
    status: 400,
    code: 'BAD_REQUEST',
    message: 'Invalid comment page cursor',
    data: { type: 'urn:openknowledge:error:invalid-request' },
  },
  'operation-conflict': {
    failure: { ok: false, reason: 'operation-conflict' },
    status: 409,
    code: 'IDEMPOTENCY_KEY_REUSED',
    message:
      'This key is in use and the original comment could not be matched. Check the thread before trying again.',
    procedures: ['create', 'messages.create'],
  },
  'last-message': {
    failure: { ok: false, reason: 'last-message' },
    status: 409,
    code: 'LAST_MESSAGE_NOT_DELETABLE',
    message: 'A thread keeps at least one message; delete the thread instead',
    procedures: ['messages.delete'],
  },
  'stored-state-invalid': {
    failure: {
      ok: false,
      reason: 'stored-state-invalid',
      cause: Object.assign(new Error(SENTINEL), { code: 'SQLITE_CORRUPT' }),
    },
    status: 503,
    code: 'STORAGE_ERROR',
    message: 'Stored comment data could not be read',
    data: { committed: false },
    recordedCause: { name: 'Error', code: 'SQLITE_CORRUPT' },
  },
  'project-storage-full': {
    failure: {
      ok: false,
      reason: 'project-storage-full',
      message: BRAIN_FULL_MESSAGE,
      cause: Object.assign(new Error(SENTINEL), { code: 'SQLITE_FULL' }),
    },
    status: 507,
    code: 'STORAGE_FULL',
    message: BRAIN_FULL_MESSAGE,
    data: { committed: false },
    recordedCause: { name: 'Error', code: 'SQLITE_FULL' },
    writesOnly: true,
  },
  'authority-unavailable': {
    failure: {
      ok: false,
      reason: 'authority-unavailable',
      cause: Object.assign(new Error(SENTINEL), { code: 'SQLITE_FULL' }),
    },
    status: 503,
    code: 'SERVICE_UNAVAILABLE',
    message: 'Comment authority unavailable',
    data: { type: 'urn:openknowledge:error:api-unavailable' },
    recordedCause: { name: 'Error', code: 'SQLITE_FULL' },
  },
};

const failureReasons = Object.keys(providerFailures) as CommentsProviderFailure['reason'][];

function failingProviders(failure: CommentsProviderFailure): Partial<CommentsApiProviders> {
  const fail = async () => failure;
  return {
    list: fail,
    counts: fail,
    applyOperation: fail,
    read: fail,
    update: fail,
    deleteThread: fail,
    editMessage: fail,
    deleteMessage: fail,
  };
}

type CommentsClient = PublicApiClient['brains']['comments'];

const threadRef = { brainId: 'local', threadId: 'thread-1' };

const commentCalls = {
  list: (comments) => comments.list({ brainId: 'local' }),
  create: (comments) =>
    comments.create({
      brainId: 'local',
      documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73',
      target: { kind: 'document' },
      visibility: 'shared',
      body: 'A comment',
      idempotencyKey: crypto.randomUUID(),
    }),
  get: (comments) => comments.get(threadRef),
  update: (comments) => comments.update({ ...threadRef, status: 'resolved' }),
  delete: (comments) => comments.delete(threadRef),
  'messages.create': (comments) =>
    comments.messages.create({
      ...threadRef,
      body: 'A reply',
      idempotencyKey: crypto.randomUUID(),
    }),
  'messages.get': (comments) => comments.messages.get({ ...threadRef, messageId: 'message-1' }),
  'messages.update': (comments) =>
    comments.messages.update({ ...threadRef, messageId: 'message-1', body: 'Edited' }),
  'messages.delete': (comments) =>
    comments.messages.delete({ ...threadRef, messageId: 'message-1' }),
} satisfies Record<string, (comments: CommentsClient) => Promise<unknown>>;

function wireError(rejection: unknown) {
  const { code, defined, message } = (rejection ?? {}) as Record<string, unknown>;
  return { code, defined, message };
}

describe('brain comments public API', () => {
  test('passes the page cursor and limit to the provider and returns its next cursor', async () => {
    const { client } = fixture();
    const first = await client.brains.comments.list({ brainId: 'local', limit: 2 });
    expect(first.items.map((item) => item.brainId)).toEqual([BRAIN_ID, BRAIN_ID]);
    expect(first.items.map((item) => item.id)).toEqual(['thread-3', 'thread-2']);
    expect(first.nextCursor).toBe('after-thread-2');
    const second = await client.brains.comments.list({
      brainId: 'local',
      cursor: first.nextCursor ?? undefined,
      limit: 2,
    });
    expect(second.items.map((item) => item.id)).toEqual(['thread-1']);
    expect(second.nextCursor).toBeNull();
  });

  test('answers the count the provider gives only when the request asks for it', async () => {
    const commands: unknown[] = [];
    const { client } = fixture(true, {
      list: async (_context, command) => {
        commands.push(command.includeTotalCount);
        return {
          ok: true,
          threads: [stored(3)],
          nextCursor: null,
          ...(command.includeTotalCount === true ? { totalCount: 4 } : {}),
        };
      },
    });

    expect(
      await client.brains.comments.list({
        brainId: 'local',
        status: 'open',
        includeTotalCount: true,
      }),
    ).toMatchObject({ items: [{ id: 'thread-3' }], nextCursor: null, totalCount: 4 });
    for (const request of [{}, { includeTotalCount: false }])
      expect(
        await client.brains.comments.list({ brainId: 'local', ...request }),
      ).not.toHaveProperty('totalCount');
    expect(commands).toEqual([true, false, false]);
  });

  test('lists and reads threads with the passage each text thread discusses', async () => {
    const passage = { kind: 'current' as const, text: 'Shared passage' };
    const threadPassages = vi.fn<NonNullable<CommentsApiProviders['threadPassages']>>(
      async (_context, threads) => ({
        ok: true,
        passages: new Map(threads.slice(0, 1).map((entry) => [entry.id, passage])),
      }),
    );
    const { client } = fixture(true, {
      threadPassages,
      read: async () => ({ ok: true, thread: stored(3) }),
    });
    const listed = await client.brains.comments.list({ brainId: 'local' });
    expect(listed.items).toEqual([{ ...served(3), passage }, served(2)]);
    const read = await client.brains.comments.get({ brainId: 'local', threadId: 'thread-3' });
    expect(read).toEqual(listed.items[0]);
    expect(threadPassages).toHaveBeenCalledTimes(2);
  });

  test('creates a thread without an idempotency key', async () => {
    const { handler, applyOperation } = fixture();
    const create = () =>
      handler(
        new Request(`${ORIGIN}/v1/brains/local/comments`, {
          method: 'POST',
          headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
          body: JSON.stringify({
            documentId: stored(3).documentId,
            target: { kind: 'document' },
            visibility: 'shared',
            body: 'A comment',
          }),
        }),
      );

    const first = await create();
    const second = await create();

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(await first.json()).toStrictEqual(served(3));
    const operationIds = applyOperation.mock.calls.map(([, operation]) => operation.operationId);
    expect(z.array(z.uuid()).length(2).parse(operationIds)).toEqual(operationIds);
    expect(new Set(operationIds).size).toBe(2);
  });

  test('a write whose access lapses before its passage is read answers the refusal, not the thread', async () => {
    const textThread: StoredCommentThread = {
      ...stored(3),
      target: { kind: 'text', quote: 'Original passage' },
    };
    const { client } = fixture(true, {
      update: async () => ({ ok: true, thread: textThread }),
      threadPassages: async () => {
        throw new ORPCError('FORBIDDEN', { message: 'membership revision superseded' });
      },
    });

    await expect(
      client.brains.comments.update({
        brainId: 'local',
        threadId: textThread.id,
        status: 'resolved',
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  test('thread writes return the saved passage exposed by GET, and message writes the message GET returns', async () => {
    const original = storedMessage('thread-3', 'message-1', 'The question');
    const textThread: StoredCommentThread = {
      ...stored(3),
      target: { kind: 'text', quote: 'Original passage' },
      messages: [original],
    };
    const edited: StoredCommentThread = {
      ...textThread,
      messages: [{ ...original, body: 'Edited' }],
    };
    const resolvedThread: StoredCommentThread = { ...textThread, status: 'resolved' };
    const passage = { kind: 'current' as const, text: 'Current passage' };
    const { client } = fixture(true, {
      applyOperation: async (_context, operation) => ({
        state: 'applied',
        thread: withOperationMessage(textThread, operation),
      }),
      read: async () => ({ ok: true, thread: textThread }),
      update: async () => ({ ok: true, thread: resolvedThread }),
      editMessage: async () => ({ ok: true, thread: edited }),
      deleteMessage: async () => ({
        ok: true,
        thread: { ...textThread, messages: [] },
        message: original,
      }),
      threadPassages: async (_context, threads) => ({
        ok: true,
        passages: new Map(
          threads.filter(({ target }) => target.kind === 'text').map(({ id }) => [id, passage]),
        ),
      }),
    });
    const comments = client.brains.comments;
    const ref = { brainId: 'local', threadId: textThread.id };
    const messageRef = { ...ref, messageId: 'message-1' };

    const expected = await comments.get(ref);
    expect(expected.passage).toEqual(passage);
    expect(expected.target).toStrictEqual({
      kind: 'text',
      quote: 'Original passage',
      prefix: null,
      suffix: null,
    });
    const question = await comments.messages.get(messageRef);
    expect(question).toEqual(servedMessage('thread-3', 'message-1', 'The question'));
    expect(
      await comments.create({
        brainId: ref.brainId,
        documentId: textThread.documentId,
        target: textThread.target,
        visibility: 'shared',
        body: 'A comment',
      }),
    ).toEqual(expected);
    expect(await comments.update({ ...ref, status: 'resolved' })).toEqual({
      ...expected,
      status: 'resolved',
    });
    const idempotencyKey = crypto.randomUUID();
    const reply = await comments.messages.create({ ...ref, body: 'A reply', idempotencyKey });
    expect(reply).toEqual(
      servedMessage(
        'thread-3',
        commentOperationTarget({
          kind: 'reply',
          operationId: idempotencyKey,
          threadId: 'thread-3',
          payload: { body: 'A reply' },
        }).messageId,
        'A reply',
      ),
    );
    expect(await comments.messages.update({ ...messageRef, body: 'Edited' })).toEqual({
      ...question,
      body: 'Edited',
    });
    expect(await comments.messages.delete(messageRef)).toEqual(question);
  });

  test('reads one message as the record its thread lists, and refuses one the thread does not hold', async () => {
    const message = (index: number, body: string) => ({
      id: `message-${index}`,
      threadId: 'thread-3',
      createdBy: 'principal-1',
      credit: { createdBy: PAT, actor: null },
      body,
      resolvedDocuments: [],
      resolvedMentions: [],
      createdAt: new Date(index).toISOString(),
      updatedAt: new Date(index).toISOString(),
    });
    const read = vi.fn<CommentsApiProviders['read']>(async () => ({
      ok: true,
      thread: { ...stored(3), messages: [message(1, 'The question'), message(2, 'A reply')] },
    }));
    const { client, handler } = fixture(true, { read });
    const ref = { brainId: 'local', threadId: 'thread-3' };
    const raw = await handler(
      new Request(`${ORIGIN}/v1/brains/local/comments/thread-3/messages/message-9`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    expect({ status: raw.status, body: await raw.json() }).toEqual({
      status: 404,
      body: {
        code: 'NOT_FOUND',
        message: 'Comment resource not found',
        data: { resource: 'message', type: 'urn:openknowledge:error:comment-message-not-found' },
      },
    });
    const threadRead = await client.brains.comments.get(ref);
    expect(threadRead.messages[1]).toMatchObject({
      brainId: BRAIN_ID,
      documentId: stored(3).documentId,
      threadId: threadRead.id,
    });
    expect(await client.brains.comments.messages.get({ ...ref, messageId: 'message-2' })).toEqual(
      threadRead.messages[1],
    );
    await expect(
      client.brains.comments.messages.get({ ...ref, messageId: 'message-9' }),
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(read.mock.calls.map(([, request]) => request)).toEqual([
      { threadId: 'thread-3' },
      { threadId: 'thread-3' },
      { threadId: 'thread-3' },
      { threadId: 'thread-3' },
    ]);
  });

  test('refuses a page whose passages cannot be read', async () => {
    const { client } = fixture(true, {
      threadPassages: async () => ({ ok: false, reason: 'forbidden' }),
    });
    await expect(client.brains.comments.list({ brainId: 'local' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  test('lists threads on a document named by its path through the document registry', async () => {
    const list = vi.fn<CommentsApiProviders['list']>(async () => ({
      ok: true,
      threads: [],
      nextCursor: null,
    }));
    const { client } = fixture(true, { list }, undefined, {
      resolvePath: (path) =>
        path === 'notes/plan.md'
          ? { ok: true, id: 'doc-plan', path: storedDocumentPath('notes/plan.md') }
          : { ok: false, reason: 'not-found' },
    });
    await client.brains.comments.list({ brainId: 'local', path: 'notes/plan.md' });
    expect(list).toHaveBeenCalledExactlyOnceWith(
      expect.anything(),
      expect.objectContaining({ documentId: 'doc-plan' }),
    );
    await expect(
      client.brains.comments.list({ brainId: 'local', path: 'missing.md' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  test('a path that names nothing answers like a document the caller cannot open', async () => {
    const list = vi.fn<CommentsApiProviders['list']>(async () => ({
      ok: false,
      reason: 'document-not-found',
    }));
    const { client } = fixture(true, { list }, undefined, {
      resolvePath: (path) =>
        path === 'notes/unshared.md'
          ? { ok: true, id: 'doc-unshared', path: storedDocumentPath('notes/unshared.md') }
          : { ok: false, reason: 'not-found' },
      pathForId: () => undefined,
    });
    const refusal = (path: string) =>
      client.brains.comments.list({ brainId: 'local', path }).then(
        () => undefined,
        (error: unknown) =>
          error instanceof ORPCError
            ? { code: error.code, message: error.message, data: error.data }
            : error,
      );
    const unshared = await refusal('notes/unshared.md');
    expect(unshared).toEqual({
      code: 'NOT_FOUND',
      message: 'Comment resource not found',
      data: { resource: 'document', type: 'urn:openknowledge:error:document-not-found' },
    });
    expect(await refusal('notes/missing.md')).toEqual(unshared);
  });

  test('uses the create key as the queued operation identifier', async () => {
    const { client, applyOperation } = fixture();
    const idempotencyKey = crypto.randomUUID();
    const input = {
      brainId: 'local',
      documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73',
      target: { kind: 'document' as const },
      visibility: 'shared' as const,
      body: 'A comment',
      idempotencyKey,
    };
    expect((await client.brains.comments.create(input)).id).toBe('thread-3');
    expect((await client.brains.comments.create(input)).id).toBe('thread-3');
    expect(applyOperation).toHaveBeenCalledTimes(2);
    expect(applyOperation.mock.calls.map((call) => call[1].operationId)).toEqual([
      idempotencyKey,
      idempotencyKey,
    ]);
  });

  test('authorizes each read and write exactly once', async () => {
    const { client, authorize } = fixture();
    await client.brains.comments.list({ brainId: 'local' });
    expect(authorize).toHaveBeenCalledTimes(1);
    await client.brains.comments.create({
      brainId: 'local',
      documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73',
      target: { kind: 'document' },
      visibility: 'shared',
      body: 'Once',
      idempotencyKey: crypto.randomUUID(),
    });
    expect(authorize).toHaveBeenCalledTimes(2);
  });

  test('answers a repeated thread or message delete with the typed NOT_FOUND', async () => {
    const deleted = new Set<string>();
    const { client } = fixture(true, {
      read: async (_context, { threadId }) =>
        deleted.has(threadId)
          ? { ok: false, reason: 'thread-not-found' }
          : { ok: true, thread: { ...stored(1), id: threadId } },
      deleteThread: async (_context, { threadId }) => {
        if (deleted.has(threadId)) return { ok: false, reason: 'thread-not-found' };
        deleted.add(threadId);
        return { ok: true, thread: { ...stored(1), id: threadId } };
      },
      deleteMessage: async (_context, { threadId, messageId }) => {
        if (deleted.has(messageId)) return { ok: false, reason: 'message-not-found' };
        deleted.add(messageId);
        return {
          ok: true,
          thread: { ...stored(4), id: threadId },
          message: storedMessage(threadId, messageId, 'Removed'),
        };
      },
    });
    const threadRef = { brainId: 'local', threadId: 'thread-1' };
    expect(await client.brains.comments.delete(threadRef)).toEqual(served(1));
    await expect(client.brains.comments.delete(threadRef)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    const messageRef = { brainId: 'local', threadId: 'thread-2', messageId: 'message-1' };
    expect(await client.brains.comments.messages.delete(messageRef)).toEqual(
      servedMessage('thread-2', 'message-1', 'Removed'),
    );
    await expect(client.brains.comments.messages.delete(messageRef)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  test('refuses comment reads and writes when brain access is denied', async () => {
    const { client } = fixture(false);
    await expect(client.brains.comments.list({ brainId: 'local' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(
      client.brains.comments.create({
        brainId: 'local',
        documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73',
        target: { kind: 'document' },
        visibility: 'shared',
        body: 'Denied',
        idempotencyKey: crypto.randomUUID(),
      }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  test('rejects unknown list filters and a create body that names its workspace or author', async () => {
    const list = vi.fn(async () => ({ ok: true as const, threads: [] }));
    const { handler, applyOperation } = fixture(true, { list });
    const filtered = await handler(
      new Request(
        `${ORIGIN}/v1/brains/local/comments?documentId=doc_01m7p56r9wf3jtg6dpvx1etd73&visibility=private`,
        { headers: { 'openknowledge-connection-type': 'cli' } },
      ),
    );
    const archived = await handler(
      new Request(`${ORIGIN}/v1/brains/local/comments?status=archived`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    const impostor = await handler(
      new Request(`${ORIGIN}/v1/brains/local/comments`, {
        method: 'POST',
        headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
        body: JSON.stringify({
          documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73',
          visibility: 'shared',
          body: 'First message.',
          idempotencyKey: crypto.randomUUID(),
          workspaceId: 'other-workspace',
          createdBy: 'principal-impostor',
        }),
      }),
    );
    expect([filtered.status, archived.status, impostor.status]).toEqual([400, 400, 400]);
    expect(list).not.toHaveBeenCalled();
    expect(applyOperation).not.toHaveBeenCalled();
  });

  test('a body naming another thread, message or brain cannot redirect a path-addressed write', async () => {
    const seen: unknown[] = [];
    const record = (name: string) => async (_context: unknown, command: unknown) => {
      seen.push([name, command]);
      return { ok: false as const, reason: 'thread-not-found' as const };
    };
    const { handler, applyOperation } = fixture(true, {
      update: record('update'),
      editMessage: record('edit'),
    });
    const send = (method: string, path: string, body: Record<string, unknown>) =>
      handler(
        new Request(`${ORIGIN}/v1/brains/local/comments/${path}`, {
          method,
          headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
          body: JSON.stringify({ brainId: 'another', threadId: 'thread-2', ...body }),
        }),
      );
    const answers = [
      await send('POST', 'thread-1/messages', {
        body: 'A reply.',
        idempotencyKey: crypto.randomUUID(),
      }),
      await send('PATCH', 'thread-1', { status: 'resolved' }),
      await send('PATCH', 'thread-1/messages/message-1', {
        messageId: 'message-2',
        body: 'Edited',
      }),
    ];
    expect(answers.map((answer) => answer.status)).toEqual([201, 404, 404]);
    expect(applyOperation.mock.calls.map((call) => call[1])).toEqual([
      expect.objectContaining({ kind: 'reply', threadId: 'thread-1' }),
    ]);
    expect(seen).toEqual([
      ['update', { threadId: 'thread-1', status: 'resolved' }],
      ['edit', { threadId: 'thread-1', messageId: 'message-1', body: 'Edited' }],
    ]);
  });

  test('refuses a brain mismatch and malformed cursor', async () => {
    const { client, handler } = fixture(true, {
      list: async (_context, { cursor }) =>
        cursor === undefined
          ? { ok: true, threads: [], nextCursor: null }
          : { ok: false, reason: 'invalid-cursor' },
    });
    await expect(client.brains.comments.list({ brainId: 'another' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(
      client.brains.comments.list({ brainId: 'local', cursor: 'invalid' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    const raw = await handler(
      new Request(`${ORIGIN}/v1/brains/another/comments`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    expect(raw.status).toBe(404);
    expect(raw.headers.get('cache-control')).toBe('no-store');
    expect(await raw.json()).toMatchObject({ code: 'NOT_FOUND' });
  });

  test.each(failureReasons)(
    'declares a %s provider failure by its status, code and message',
    async (reason) => {
      const { failure, status, code, message, data, recordedCause, writesOnly, authorOnly } =
        providerFailures[reason];
      const { handler } = fixture(true, failingProviders(failure));
      const response = await handler(
        authorOnly
          ? new Request(`${ORIGIN}/v1/brains/local/comments/thread-1`, {
              headers: { 'openknowledge-connection-type': 'cli' },
              method: 'DELETE',
            })
          : writesOnly
            ? new Request(`${ORIGIN}/v1/brains/local/comments`, {
                method: 'POST',
                headers: {
                  'openknowledge-connection-type': 'cli',
                  'content-type': 'application/json',
                },
                body: JSON.stringify({
                  documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73',
                  target: { kind: 'document' },
                  visibility: 'shared',
                  body: 'A comment',
                  idempotencyKey: crypto.randomUUID(),
                }),
              })
            : new Request(`${ORIGIN}/v1/brains/local/comments`, {
                headers: { 'openknowledge-connection-type': 'cli' },
              }),
      );
      const body = await response.text();
      expect({ status: response.status, body: JSON.parse(body) }).toEqual({
        status,
        body: { code, message, ...(data === undefined ? {} : { data }) },
      });
      expect(body).not.toContain('SENTINEL');
      expect(logged).toEqual(
        recordedCause === undefined
          ? []
          : [
              {
                level: 'error',
                data: {
                  procedure: authorOnly
                    ? 'brains.comments.delete'
                    : writesOnly
                      ? 'brains.comments.create'
                      : 'brains.comments.list',
                  code,
                  status,
                  requestId: expect.any(String),
                  cause: recordedCause,
                },
              },
            ],
      );
      expect(JSON.stringify(logged)).not.toContain('SENTINEL');
    },
  );

  test.each([
    {
      reason: 'stored-state-invalid' as const,
      cause: (() => {
        const parsed = z.object({ id: z.string() }).safeParse({ id: 7 });
        if (parsed.success) throw new Error('the stored state parsed');
        return parsed.error;
      })(),
      name: 'ZodError',
      status: 503,
      code: 'STORAGE_ERROR',
    },
    {
      reason: 'authority-unavailable' as const,
      cause: new TypeError(SENTINEL),
      name: 'TypeError',
      status: 503,
      code: 'SERVICE_UNAVAILABLE',
    },
    {
      reason: 'authority-unavailable' as const,
      cause: Object.assign(new Error(SENTINEL), { name: `Unbounded ${SENTINEL} name` }),
      name: 'Error',
      status: 503,
      code: 'SERVICE_UNAVAILABLE',
    },
  ])(
    'names the $name a $reason provider failure wraps in its failure record',
    async ({ reason, cause, name, status, code }) => {
      const { handler } = fixture(
        true,
        failingProviders({ ok: false, reason, cause } as CommentsProviderFailure),
      );
      const response = await handler(
        new Request(`${ORIGIN}/v1/brains/local/comments`, {
          headers: { 'openknowledge-connection-type': 'cli' },
        }),
      );
      expect(response.status).toBe(status);
      await response.body?.cancel();
      expect(logged).toEqual([
        {
          level: 'error',
          data: {
            procedure: 'brains.comments.list',
            code,
            status,
            requestId: expect.any(String),
            cause: { name },
          },
        },
      ]);
      expect(JSON.stringify(logged)).not.toContain('SENTINEL');
    },
  );

  test.each(failureReasons)(
    'answers a %s provider failure the same way on every comment procedure',
    async (reason) => {
      const { failure, status, code, message, writesOnly, authorOnly, procedures } =
        providerFailures[reason];
      const { handler } = fixture(true, failingProviders(failure));
      const answered: number[] = [];
      const authorOnlyWrites = new Set(['delete', 'messages.update', 'messages.delete']);
      const reads = new Set(['list', 'get', 'messages.get']);
      const client = createPublicApiClient({
        connection: { connectionType: 'cli' },
        validation: 'full',
        origin: ORIGIN,
        fetch: async (url, init) => {
          const response = await handler(new Request(url, asCli(init)));
          answered.push(response.status);
          return response;
        },
      });
      expect(Object.keys(commentCalls).sort()).toEqual(
        listPublicApiProcedures(publicApiContract)
          .filter(({ path }) => path[0] === 'brains' && path[1] === 'comments')
          .map(({ path }) => path.slice(2).join('.'))
          .sort(),
      );
      for (const [procedure, call] of Object.entries(commentCalls)) {
        if (writesOnly && reads.has(procedure)) continue;
        if (authorOnly && !authorOnlyWrites.has(procedure)) continue;
        if (procedures !== undefined && !procedures.includes(procedure)) continue;
        answered.length = 0;
        const rejection = await call(client.brains.comments).then(
          () => undefined,
          (error: unknown) => error,
        );
        expect({ procedure, answered, error: wireError(rejection) }).toEqual({
          procedure,
          answered: [status],
          error: { code, defined: true, message },
        });
      }
    },
  );

  test('sends the NOT_AUTHOR refusal each author-only comment write declares', async () => {
    const { handler } = fixture(true, failingProviders(providerFailures['not-author'].failure));
    const sent: unknown[] = [];
    const client = createPublicApiClient({
      connection: { connectionType: 'cli' },
      validation: 'full',
      origin: ORIGIN,
      fetch: async (url, init) => {
        const response = await handler(new Request(url, asCli(init)));
        const { code, data } = (await response.clone().json()) as { code: string; data?: unknown };
        sent.push({ code, data });
        return response;
      },
    });
    const procedures = listPublicApiProcedures(publicApiContract).filter(
      ({ path, meta }) =>
        path[0] === 'brains' &&
        path[1] === 'comments' &&
        meta.permission.requires?.kind === 'action' &&
        meta.permission.requires.resource === 'document' &&
        meta.permission.requires.authorOnly !== undefined,
    );
    expect(procedures.map(({ path }) => path.slice(2).join('.')).sort()).toEqual([
      'delete',
      'messages.delete',
      'messages.update',
    ]);
    const verdicts = [];
    for (const { path, procedure } of procedures) {
      const name = path.slice(2).join('.') as keyof typeof commentCalls;
      sent.length = 0;
      await commentCalls[name](client.brains.comments).catch(() => undefined);
      verdicts.push({
        procedure: name,
        sent: [...sent],
        conforms: Object.hasOwn(procedure['~orpc'].errorMap, 'NOT_AUTHOR'),
      });
    }
    expect(verdicts).toEqual(
      procedures.map(({ path }) => ({
        procedure: path.slice(2).join('.'),
        sent: [{ code: 'NOT_AUTHOR', data: undefined }],
        conforms: true,
      })),
    );
  });

  test('answers a comment service this host does not serve without retry guidance, and an unavailable authority with it', async () => {
    const unserved = fixture(true, { applyOperation: undefined });
    const unavailable = fixture(
      true,
      failingProviders(providerFailures['authority-unavailable'].failure),
    );
    const answers: unknown[] = [];
    const comments = ({ handler }: ReturnType<typeof fixture>) =>
      createPublicApiClient({
        connection: { connectionType: 'cli' },
        validation: 'full',
        origin: ORIGIN,
        fetch: async (url, init) => {
          const response = await handler(new Request(url, asCli(init)));
          const body = (await response.clone().json()) as { message?: unknown };
          answers.push([response.status, body.message, response.headers.get('retry-after')]);
          return response;
        },
      }).brains.comments;
    const calls: [ReturnType<typeof fixture>, keyof typeof commentCalls][] = [
      [unserved, 'create'],
      [unserved, 'messages.create'],
      [unavailable, 'list'],
    ];
    const settled = [];
    for (const [host, procedure] of calls)
      settled.push(
        await commentCalls[procedure](comments(host)).then(
          () => 'resolved',
          () => 'rejected',
        ),
      );
    expect(settled).toEqual(calls.map(() => 'rejected'));
    expect(answers).toEqual([
      [503, 'Comment operations unavailable', null],
      [503, 'Comment operations unavailable', null],
      [503, 'Comment authority unavailable', '2'],
    ]);
  });

  test('marks a successful read as not cacheable', async () => {
    const { handler } = fixture();
    const response = await handler(
      new Request(`${ORIGIN}/v1/brains/local/comments`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });

  test('masks a provider fault and logs only bounded fields', async () => {
    const { handler } = fixture(true, {
      list: async () => {
        throw new Error(SENTINEL);
      },
    });
    const response = await handler(
      new Request(`${ORIGIN}/v1/brains/local/comments`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    const body = await response.text();
    expect(response.status).toBe(500);
    const answered = JSON.parse(body);
    expect(answered).toEqual({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'Internal Server Error',
      data: {
        type: 'urn:openknowledge:error:internal',
      },
    });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(body).not.toContain('SENTINEL');
    for (const [, value] of response.headers) expect(value).not.toContain('SENTINEL');
    expect(logged).toEqual([
      {
        level: 'error',
        data: {
          procedure: 'brains.comments.list',
          code: 'INTERNAL_SERVER_ERROR',
          status: 500,
          requestId: response.headers.get('x-request-id'),
          cause: { name: 'Error', stack: expect.any(String) },
        },
      },
    ]);
  });

  test('does not start a write when the client leaves during authorization', async () => {
    const authorizing = Promise.withResolvers<void>();
    const granted = Promise.withResolvers<BrainPublicAuthorization>();
    const applyOperation = vi.fn<NonNullable<CommentsApiProviders['applyOperation']>>();
    const { handler } = fixture(true, { applyOperation }, () => {
      authorizing.resolve();
      return granted.promise;
    });
    const client = new AbortController();
    const pending = handler(
      new Request(`${ORIGIN}/v1/brains/local/comments`, {
        method: 'POST',
        headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
        body: JSON.stringify({
          documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73',
          target: { kind: 'document' },
          visibility: 'shared',
          body: 'Never written',
          idempotencyKey: crypto.randomUUID(),
        }),
        signal: client.signal,
      }),
    );
    await authorizing.promise;
    client.abort();
    granted.resolve(resolved);
    expect((await pending).status).toBe(499);
    expect(applyOperation).not.toHaveBeenCalled();
  });

  test('does not reach the provider after the client has gone', async () => {
    const list = vi.fn<CommentsApiProviders['list']>();
    const { handler } = fixture(true, { list });
    const response = await handler(
      new Request(`${ORIGIN}/v1/brains/local/comments`, {
        headers: { 'openknowledge-connection-type': 'cli' },
        signal: AbortSignal.abort(),
      }),
    );
    expect(response.status).toBe(499);
    expect(list).not.toHaveBeenCalled();
    expect(logged).toEqual([
      {
        level: 'info',
        data: {
          procedure: 'brains.comments.list',
          code: 'CLIENT_CLOSED_REQUEST',
          status: 499,
          requestId: expect.any(String),
          cause: { name: 'AbortError' },
        },
      },
    ]);
  });
});

describe('agent attribution and document paths on comment writes', () => {
  const signedIn: BrainPublicAuthorization = {
    ...resolved,
    principal: { id: 'principal-1', displayName: 'Pat', source: 'test' },
    client: { id: 'cli-client' },
  } as BrainPublicAuthorization;
  const registry: BrainCommentsPublicApiOptions['registry'] = {
    resolvePath: (path) =>
      path === 'notes/plan.md'
        ? {
            ok: true,
            id: 'doc_01m7p56r9wf3jtg6dpvx1etd73',
            path: storedDocumentPath('notes/plan.md'),
          }
        : { ok: false, reason: 'not-found' },
    pathForId: (id) =>
      id === 'doc_01m7p56r9wf3jtg6dpvx1etd73' ? storedDocumentPath('notes/plan.md') : undefined,
  };
  const documents: BrainCommentsPublicApiOptions['documents'] = {
    readDoc: async () => ({
      ok: true,
      content: 'The billing policy is here.',
      docExt: '.md',
      lifecycle: null,
    }),
  };
  const post = (
    handler: (request: Request) => Promise<Response>,
    body: Record<string, unknown>,
    agentName?: string,
  ) =>
    handler(
      new Request(`${ORIGIN}/v1/brains/local/comments`, {
        method: 'POST',
        headers: {
          'openknowledge-connection-type': 'cli',
          'content-type': 'application/json',
          ...(agentName === undefined
            ? {}
            : { 'openknowledge-session-name': agentName, 'openknowledge-session-id': 'conn-1' }),
        },
        body: JSON.stringify({
          visibility: 'shared',
          body: 'A note',
          idempotencyKey: crypto.randomUUID(),
          ...body,
        }),
      }),
    );

  test('an agent-attributed create is written for the person with the agent’s session, and must quote a passage once', async () => {
    const { handler, applyOperation } = fixture(
      true,
      {},
      async () => signedIn,
      registry,
      documents,
    );
    const answers = [
      await post(
        handler,
        { documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73', target: { kind: 'text' } },
        'claude',
      ),
      await post(
        handler,
        {
          documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73',
          target: { kind: 'text', quote: 'refund policy' },
        },
        'claude',
      ),
      await post(
        handler,
        { path: 'notes/plan.md', target: { kind: 'text', quote: 'billing policy' } },
        'claude',
      ),
    ];
    expect(answers.map((answer) => answer.status)).toEqual([400, 400, 201]);
    expect(applyOperation).toHaveBeenCalledOnce();
    expect(applyOperation.mock.calls[0]?.[0]).toMatchObject({
      actor: { id: 'principal-1' },
      writer: {
        principalId: 'principal-1',
        clientId: 'cli-client',
        connectionType: 'cli',
        sessionId: 'conn-1',
        sessionName: 'claude',
      },
    });
    expect(applyOperation.mock.calls[0]?.[1]).toMatchObject({
      kind: 'create',
      payload: { documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73' },
    });
  });

  test.for([
    {
      field: 'quote',
      target: { kind: 'text', quote: 'x'.repeat(COMMENT_QUOTE_MAX_LENGTH + 1) },
      body: 'A note',
    },
    {
      field: 'prefix',
      target: {
        kind: 'text',
        quote: 'billing policy',
        prefix: 'x'.repeat(COMMENT_CONTEXT_MAX_LENGTH + 1),
      },
      body: 'A note',
    },
    {
      field: 'suffix',
      target: {
        kind: 'text',
        quote: 'billing policy',
        suffix: 'x'.repeat(COMMENT_CONTEXT_MAX_LENGTH + 1),
      },
      body: 'A note',
    },
    {
      field: 'body',
      target: { kind: 'text', quote: 'billing policy' },
      body: 'x'.repeat(COMMENT_BODY_MAX_LENGTH + 1),
    },
  ])(
    'an agent create whose $field is longer than a comment accepts is refused as invalid without reading the document',
    async ({ target, body }) => {
      const readDoc = vi.fn(documents.readDoc);
      const { handler, applyOperation } = fixture(true, {}, async () => signedIn, registry, {
        readDoc,
      });
      const answer = await post(
        handler,
        { documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73', target, body },
        'claude',
      );
      expect({ status: answer.status, body: await answer.json() }).toMatchObject({
        status: 400,
        body: { code: 'BAD_REQUEST' },
      });
      expect(readDoc).not.toHaveBeenCalled();
      expect(applyOperation).not.toHaveBeenCalled();
    },
  );

  const send = (
    handler: (request: Request) => Promise<Response>,
    method: 'POST' | 'PATCH',
    path: string,
    body: Record<string, unknown>,
  ) =>
    handler(
      new Request(`${ORIGIN}/v1/brains/local/comments/${path}`, {
        method,
        headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    );

  test.for([
    {
      write: 'a reply',
      method: 'POST',
      path: 'thread-3/messages',
      extra: { idempotencyKey: crypto.randomUUID() },
    },
    { write: 'an edit', method: 'PATCH', path: 'thread-3/messages/message-1', extra: {} },
  ] as const)(
    '$write whose body is longer than a comment accepts is refused as invalid and stores nothing',
    async ({ method, path, extra }) => {
      const editMessage = vi.fn<CommentsApiProviders['editMessage']>(async (_context, command) => ({
        ok: true,
        thread: {
          ...stored(3),
          messages: [storedMessage('thread-3', 'message-1', command.body)],
        },
      }));
      const { handler, applyOperation } = fixture(true, { editMessage }, async () => signedIn);
      const answer = await send(handler, method, path, {
        body: 'x'.repeat(COMMENT_BODY_MAX_LENGTH + 1),
        ...extra,
      });
      expect({ status: answer.status, body: await answer.json() }).toMatchObject({
        status: 400,
        body: { code: 'BAD_REQUEST' },
      });
      expect(applyOperation).not.toHaveBeenCalled();
      expect(editMessage).not.toHaveBeenCalled();
    },
  );

  test('a create, reply and edit exactly at every comment text limit are written', async () => {
    const editMessage = vi.fn<CommentsApiProviders['editMessage']>(async (_context, command) => ({
      ok: true,
      thread: { ...stored(3), messages: [storedMessage('thread-3', 'message-1', command.body)] },
    }));
    const { handler, applyOperation } = fixture(
      true,
      { editMessage },
      async () => signedIn,
      registry,
      documents,
    );
    const body = 'x'.repeat(COMMENT_BODY_MAX_LENGTH);
    const target = {
      kind: 'text',
      quote: 'q'.repeat(COMMENT_QUOTE_MAX_LENGTH),
      prefix: 'p'.repeat(COMMENT_CONTEXT_MAX_LENGTH),
      suffix: 's'.repeat(COMMENT_CONTEXT_MAX_LENGTH),
    };
    const answers = [
      await post(handler, { documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73', target, body }),
      await send(handler, 'POST', 'thread-3/messages', {
        body,
        idempotencyKey: crypto.randomUUID(),
      }),
      await send(handler, 'PATCH', 'thread-3/messages/message-1', { body }),
    ];
    expect(answers.map((answer) => answer.status)).toEqual([201, 201, 200]);
    expect(applyOperation.mock.calls.map((call) => call[1])).toEqual([
      expect.objectContaining({
        kind: 'create',
        payload: expect.objectContaining({ body, target }),
      }),
      expect.objectContaining({ kind: 'reply', payload: { body } }),
    ]);
    expect(editMessage.mock.calls[0]?.[1]).toMatchObject({ body });
  });

  test('a stored message longer than a new comment may be still reads back in full', async () => {
    const body = 'x'.repeat(COMMENT_BODY_MAX_LENGTH * 2);
    const { client } = fixture(true, {
      read: async () => ({
        ok: true,
        thread: { ...stored(3), messages: [storedMessage('thread-3', 'message-1', body)] },
      }),
    });
    const ref = { brainId: 'local', threadId: 'thread-3' };
    const thread = await client.brains.comments.get(ref);
    const message = await client.brains.comments.messages.get({ ...ref, messageId: 'message-1' });
    expect([thread.messages[0]?.body, message.body]).toEqual([body, body]);
  });

  test('a hosted connector without a session name is still an agent and must quote a passage', async () => {
    const hosted = {
      ...signedIn,
      client: { id: 'claude-code-client', via: 'cloud_mcp' },
    } as BrainPublicAuthorization;
    const { handler, applyOperation } = fixture(true, {}, async () => hosted, registry, documents);
    const unquoted = await post(handler, {
      documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73',
      target: { kind: 'text' },
    });
    expect(unquoted.status).toBe(400);
    expect(applyOperation).not.toHaveBeenCalled();
  });

  test('an agent retrying a create that already committed gets the thread even if its passage changed since', async () => {
    const idempotencyKey = '0d9923ab-c739-4e1b-9f19-ddd2a2a3b21e';
    const storedId = resourceIdFromUuid('commentThread', idempotencyKey);
    const read = vi.fn<CommentsApiProviders['read']>(async (_context, { threadId }) =>
      threadId === storedId
        ? {
            ok: true,
            thread: { ...stored(1), id: storedId, documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73' },
          }
        : { ok: false, reason: 'thread-not-found' },
    );
    const { handler, applyOperation } = fixture(
      true,
      { read },
      async () => signedIn,
      registry,
      documents,
    );
    const retried = await post(
      handler,
      {
        documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73',
        target: { kind: 'text', quote: 'a passage that is gone' },
        idempotencyKey,
      },
      'claude',
    );

    expect(retried.status).toBe(201);
    expect(applyOperation).toHaveBeenCalledOnce();
  });

  test('a call without an agent name posts as the person and may leave a text target unquoted', async () => {
    const { handler, applyOperation } = fixture(
      true,
      {},
      async () => signedIn,
      registry,
      documents,
    );
    expect(
      (
        await post(handler, {
          documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73',
          target: { kind: 'text' },
        })
      ).status,
    ).toBe(201);
    expect(applyOperation.mock.calls[0]?.[0]).not.toHaveProperty('agent');
  });

  test.for([
    { field: 'key', target: { kind: 'property', key: 'k'.repeat(1_001), path: [] } },
    {
      field: 'path length',
      target: { kind: 'property', key: 'owners', path: Array.from({ length: 33 }, () => 0) },
    },
    {
      field: 'path key',
      target: { kind: 'property', key: 'owners', path: ['p'.repeat(1_001)] },
    },
  ])(
    'a create whose property target $field is over its limit is refused as invalid and stores nothing',
    async ({ target }) => {
      const { handler, applyOperation } = fixture(
        true,
        {},
        async () => signedIn,
        registry,
        documents,
      );
      const answer = await post(handler, { documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73', target });
      expect({ status: answer.status, body: await answer.json() }).toMatchObject({
        status: 400,
        body: { code: 'BAD_REQUEST' },
      });
      expect(applyOperation).not.toHaveBeenCalled();
    },
  );

  test('a create whose property target is exactly at every limit is written', async () => {
    const { handler, applyOperation } = fixture(
      true,
      {},
      async () => signedIn,
      registry,
      documents,
    );
    const target = {
      kind: 'property',
      key: 'k'.repeat(1_000),
      path: Array.from({ length: 32 }, (_, index) => `${index}`.padEnd(1_000, 'p')),
    };
    const answer = await post(handler, { documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73', target });
    expect(answer.status).toBe(201);
    expect(applyOperation.mock.calls[0]?.[1]).toMatchObject({
      kind: 'create',
      payload: { target },
    });
  });

  test('a stored property thread whose key is longer than a new comment may use still reads back', async () => {
    const target = { kind: 'property' as const, key: 'k'.repeat(5_000), path: ['p'.repeat(5_000)] };
    const { client } = fixture(true, {
      read: async () => ({ ok: true, thread: { ...stored(1), target } }),
    });
    const thread = await client.brains.comments.get({ brainId: 'local', threadId: 'thread-1' });
    expect(thread.target).toEqual(target);
  });

  test('lists and creates by path, and refuses both or neither of documentId and path', async () => {
    const list = vi.fn<CommentsApiProviders['list']>(async () => ({
      ok: true,
      threads: [],
      nextCursor: null,
    }));
    const { client, handler } = fixture(true, { list }, undefined, registry, documents);
    await client.brains.comments.list({ brainId: 'local', path: 'notes/plan.md' });
    expect(list).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73' }),
    );
    const both = await post(handler, {
      documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73',
      path: 'notes/plan.md',
      passage: null,
      target: { kind: 'document' },
    });
    const neither = await post(handler, { target: { kind: 'document' } });
    expect([both.status, neither.status]).toEqual([400, 400]);
  });
});

describe('the capacity notice on comment calls', () => {
  const LIMIT = 1_000_000;
  const capacityAt = (state: BrainCapacityState, bytes: number): BrainCapacityReader => ({
    snapshot: () => ({ bytes, limitBytes: LIMIT, ratio: bytes / LIMIT, state, sampledAt: 0 }),
  });
  const create = (handler: ReturnType<typeof fixture>['handler']) =>
    handler(
      new Request(`${ORIGIN}/v1/brains/local/comments`, {
        method: 'POST',
        headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
        body: JSON.stringify({
          documentId: 'doc_01m7p56r9wf3jtg6dpvx1etd73',
          target: { kind: 'document' },
          visibility: 'shared',
          body: 'A comment',
          idempotencyKey: crypto.randomUUID(),
        }),
      }),
    );
  const withCapacity = (
    capacity: BrainCapacityReader,
    overrides: Partial<CommentsApiProviders> = {},
  ) => fixture(true, overrides, undefined, undefined, undefined, capacity);

  test('a write while the brain is near_full carries the notice, and a read does not', async () => {
    const { handler } = withCapacity(capacityAt('critical', 860_000));
    const written = await (await create(handler)).json();
    const read = await (
      await handler(
        new Request(`${ORIGIN}/v1/brains/local/comments`, {
          headers: { 'openknowledge-connection-type': 'cli' },
        }),
      )
    ).json();
    expect(written.warnings).toStrictEqual([
      {
        code: 'capacity_near_full',
        detail:
          'This brain is 90% full. Ask the user to free space by deleting pages and emptying the trash in the app, or move new work to another brain. It uses 860000 bytes; writes stop at 950000 bytes, and this warning clears once it uses less than 820000 bytes.',
      },
    ]);
    expect(read).not.toHaveProperty('warnings');
    expect(written).not.toHaveProperty('capacityWarning');
    expect(written).not.toHaveProperty('capacity');
  });

  test('a write while the brain is full carries capacity_full with its figures', async () => {
    const { handler } = withCapacity(capacityAt('exhausted', 960_000));
    const written = await (await create(handler)).json();
    expect(written.warnings).toStrictEqual([
      {
        code: 'capacity_full',
        detail:
          'This brain is full. Ask the user to free space by deleting pages and emptying the trash in the app, or create a new brain. It uses 960000 bytes; writes stop at 950000 bytes, and this warning clears once it uses less than 920000 bytes.',
      },
    ]);
  });

  test('a read does not measure the brain, and a write does', async () => {
    let measured = 0;
    const { handler } = withCapacity({
      snapshot: () => {
        measured += 1;
        return capacityAt('critical', 860_000).snapshot();
      },
    });
    const read = await handler(
      new Request(`${ORIGIN}/v1/brains/local/comments`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      }),
    );
    expect({ status: read.status, measured }).toStrictEqual({ status: 200, measured: 0 });
    const written = await create(handler);
    expect(written.status).toBe(201);
    expect(measured).toBeGreaterThan(0);
  });

  test('a write while the brain is below near_full has no warnings', async () => {
    const { handler } = withCapacity(capacityAt('warn', 800_000));
    const response = await create(handler);
    expect(response.status).toBe(201);
    expect(await response.json()).not.toHaveProperty('warnings');
  });

  test('a STORAGE_FULL refusal while the brain is full carries the figures', async () => {
    const { handler } = withCapacity(
      capacityAt('exhausted', 960_000),
      failingProviders(providerFailures['project-storage-full'].failure),
    );
    const response = await create(handler);
    const body = await response.text();
    expect({ status: response.status, body: JSON.parse(body) }).toStrictEqual({
      status: 507,
      body: {
        code: 'STORAGE_FULL',
        message: BRAIN_FULL_MESSAGE,
        data: {
          committed: false,
          capacity: {
            state: 'full',
            usedBytes: 960_000,
            stopBytes: 950_000,
            resumeBelowBytes: 920_000,
            message: BRAIN_FULL_MESSAGE,
          },
        },
      },
    });
    expect(body).not.toContain('support@openknowledge.com');
  });

  const documentScoped = async (): Promise<BrainPublicAuthorization> => ({
    ...resolved,
    resourceAccess: {
      scope: 'documents',
      grantedDocumentIds: everyDocumentGranted,
      documentAccess: {
        assertRequestCurrent() {},
        requireDocument: async (documentId: string) => ({ documentId, assertCurrent() {} }),
      },
    },
  });

  test('a document-scoped write while the brain is near_full has no warnings', async () => {
    const { handler } = fixture(
      true,
      {},
      documentScoped,
      undefined,
      undefined,
      capacityAt('critical', 860_000),
    );
    const response = await create(handler);
    expect(response.status).toBe(201);
    expect(await response.json()).not.toHaveProperty('warnings');
  });

  test('a document-scoped STORAGE_FULL refusal carries no figures', async () => {
    const { handler } = fixture(
      true,
      failingProviders(providerFailures['project-storage-full'].failure),
      documentScoped,
      undefined,
      undefined,
      capacityAt('exhausted', 960_000),
    );
    const response = await create(handler);
    expect({ status: response.status, body: await response.json() }).toStrictEqual({
      status: 507,
      body: {
        code: 'STORAGE_FULL',
        message: BRAIN_FULL_MESSAGE,
        data: {
          committed: false,
        },
      },
    });
  });

  test('a STORAGE_FULL refusal read below full carries no figures', async () => {
    const { handler } = withCapacity(
      capacityAt('critical', 860_000),
      failingProviders(providerFailures['project-storage-full'].failure),
    );
    const response = await create(handler);
    expect({ status: response.status, body: await response.json() }).toStrictEqual({
      status: 507,
      body: {
        code: 'STORAGE_FULL',
        message: BRAIN_FULL_MESSAGE,
        data: {
          committed: false,
        },
      },
    });
  });
});

describe('not-found answers for callers without brain access', () => {
  test('a caller without brain access hears a missing document is a missing brain, and a member hears it is a missing document', async () => {
    const documentAccess = {
      assertRequestCurrent() {},
      requireDocument: async (documentId: string) => ({ documentId, assertCurrent() {} }),
    };
    const guest = async (): Promise<BrainPublicAuthorization> => ({
      ...resolved,
      resourceAccess: {
        scope: 'documents',
        grantedDocumentIds: everyDocumentGranted,
        documentAccess,
      },
    });
    const listMissing = async (gate: () => Promise<BrainPublicAuthorization>) => {
      const response = await fixture(true, {}, gate).handler(
        new Request(`${ORIGIN}/v1/brains/local/comments?path=missing.md`, asCli({})),
      );
      return { status: response.status, body: await response.text() };
    };
    const missingBrain = {
      status: 404,
      body: JSON.stringify({
        code: 'NOT_FOUND',
        message: 'Project not found',
        data: { resource: 'brain', type: 'urn:openknowledge:error:unknown-brain' },
      }),
    };
    expect(await listMissing(guest)).toEqual(missingBrain);
    const memberThroughProject = async (): Promise<BrainPublicAuthorization> => ({
      outcome: 'resolved',
      context: {
        ...resolved.context,
        actionAccess: { require: async () => ({ assertCurrent() {} }) },
      },
      resourceAccess: { scope: 'project', documentAccess },
    });
    expect(await listMissing(memberThroughProject)).toEqual({
      status: 404,
      body: JSON.stringify({
        code: 'NOT_FOUND',
        message: 'Comment resource not found',
        data: { resource: 'document', type: 'urn:openknowledge:error:document-not-found' },
      }),
    });
  });

  test('a file guest hears a missing thread is a missing brain, and a missing reply in a thread it opened is a missing reply', async () => {
    const guest = async (): Promise<BrainPublicAuthorization> => ({
      ...resolved,
      resourceAccess: {
        scope: 'documents',
        grantedDocumentIds: everyDocumentGranted,
        documentAccess: {
          assertRequestCurrent() {},
          requireDocument: async (documentId: string) => ({ documentId, assertCurrent() {} }),
        },
      },
    });
    const ask = async (overrides: Partial<CommentsApiProviders>, path: string) => {
      const response = await fixture(true, overrides, guest).handler(
        new Request(`${ORIGIN}/v1/brains/local/comments/${path}`, asCli({})),
      );
      return { status: response.status, body: await response.text() };
    };
    expect(await ask({}, 'thread-9')).toEqual({
      status: 404,
      body: JSON.stringify({
        code: 'NOT_FOUND',
        message: 'Project not found',
        data: { resource: 'brain', type: 'urn:openknowledge:error:unknown-brain' },
      }),
    });
    expect(
      await ask(
        { read: async () => ({ ok: true, thread: stored(3) }) },
        'thread-3/messages/message-9',
      ),
    ).toEqual({
      status: 404,
      body: JSON.stringify({
        code: 'NOT_FOUND',
        message: 'Comment resource not found',
        data: { resource: 'message', type: 'urn:openknowledge:error:comment-message-not-found' },
      }),
    });
  });
});
