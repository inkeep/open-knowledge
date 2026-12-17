import {
  BROWSER_SESSION_CLIENT_ID,
  CLI_CLIENT_ID,
  DESKTOP_CLIENT_ID,
} from '@inkeep/openknowledge-core/cloud-constants';
import type {
  CommentsService,
  CommentThreadOutcome,
  CommentThreadStatusOutcome,
  CommentWriter,
  StoredCommentThread,
} from '@inkeep/openknowledge-core/comments-api';
import { BrainActionDeniedError } from '@inkeep/openknowledge-core/public-api';
import { resourceIdFromUuid } from '@inkeep/openknowledge-core/resource-ids';
import { describe, expect, test, vi } from 'vitest';
import type { BrainActionAuthority, BrainPermissionAccess } from '../brain-action-authority.ts';
import { everyDocumentGranted } from '../document-grants.test-helper.ts';
import { declaredActionAccess, ENTRY_ACTIONS } from '../entry-actions.ts';
import { setRuntimeLoggerFactory } from '../runtime-logger.ts';
import type { DocumentPermissionOutcome } from './authorization.ts';
import {
  createAuthorizedCommentsProviders,
  createCommentAuthorityContext,
  requireCommentAuthority,
} from './authorization.ts';
import type { CommentMentionScope, CommentsAuthorityContext } from './providers.ts';
import { agentCommentAuthorId } from './providers.ts';

const commentLease = (permissions: BrainPermissionAccess) =>
  declaredActionAccess(permissions, ENTRY_ACTIONS.comments);

const context: CommentsAuthorityContext = {
  workspaceId: 'workspace-1',
  actor: { kind: 'principal', id: 'principal-me' },
};

function personCredit(userId: string) {
  return { createdBy: { id: userId, name: '', image: null, email: '' }, actor: null };
}

function thread(
  threadId: string,
  docId: string,
  visibility: StoredCommentThread['visibility'],
  createdBy = 'principal-other',
): StoredCommentThread {
  return {
    id: threadId,
    documentId: docId,
    path: `${docId}.md`,
    target: { kind: 'text' },
    visibility,
    createdBy,
    credit: personCredit(createdBy),
    status: 'open',
    createdAt: new Date(1).toISOString(),
    updatedAt: null,
    messages: [
      {
        id: `message-${threadId}`,
        threadId,
        createdBy,
        credit: personCredit(createdBy),
        body: threadId,
        resolvedDocuments: [],
        resolvedMentions: [],
        createdAt: new Date(1).toISOString(),
        updatedAt: null,
      },
    ],
  };
}

function unusedThreadOperation(): Promise<CommentThreadOutcome> {
  return Promise.resolve({ ok: false, reason: 'thread-not-found' });
}

function unusedStatusOperation(): Promise<CommentThreadStatusOutcome> {
  return Promise.resolve({ ok: false, reason: 'thread-not-found' });
}

function storeWith(threads: readonly StoredCommentThread[]): CommentsService & {
  withActionAuthority(
    authority: BrainActionAuthority | undefined,
    scope: CommentMentionScope,
    writer?: CommentWriter,
  ): CommentsService;
} {
  return {
    withActionAuthority() {
      return this;
    },
    create: vi.fn(unusedThreadOperation),
    list: vi.fn(async () => ({ ok: true, threads })),
    async countByDocument({ viewer, documentId, status }) {
      const visible = threads.filter(
        (candidate) =>
          (candidate.visibility === 'shared' || candidate.createdBy === viewer) &&
          (status === undefined || candidate.status === status) &&
          (documentId === undefined || candidate.documentId === documentId),
      );
      const grouped = Map.groupBy(visible, (candidate) => candidate.documentId);
      const counts = Array.from(grouped, ([docId, group]) => ({
        docId,
        open: group.filter((candidate) => candidate.status === 'open').length,
        resolved: group.filter((candidate) => candidate.status === 'resolved').length,
      }));
      return { ok: true, counts };
    },
    read: vi.fn(unusedThreadOperation),
    reply: vi.fn(unusedThreadOperation),
    editMessage: vi.fn(unusedThreadOperation),
    deleteMessage: vi.fn(unusedThreadOperation),
    resolve: vi.fn(unusedStatusOperation),
    reopen: vi.fn(unusedStatusOperation),
    deleteThread: vi.fn(async () => ({ ok: false, reason: 'thread-not-found' })),
  };
}

describe('authorized brain comment lists', () => {
  test('filters inaccessible documents and private threads owned by another principal', async () => {
    const shared = thread('shared', 'doc-readable', 'shared');
    const ownPrivate = thread('own-private', 'doc-readable', 'private', context.actor.id);
    const foreignPrivate = thread('foreign-private', 'doc-readable', 'private');
    const inaccessible = thread('inaccessible', 'doc-hidden', 'shared');
    const resolve = vi.fn(
      async (
        _context: CommentsAuthorityContext,
        docId: string,
      ): Promise<DocumentPermissionOutcome> =>
        docId === 'doc-readable' ? { outcome: 'view' } : { outcome: 'none' },
    );
    const providers = createAuthorizedCommentsProviders({
      store: storeWith([shared, ownPrivate, foreignPrivate, inaccessible]),
      documents: { resolve },
    });

    const result = await providers.list(context, {});

    expect(result).toEqual({ ok: true, threads: [shared, ownPrivate], nextCursor: null });
    expect(resolve).toHaveBeenCalledTimes(2);
  });

  test('fails closed when permission lookup is unavailable for any returned document', async () => {
    const shared = thread('shared', 'doc-readable', 'shared');
    const down = thread('down', 'doc-down', 'shared');
    const unavailable = new Error('permission service unavailable');
    const providers = createAuthorizedCommentsProviders({
      store: storeWith([shared, down]),
      documents: {
        resolve: (_context, docId) =>
          docId === 'doc-down'
            ? { outcome: 'unavailable', cause: unavailable }
            : { outcome: 'view' },
      },
    });

    await expect(providers.list(context, {})).resolves.toEqual({
      ok: false,
      reason: 'authority-unavailable',
      cause: unavailable,
    });
  });
});

describe('current passages of authorized threads', () => {
  const lostEverywhere = async (
    _docId: string,
    threads: readonly { threadId: string }[],
  ): Promise<ReadonlyMap<string, { kind: 'lost'; reason: null }>> =>
    new Map(
      threads.map((candidate) => [candidate.threadId, { kind: 'lost' as const, reason: null }]),
    );

  test('reads passages only for visible text threads on documents the caller can read', async () => {
    const shared = thread('shared', 'doc-readable', 'shared');
    const ownPrivate = thread('own-private', 'doc-readable', 'private', context.actor.id);
    const foreignPrivate = thread('foreign-private', 'doc-readable', 'private');
    const hidden = thread('hidden', 'doc-hidden', 'shared');
    const wholeDocument = {
      ...thread('document', 'doc-readable', 'shared'),
      target: { kind: 'document' as const },
    };
    const providers = createAuthorizedCommentsProviders({
      store: storeWith([]),
      readPersistedPassages: lostEverywhere,
      documents: {
        resolve: (_context, docId) =>
          docId === 'doc-readable' ? { outcome: 'view' } : { outcome: 'none' },
      },
    });

    const result = await providers.threadPassages(context, [
      shared,
      ownPrivate,
      foreignPrivate,
      hidden,
      wholeDocument,
    ]);

    expect(result).toEqual({
      ok: true,
      passages: new Map([
        ['shared', { kind: 'lost', reason: null }],
        ['own-private', { kind: 'lost', reason: null }],
      ]),
    });
  });

  test('answers lost for a text thread the reader found no passage for', async () => {
    const shared = thread('shared', 'doc-readable', 'shared');
    const providers = createAuthorizedCommentsProviders({
      store: storeWith([shared]),
      readPersistedPassages: async () => new Map(),
      documents: { resolve: (): DocumentPermissionOutcome => ({ outcome: 'view' }) },
    });

    expect(await providers.threadPassages(context, [shared])).toEqual({
      ok: true,
      passages: new Map([['shared', { kind: 'lost', reason: null }]]),
    });
  });

  test('omits passages for a document whose saved state cannot be read and still reads the others', async () => {
    const broken = thread('broken', 'doc-broken', 'shared');
    const shared = thread('shared', 'doc-readable', 'shared');
    const providers = createAuthorizedCommentsProviders({
      store: storeWith([]),
      readPersistedPassages: async (docId, threads) => {
        if (docId === 'doc-broken') throw new Error('document replay failed');
        return lostEverywhere(docId, threads);
      },
      documents: { resolve: (): DocumentPermissionOutcome => ({ outcome: 'view' }) },
    });

    expect(await providers.threadPassages(context, [broken, shared])).toEqual({
      ok: true,
      passages: new Map([['shared', { kind: 'lost', reason: null }]]),
    });
  });

  test('reads no passages when the host cannot read saved documents or cannot resolve permission', async () => {
    const shared = thread('shared', 'doc-readable', 'shared');
    const withoutReader = createAuthorizedCommentsProviders({
      store: storeWith([]),
      documents: { resolve: (): DocumentPermissionOutcome => ({ outcome: 'view' }) },
    });
    const withoutPermission = createAuthorizedCommentsProviders({
      store: storeWith([]),
      readPersistedPassages: lostEverywhere,
      documents: { resolve: (): DocumentPermissionOutcome => ({ outcome: 'unavailable' }) },
    });

    expect(await withoutReader.threadPassages(context, [shared])).toEqual({
      ok: true,
      passages: new Map(),
    });
    expect(await withoutPermission.threadPassages(context, [shared])).toEqual({
      ok: true,
      passages: new Map(),
    });
    expect(
      await withoutReader.threadPassages(context, [{ ...shared, target: { kind: 'document' } }]),
    ).toEqual({ ok: true, passages: new Map() });
  });
});

describe('comment mutation invalidations', () => {
  test('shared mutations invalidate the workspace without comment content', async () => {
    const shared = thread('shared', 'doc-readable', 'shared', context.actor.id);
    const store = storeWith([shared]);
    store.read = vi.fn(async () => ({ ok: true, thread: shared }));
    store.applyOperation = vi.fn(async () => ({ state: 'applied' as const, thread: shared }));
    const onMutationCommitted = vi.fn();
    const providers = createAuthorizedCommentsProviders({
      store,
      documents: { resolve: () => ({ outcome: 'edit' }) },
      onMutationCommitted,
    });

    await providers.applyOperation?.(context, {
      kind: 'create',
      operationId: '00000000-0000-4000-8000-000000000001',
      payload: {
        documentId: shared.documentId,
        target: { kind: 'text' },
        visibility: 'shared',
        body: 'secret body',
      },
    });
    await providers.applyOperation?.(context, {
      kind: 'reply',
      operationId: '00000000-0000-4000-8000-000000000002',
      threadId: shared.id,
      payload: { body: 'secret reply' },
    });

    expect(onMutationCommitted).toHaveBeenNthCalledWith(1, { kind: 'workspace' });
    expect(onMutationCommitted).toHaveBeenNthCalledWith(2, { kind: 'workspace' });
    expect(JSON.stringify(onMutationCommitted.mock.calls)).not.toContain('secret');
  });

  test('private mutations target only the creator principal, including deletion', async () => {
    const ownPrivate = thread('private', 'doc-readable', 'private', context.actor.id);
    const store = storeWith([ownPrivate]);
    store.read = vi.fn(async () => ({ ok: true, thread: ownPrivate }));
    store.resolve = vi.fn(async () => ({
      ok: true as const,
      thread: { ...ownPrivate, status: 'resolved' as const },
      from: 'open' as const,
      step: { kind: 'move' as const, to: 'resolved' as const },
    }));
    store.deleteThread = vi.fn(async () => ({ ok: true, thread: ownPrivate }));
    const onMutationCommitted = vi.fn();
    const providers = createAuthorizedCommentsProviders({
      store,
      documents: { resolve: () => ({ outcome: 'edit' }) },
      onMutationCommitted,
    });

    await providers.update(context, { threadId: ownPrivate.id, status: 'resolved' });
    await providers.deleteThread(context, { threadId: ownPrivate.id });

    expect(store.deleteThread).toHaveBeenCalledWith(context.actor.id, {
      threadId: ownPrivate.id,
    });

    expect(onMutationCommitted).toHaveBeenCalledTimes(2);
    expect(onMutationCommitted).toHaveBeenNthCalledWith(1, {
      kind: 'principal',
      principalId: context.actor.id,
    });
    expect(onMutationCommitted).toHaveBeenNthCalledWith(2, {
      kind: 'principal',
      principalId: context.actor.id,
    });
  });

  test('the creator can delete a replied thread, but another editor cannot', async () => {
    const own = thread('own', 'doc-readable', 'shared', context.actor.id);
    own.messages.push({
      id: 'reply',
      threadId: own.id,
      createdBy: 'principal-other',
      body: 'reply',
      createdAt: 2,
    });
    const other = thread('other', 'doc-readable', 'shared');
    const store = storeWith([own, other]);
    store.read = vi.fn(async ({ threadId }) => ({
      ok: true,
      thread: threadId === own.id ? own : other,
    }));
    store.deleteThread = vi.fn(async () => ({ ok: true, thread: own }));
    const providers = createAuthorizedCommentsProviders({
      store,
      documents: { resolve: () => ({ outcome: 'edit' }) },
    });

    expect(await providers.deleteThread(context, { threadId: other.id })).toEqual({
      ok: false,
      reason: 'not-author',
    });
    expect(await providers.deleteThread(context, { threadId: own.id })).toEqual({
      ok: true,
      thread: own,
    });
    expect(store.deleteThread).toHaveBeenCalledOnce();
    expect(store.deleteThread).toHaveBeenCalledWith(context.actor.id, { threadId: own.id });
  });

  test('asking for the status a thread already has neither invalidates nor reports it', async () => {
    const shared = thread('shared', 'doc-readable', 'shared', context.actor.id);
    const resolved = { ...shared, status: 'resolved' as const };
    const store = storeWith([shared]);
    let current: StoredCommentThread = shared;
    store.read = vi.fn(async () => ({ ok: true, thread: current }));
    store.resolve = vi.fn(async () => {
      const from = current.status;
      current = resolved;
      return {
        ok: true as const,
        thread: resolved,
        from,
        step:
          from === 'resolved'
            ? ({ kind: 'stay' } as const)
            : ({ kind: 'move', to: 'resolved' } as const),
      };
    });
    const onMutationCommitted = vi.fn();
    const onCommentEvent = vi.fn();
    const providers = createAuthorizedCommentsProviders({
      store,
      documents: { resolve: () => ({ outcome: 'edit' }) },
      onMutationCommitted,
      onCommentEvent,
    });

    expect(await providers.update(context, { threadId: shared.id, status: 'resolved' })).toEqual({
      ok: true,
      thread: resolved,
    });
    expect(await providers.update(context, { threadId: shared.id, status: 'resolved' })).toEqual({
      ok: true,
      thread: resolved,
    });

    expect(onMutationCommitted).toHaveBeenCalledOnce();
    expect(onCommentEvent.mock.calls.map(([event]) => event.action)).toEqual(['resolved']);
  });

  test('a replayed operation reports its message again for notifications but invalidates nobody', async () => {
    const shared = thread('shared', 'doc-readable', 'shared', context.actor.id);
    const operationId = '00000000-0000-4000-8000-000000000004';
    const replied = {
      ...shared,
      messages: [
        ...shared.messages,
        {
          id: resourceIdFromUuid('commentMessage', operationId),
          threadId: shared.id,
          createdBy: context.actor.id,
          credit: personCredit(context.actor.id),
          body: 'once',
          createdAt: 2,
          updatedAt: null,
        },
      ],
    };
    const store = storeWith([shared]);
    store.read = vi.fn(async () => ({ ok: true, thread: shared }));
    store.applyOperation = vi
      .fn<NonNullable<CommentsService['applyOperation']>>()
      .mockResolvedValueOnce({ state: 'applied', thread: replied })
      .mockResolvedValueOnce({ state: 'replayed', thread: replied });
    const onMutationCommitted = vi.fn();
    const onCommentEvent = vi.fn();
    const providers = createAuthorizedCommentsProviders({
      store,
      documents: { resolve: () => ({ outcome: 'edit' }) },
      onMutationCommitted,
      onCommentEvent,
    });
    const reply = {
      kind: 'reply' as const,
      operationId,
      threadId: shared.id,
      payload: { body: 'once' },
    };

    expect(await providers.applyOperation?.(context, reply)).toEqual({
      state: 'applied',
      thread: replied,
    });
    expect(await providers.applyOperation?.(context, reply)).toEqual({
      state: 'replayed',
      thread: replied,
    });

    expect(onMutationCommitted).toHaveBeenCalledOnce();
    const [first, again] = onCommentEvent.mock.calls.map(([event]) => event);
    expect(first).toMatchObject({
      action: 'replied',
      messageId: resourceIdFromUuid('commentMessage', operationId),
    });
    expect(again).toEqual(first);
  });

  test('failed mutations publish no invalidation', async () => {
    const shared = thread('shared', 'doc-readable', 'shared', context.actor.id);
    const store = storeWith([shared]);
    store.read = vi.fn(async () => ({ ok: true, thread: shared }));
    store.applyOperation = vi.fn(async () => ({
      ok: false as const,
      reason: 'authority-unavailable' as const,
      cause: undefined,
    }));
    const onMutationCommitted = vi.fn();
    const providers = createAuthorizedCommentsProviders({
      store,
      documents: { resolve: () => ({ outcome: 'edit' }) },
      onMutationCommitted,
    });

    await providers.applyOperation?.(context, {
      kind: 'reply',
      operationId: '00000000-0000-4000-8000-000000000003',
      threadId: shared.id,
      payload: { body: 'not committed' },
    });

    expect(onMutationCommitted).not.toHaveBeenCalled();
  });
});

test('missing bound comment capabilities refuse before acquiring authority', async () => {
  const require = vi.fn();
  const bound = { ...context, actionAccess: commentLease({ require }) };
  const owned = thread('owned', 'doc', 'shared', context.actor.id);
  const { withActionAuthority: _factory, ...store } = storeWith([owned]);
  store.read = vi.fn(async () => ({ ok: true, thread: owned }));
  const providers = createAuthorizedCommentsProviders({
    store,
    documents: { resolve: () => ({ outcome: 'view' }) },
  });
  store.applyOperation = vi.fn(async () => ({ state: 'applied' as const, thread: owned }));
  expect(
    await providers.applyOperation?.(bound, {
      kind: 'create',
      operationId: '00000000-0000-4000-8000-000000000004',
      payload: {
        documentId: 'doc',
        body: 'No',
        target: { kind: 'document' },
        visibility: 'shared',
      },
    }),
  ).toMatchObject({ ok: false, reason: 'authority-unavailable' });
  expect(await providers.update(bound, { threadId: 'owned', status: 'resolved' })).toMatchObject({
    ok: false,
    reason: 'authority-unavailable',
  });
  expect(require).not.toHaveBeenCalled();
  expect(store.applyOperation).not.toHaveBeenCalled();
  expect(store.resolve).not.toHaveBeenCalled();
});

describe('one author rule for people and their agents', () => {
  const agentWriter: CommentWriter = {
    principalId: context.actor.id,
    clientId: 'claude-code-client',
    connectionType: 'cloud_mcp',
    sessionId: 'session-1',
    sessionName: 'Claude Code',
  };
  const browserWriter: CommentWriter = {
    principalId: context.actor.id,
    clientId: null,
    connectionType: 'browser',
    sessionId: null,
    sessionName: null,
  };
  const asAgent = { ...context, writer: agentWriter };
  const inBrowser = { ...context, writer: browserWriter };

  function threadWith(...authors: string[]): StoredCommentThread {
    const base = thread('t', 'doc', 'shared', context.actor.id);
    return {
      ...base,
      messages: authors.map((createdBy, index) => ({
        id: `m${index}`,
        threadId: 't',
        createdBy,
        credit: personCredit(createdBy),
        body: 'text',
        createdAt: index + 1,
      })),
    };
  }

  function providersFor(current: StoredCommentThread) {
    const store = storeWith([current]);
    store.read = vi.fn(async () => ({ ok: true, thread: current }));
    store.editMessage = vi.fn(async () => ({ ok: true, thread: current }));
    store.deleteMessage = vi.fn(async (_actor, { messageId }) => {
      const message = current.messages.find(({ id }) => id === messageId);
      if (message === undefined) return { ok: false, reason: 'message-not-found' };
      return {
        ok: true,
        message,
        thread: { ...current, messages: current.messages.filter((kept) => kept !== message) },
      };
    });
    store.applyOperation = vi.fn(async () => ({ state: 'applied' as const, thread: current }));
    const scoped = vi.fn(() => store);
    const onCommentEvent = vi.fn();
    const providers = createAuthorizedCommentsProviders({
      store: { ...store, withActionAuthority: scoped },
      documents: { resolve: () => ({ outcome: 'edit' }) },
      onCommentEvent,
    });
    return { providers, store, scoped, onCommentEvent };
  }

  test('a person changes their own messages from the browser or through their agent, and each edit is credited to the action that made it', async () => {
    const current = threadWith(context.actor.id, 'principal-other');
    const { providers, onCommentEvent } = providersFor(current);
    for (const caller of [asAgent, inBrowser])
      expect(
        await providers.editMessage(caller, { threadId: 't', messageId: 'm0', body: 'edited' }),
      ).toMatchObject({ ok: true });
    for (const caller of [asAgent, inBrowser])
      expect(await providers.deleteMessage(caller, { threadId: 't', messageId: 'm1' })).toEqual({
        ok: false,
        reason: 'not-author',
      });
    expect(onCommentEvent.mock.calls.map(([event]) => event.actor)).toEqual([
      {
        kind: 'agent',
        principalId: agentCommentAuthorId(context.actor.id, agentWriter.clientId),
        requesterId: context.actor.id,
        attribution: agentWriter,
      },
      { kind: 'person', principalId: context.actor.id, attribution: browserWriter },
    ]);
  });

  test('a message stored under an older agent ID of the caller belongs to no one, so neither the caller nor their agent can change it', async () => {
    const olderAgentIds = [
      CLI_CLIENT_ID,
      DESKTOP_CLIENT_ID,
      BROWSER_SESSION_CLIENT_ID,
      agentWriter.clientId,
      null,
    ].map((clientId) => agentCommentAuthorId(context.actor.id, clientId));
    const current = threadWith(context.actor.id, ...olderAgentIds);
    const { providers } = providersFor(current);
    const messageIds = olderAgentIds.map((_id, index) => `m${index + 1}`);

    const answers = [];
    for (const caller of [asAgent, inBrowser])
      for (const messageId of messageIds) {
        answers.push(
          await providers.editMessage(caller, { threadId: 't', messageId, body: 'edited' }),
        );
        answers.push(await providers.deleteMessage(caller, { threadId: 't', messageId }));
      }

    expect(
      await providers.editMessage(asAgent, { threadId: 't', messageId: 'm0', body: 'edited' }),
    ).toMatchObject({ ok: true });
    expect(answers).toEqual(
      Array.from({ length: messageIds.length * 4 }, () => ({ ok: false, reason: 'not-author' })),
    );
  });

  test('a write goes through the store scoped to the writer that made it', async () => {
    const current = threadWith(context.actor.id);
    const { providers, store, scoped } = providersFor(current);
    await providers.applyOperation?.(asAgent, {
      kind: 'reply',
      operationId: '00000000-0000-4000-8000-000000000005',
      threadId: 't',
      payload: { body: 'from the agent' },
    });
    expect(scoped).toHaveBeenCalledWith(undefined, 'project', agentWriter);
    expect(store.applyOperation).toHaveBeenCalledWith(
      context.actor.id,
      expect.objectContaining({ kind: 'reply' }),
    );
  });

  test('a reply is reported when the stored message carries its operation id', async () => {
    const operationId = '00000000-0000-4000-8000-000000000006';
    const stored = resourceIdFromUuid('commentMessage', operationId);
    const before = threadWith(context.actor.id);
    const current = {
      ...before,
      messages: [
        ...before.messages,
        {
          id: stored,
          threadId: 't',
          createdBy: context.actor.id,
          credit: personCredit(context.actor.id),
          body: 'reply',
          createdAt: 9,
        },
      ],
    };
    const { providers, onCommentEvent } = providersFor(current);
    await providers.applyOperation?.(context, {
      kind: 'reply',
      operationId,
      threadId: 't',
      payload: { body: 'reply' },
    });
    expect(onCommentEvent.mock.calls.map(([event]) => event.messageId)).toEqual([stored]);
  });

  test('text longer than a comment accepts is refused before any write', async () => {
    const current = threadWith(context.actor.id);
    const { providers, store } = providersFor(current);
    expect(
      await providers.applyOperation?.(context, {
        kind: 'reply',
        operationId: '00000000-0000-4000-8000-000000000006',
        threadId: 't',
        payload: { body: 'x'.repeat(10_001) },
      }),
    ).toEqual({ ok: false, reason: 'too-large' });
    expect(
      await providers.editMessage(context, {
        threadId: 't',
        messageId: 'm0',
        body: 'x'.repeat(10_001),
      }),
    ).toEqual({ ok: false, reason: 'too-large' });
    expect(store.applyOperation).not.toHaveBeenCalled();
    expect(store.editMessage).not.toHaveBeenCalled();
  });

  test.for([
    { text: '5,001 emoji, which is 10,002 UTF-16 units', body: '😀'.repeat(5_001), written: true },
    { text: '10,000 emoji', body: '😀'.repeat(10_000), written: true },
    { text: '10,001 emoji', body: '😀'.repeat(10_001), written: false },
  ])(
    'a reply of $text is measured in characters, as the published limit is',
    async ({ body, written }) => {
      const { providers, store } = providersFor(threadWith(context.actor.id));
      const answer = await providers.applyOperation?.(context, {
        kind: 'reply',
        operationId: '00000000-0000-4000-8000-000000000009',
        threadId: 't',
        payload: { body },
      });
      if (written) expect(store.applyOperation).toHaveBeenCalled();
      else {
        expect(answer).toEqual({ ok: false, reason: 'too-large' });
        expect(store.applyOperation).not.toHaveBeenCalled();
      }
    },
  );

  test.for([
    { field: 'key', key: 'k'.repeat(1_001), path: [] },
    { field: 'path length', key: 'owners', path: Array.from({ length: 33 }, () => 0) },
    { field: 'path key', key: 'owners', path: ['p'.repeat(1_001)] },
  ])(
    'a property thread whose $field is over its limit is refused before any write',
    async ({ key, path }) => {
      const { providers, store } = providersFor(threadWith(context.actor.id));
      expect(
        await providers.applyOperation?.(context, {
          kind: 'create',
          operationId: '00000000-0000-4000-8000-000000000007',
          payload: {
            documentId: 'doc',
            body: 'Who owns this?',
            target: { kind: 'property', key, path },
            visibility: 'shared',
          },
        }),
      ).toEqual({ ok: false, reason: 'too-large' });
      expect(store.applyOperation).not.toHaveBeenCalled();
    },
  );

  test('a property thread exactly at every limit is written', async () => {
    const { providers, store } = providersFor(threadWith(context.actor.id));
    const target = {
      kind: 'property' as const,
      key: 'k'.repeat(1_000),
      path: Array.from({ length: 32 }, (_, index) => `${index}`.padEnd(1_000, 'p')),
    };
    await providers.applyOperation?.(context, {
      kind: 'create',
      operationId: '00000000-0000-4000-8000-000000000008',
      payload: { documentId: 'doc', body: 'Who owns this?', target, visibility: 'shared' },
    });
    expect(store.applyOperation).toHaveBeenCalledWith(
      context.actor.id,
      expect.objectContaining({ payload: expect.objectContaining({ target }) }),
    );
  });
});

test('a listing page asks the store for one row past the limit and returns a cursor after it', async () => {
  const threads = [3, 2, 1].map((createdAt) => ({
    ...thread(`t${createdAt}`, 'doc', 'shared'),
    createdAt: new Date(createdAt).toISOString(),
  }));
  const store = storeWith(threads.slice(0, 3));
  const providers = createAuthorizedCommentsProviders({
    store,
    documents: { resolve: () => ({ outcome: 'view' }) },
  });
  const first = await providers.list(context, { limit: 2 });
  expect(store.list).toHaveBeenCalledWith(
    expect.objectContaining({ viewer: context.actor.id, limit: 3 }),
  );
  expect(first).toMatchObject({ ok: true, threads: [{ id: 't3' }, { id: 't2' }] });
  const cursor = first.ok ? first.nextCursor : null;
  expect(cursor).toEqual(expect.any(String));
  await providers.list(context, { limit: 2, cursor: cursor ?? '' });
  expect(store.list).toHaveBeenLastCalledWith(
    expect.objectContaining({ after: { createdAt: 2, threadId: 't2' } }),
  );
  expect(await providers.list(context, { cursor: 'not-a-cursor' })).toEqual({
    ok: false,
    reason: 'invalid-cursor',
  });
});

function pagingStore(threads: readonly StoredCommentThread[]) {
  const store = storeWith(threads);
  store.list = vi.fn(async ({ after, limit }) => {
    const ordered = [...threads]
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || a.id.localeCompare(b.id))
      .filter(
        (candidate) =>
          after === undefined ||
          Date.parse(candidate.createdAt) < after.createdAt ||
          (Date.parse(candidate.createdAt) === after.createdAt && candidate.id > after.threadId),
      );
    return { ok: true, threads: limit === undefined ? ordered : ordered.slice(0, limit) };
  });
  return store;
}

async function threadPages(threads: readonly StoredCommentThread[], limit: number) {
  const providers = createAuthorizedCommentsProviders({
    store: pagingStore(threads),
    documents: {
      resolve: (_context, docId) => ({ outcome: docId === 'doc-readable' ? 'view' : 'none' }),
    },
  });
  const pages: string[][] = [];
  let cursor: string | undefined;
  for (let read = 0; read < 10; read++) {
    const page = await providers.list(context, { limit, ...(cursor ? { cursor } : {}) });
    if (!page.ok) throw new Error(`Listing failed: ${page.reason}`);
    pages.push(page.threads.map((listed) => listed.id));
    cursor = page.nextCursor ?? undefined;
    if (!cursor) return pages;
  }
  throw new Error(`The comment list was still handing out cursors after ten pages: ${pages}`);
}

const datedThread = (createdAt: number, docId: string) => ({
  ...thread(`t${createdAt}`, docId, 'shared'),
  createdAt: new Date(createdAt).toISOString(),
});

test('a listing page fills with readable threads past unreadable ones and ends without an empty page', async () => {
  const threads = [
    datedThread(5, 'doc-readable'),
    datedThread(4, 'doc-hidden'),
    datedThread(3, 'doc-hidden'),
    datedThread(2, 'doc-readable'),
    datedThread(1, 'doc-hidden'),
  ];

  expect(await threadPages(threads, 2)).toEqual([['t5', 't2']]);
  expect(await threadPages([...threads, datedThread(0, 'doc-readable')], 2)).toEqual([
    ['t5', 't2'],
    ['t0'],
  ]);
});

test('a listing reads past a long stretch of unreadable threads to the next readable one', async () => {
  const threads = [
    ...[8, 7, 6, 5, 4, 3].map((createdAt) => datedThread(createdAt, 'doc-hidden')),
    datedThread(2, 'doc-readable'),
  ];

  expect(await threadPages(threads, 1)).toEqual([['t2']]);
});

test('a listing that stops after three batches continues from the last thread it returned', async () => {
  const threads = [
    datedThread(12, 'doc-readable'),
    ...[11, 10, 9, 8, 7, 6, 5, 4, 3].map((createdAt) => datedThread(createdAt, 'doc-hidden')),
    datedThread(2, 'doc-readable'),
  ];
  const providers = createAuthorizedCommentsProviders({
    store: pagingStore(threads),
    documents: {
      resolve: (_context, docId) => ({ outcome: docId === 'doc-readable' ? 'view' : 'none' }),
    },
  });

  const first = await providers.list(context, { limit: 2 });

  expect(first).toMatchObject({ ok: true, threads: [{ id: 't12' }] });
  const cursor = first.ok ? first.nextCursor : null;
  expect(JSON.parse(atob(cursor ?? ''))).toEqual([12, 't12']);
  expect(await threadPages(threads, 2)).toEqual([['t12'], ['t2']]);
});

test.for([
  ['the unreadable thread ends a full batch', [5, 4], 1],
  ['readable threads follow the unreadable one in its batch', [5, 4, 3, 2], 2],
  ['the unreadable thread ends a short final batch', [5, 4], 2],
] as const)(
  'a listing ends its page before a thread whose permission is unavailable when %s',
  async ([, times, limit], { onTestFinished }) => {
    const warned: unknown[] = [];
    const previous = setRuntimeLoggerFactory(() => ({
      error: () => undefined,
      warn: (data) => warned.push(data),
      info: () => undefined,
      debug: () => undefined,
    }));
    onTestFinished(() => {
      setRuntimeLoggerFactory(previous);
    });
    const unavailable = new Error('permission service unavailable');
    const providers = createAuthorizedCommentsProviders({
      store: pagingStore(
        times.map((createdAt) =>
          datedThread(createdAt, createdAt === 4 ? 'doc-down' : 'doc-readable'),
        ),
      ),
      documents: {
        resolve: (_context, docId) =>
          docId === 'doc-down'
            ? { outcome: 'unavailable', cause: unavailable }
            : { outcome: docId === 'doc-readable' ? 'view' : 'none' },
      },
    });

    const first = await providers.list(context, { limit });

    expect(first).toMatchObject({ ok: true, threads: [{ id: 't5' }] });
    expect(warned).toEqual([{ docId: 'doc-down', err: unavailable }]);
    const cursor = first.ok ? first.nextCursor : null;
    expect(JSON.parse(atob(cursor ?? ''))).toEqual([5, 't5']);
    expect(await providers.list(context, { limit, cursor: cursor ?? '' })).toMatchObject({
      ok: false,
      reason: 'authority-unavailable',
    });
  },
);

describe('the count of a comment listing', () => {
  const threads = [
    datedThread(9, 'doc-readable'),
    { ...datedThread(8, 'doc-readable'), status: 'resolved' as const },
    { ...thread('t7', 'doc-readable', 'private'), createdAt: new Date(7).toISOString() },
    {
      ...thread('t6', 'doc-readable', 'private', context.actor.id),
      createdAt: new Date(6).toISOString(),
    },
    ...[5, 4, 3, 2].map((createdAt) => datedThread(createdAt, 'doc-hidden')),
    datedThread(1, 'doc-other'),
    { ...datedThread(0, 'doc-other'), status: 'resolved' as const },
  ];

  function filteringProviders() {
    const store = storeWith(threads);
    store.list = vi.fn((request) =>
      pagingStore(
        threads.filter(
          (candidate) =>
            (request.status === undefined || candidate.status === request.status) &&
            (request.documentId === undefined || candidate.documentId === request.documentId),
        ),
      ).list(request),
    );
    return createAuthorizedCommentsProviders({
      store,
      documents: {
        resolve: (_context, docId) => ({ outcome: docId === 'doc-hidden' ? 'none' : 'view' }),
      },
    });
  }

  test.for([
    [{}, ['t9', 't8', 't6', 't1', 't0']],
    [{ status: 'open' }, ['t9', 't6', 't1']],
    [{ documentId: 'doc-other' }, ['t1', 't0']],
    [{ documentId: 'doc-readable', status: 'resolved' }, ['t8']],
  ] as const)(
    'counts on every page, at limits 1 and 2, the threads the caller can see that a walk of %o returns',
    async ([filter, expected]) => {
      const providers = filteringProviders();
      for (const limit of [1, 2]) {
        const seen: string[] = [];
        const counts: (number | undefined)[] = [];
        let cursor: string | undefined;
        do {
          const page = await providers.list(context, {
            ...filter,
            limit,
            includeTotalCount: true,
            ...(cursor === undefined ? {} : { cursor }),
          });
          if (!page.ok) throw new Error(`Listing failed: ${page.reason}`);
          seen.push(...page.threads.map((listed) => listed.id));
          counts.push(page.totalCount);
          cursor = page.nextCursor ?? undefined;
        } while (cursor !== undefined);
        expect(seen, `limit ${limit}`).toEqual(expected);
        expect(counts, `limit ${limit}`).toEqual(counts.map(() => expected.length));
      }
    },
  );

  test('a page asked for without includeTotalCount, or with it false, carries no count', async () => {
    const providers = filteringProviders();
    for (const includeTotalCount of [undefined, false]) {
      const page = await providers.list(context, {
        limit: 2,
        ...(includeTotalCount === undefined ? {} : { includeTotalCount }),
      });
      expect(page).toMatchObject({ ok: true, threads: [{ id: 't9' }, { id: 't8' }] });
      expect(page).not.toHaveProperty('totalCount');
    }
  });

  test('a count it cannot finish because a document’s permission is unavailable fails the page', async () => {
    const unavailable = new Error('permission service unavailable');
    const providers = createAuthorizedCommentsProviders({
      store: pagingStore([datedThread(3, 'doc-readable'), datedThread(1, 'doc-down')]),
      documents: {
        resolve: (_context, docId) =>
          docId === 'doc-down'
            ? { outcome: 'unavailable', cause: unavailable }
            : { outcome: 'view' },
      },
    });

    expect(await providers.list(context, { limit: 1 })).toMatchObject({
      ok: true,
      threads: [{ id: 't3' }],
    });
    expect(await providers.list(context, { limit: 1, includeTotalCount: true })).toEqual({
      ok: false,
      reason: 'authority-unavailable',
      cause: unavailable,
    });
  });

  test('a document that disappears before the total is read fails the page', async () => {
    const resolve = vi
      .fn<() => DocumentPermissionOutcome>()
      .mockReturnValueOnce({ outcome: 'view' })
      .mockReturnValueOnce({ outcome: 'view' })
      .mockReturnValue({ outcome: 'none' });
    const providers = createAuthorizedCommentsProviders({
      store: pagingStore([datedThread(1, 'doc')]),
      documents: { resolve },
    });
    expect(
      await providers.list(context, { documentId: 'doc', limit: 1, includeTotalCount: true }),
    ).toEqual({ ok: false, reason: 'document-not-found' });
  });
});

test('a listing stops reading once its request is abandoned', async () => {
  const abandoned = new AbortController();
  const store = pagingStore([
    datedThread(3, 'doc-readable'),
    datedThread(2, 'doc-hidden'),
    datedThread(1, 'doc-readable'),
  ]);
  const scan = store.list;
  store.list = vi.fn(async (command) => {
    abandoned.abort(new Error('request abandoned'));
    return scan(command);
  });
  const providers = createAuthorizedCommentsProviders({
    store,
    documents: {
      resolve: (_context, docId) => ({ outcome: docId === 'doc-readable' ? 'view' : 'none' }),
    },
  });

  await expect(providers.list(context, { limit: 1, signal: abandoned.signal })).rejects.toThrow(
    'request abandoned',
  );
  expect(store.list).toHaveBeenCalledTimes(1);
});

test('counts every thread of a document with a very long history', async () => {
  const base = datedThread(1, 'doc-readable');
  const many = Array.from({ length: 300_000 }, (_, index) => ({
    ...base,
    id: `t-${index}`,
  }));
  const providers = createAuthorizedCommentsProviders({
    store: pagingStore(many),
    documents: { resolve: () => ({ outcome: 'view' }) },
  });

  expect(await providers.counts(context, { docId: 'doc-readable' })).toEqual({
    ok: true,
    counts: { docId: 'doc-readable', open: 300_000, resolved: 0 },
  });
});

function viewerAccess(refusal: Error) {
  return {
    require: vi.fn(async (permission: string) => {
      if (permission !== 'can_view') throw refusal;
      return { assertCurrent() {} };
    }),
  };
}

test('credential-bound Viewers cannot read comment metadata, passages or counts', async () => {
  const refusal = new Error('Comments require edit access');
  const { require } = viewerAccess(refusal);
  const bound = { ...context, actionAccess: commentLease({ require }) };
  const shared = thread('shared', 'doc', 'shared');
  const store = storeWith([shared]);
  store.read = vi.fn(async () => ({ ok: true, thread: shared }));
  const readPersistedPassages = vi.fn(async () => new Map());
  const resolve = vi.fn(() => ({ outcome: 'view' as const }));
  const providers = createAuthorizedCommentsProviders({
    store,
    documents: { resolve },
    readPersistedPassages,
  });
  const attempts = [
    () => providers.list(bound, {}),
    () => providers.list(bound, { documentId: 'doc' }),
    () => providers.counts(bound, { docId: 'doc' }),
    () => providers.read(bound, { threadId: 'shared' }),
    () => providers.threadPassages(bound, [shared]),
  ];
  for (const attempt of attempts) await expect(attempt()).rejects.toBe(refusal);
  expect(require).toHaveBeenCalledWith('can_comment');
  for (const spy of [store.list, store.read, readPersistedPassages, resolve])
    expect(spy).not.toHaveBeenCalled();
});

test('comment reads acquire one authority and verify it after each read', async () => {
  const assertCurrent = vi.fn();
  const requireCommentAuthority = vi.fn(async () => ({ assertCurrent }));
  const bound = { ...context, actionAccess: commentLease({ require: requireCommentAuthority }) };
  const shared = thread('shared', 'doc', 'shared');
  const store = storeWith([shared]);
  store.read = vi.fn(async () => ({ ok: true, thread: shared }));
  const providers = createAuthorizedCommentsProviders({
    store,
    documents: { resolve: () => ({ outcome: 'view' }) },
    readPersistedPassages: async () => new Map(),
  });
  const attempts = [
    ['can_comment', () => providers.list(bound, { documentId: 'doc' })],
    ['can_comment', () => providers.counts(bound, { docId: 'doc' })],
    ['can_comment', () => providers.read(bound, { threadId: 'shared' })],
    ['can_comment', () => providers.threadPassages(bound, [shared])],
  ] as const;
  for (const [permission, attempt] of attempts) {
    requireCommentAuthority.mockClear();
    assertCurrent.mockClear();
    await attempt();
    expect(requireCommentAuthority).toHaveBeenCalledExactlyOnceWith(permission);
    expect(assertCurrent).toHaveBeenCalledTimes(1);
  }
});

test('comment reads refuse an authority invalidated while storage was loading', async () => {
  let current = true;
  const refusal = new Error('Comment authority superseded');
  const bound = {
    ...context,
    actionAccess: commentLease({
      require: async () => ({
        assertCurrent: () => {
          if (!current) throw refusal;
        },
      }),
    }),
  };
  const shared = thread('shared', 'doc', 'shared');
  const store = storeWith([shared]);
  store.read = vi.fn(async () => {
    current = false;
    return { ok: true, thread: shared };
  });
  const providers = createAuthorizedCommentsProviders({
    store,
    documents: { resolve: () => ({ outcome: 'view' }) },
  });
  await expect(providers.read(bound, { threadId: 'shared' })).rejects.toBe(refusal);
});

test('MCP exec lets a Viewer read a document without exposing comment counts', async () => {
  const { connectInMemoryMcpClient } = await import('../mcp/client.test-helper.ts');
  const { testExecDeps } = await import('../mcp/brain/exec-tool.test-helper.ts');
  const { register } = await import('../mcp/brain/tools/exec.ts');
  const shared = thread('shared', 'doc', 'shared');
  const store = storeWith([shared]);
  const providers = createAuthorizedCommentsProviders({
    store,
    documents: { resolve: () => ({ outcome: 'view' }) },
  });
  const require = vi.fn(async () => {
    throw new Error('can_comment denied');
  });
  const connection = await connectInMemoryMcpClient((server) =>
    register(
      server,
      {
        exec: testExecDeps(),
        caller: () => ({ session: 'viewer-session', actor: 'viewer' }),
      },
      {
        providers,
        context: { ...context, actionAccess: commentLease({ require }) },
        resolveDocPath: () => 'doc',
        verifyPassage: async () => 'found',
        ensureAgentAuthor: async () => 'viewer',
      },
    ),
  );
  try {
    const result = await connection.client.callTool({
      name: 'exec',
      arguments: { command: 'cat notes.md' },
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({ exitCode: 0, stdout: '# Notes\n' });
    expect(result.structuredContent).not.toHaveProperty('enrichedPaths.0.commentCount');
    expect(require).toHaveBeenCalledWith('can_comment');
    expect(store.list).not.toHaveBeenCalled();
  } finally {
    await connection.close();
  }
});

test('document receipts cannot reuse the brain authority cache entry', async () => {
  const acquire = vi.fn(async (documentId: string) => ({ documentId, assertCurrent() {} }));
  const request = createCommentAuthorityContext({
    ...context,
    commentAuthorities: new Map([['project', Promise.resolve({ assertCurrent() {} })]]),
    resourceAccess: {
      scope: 'documents',
      grantedDocumentIds: everyDocumentGranted,
      documentAccess: { assertRequestCurrent() {}, requireDocument: acquire },
    },
  });
  await requireCommentAuthority(request, 'project');
  expect(acquire).toHaveBeenCalledWith('project', 'can_comment');
});

describe('document-scoped comment authority', () => {
  function documentScope(canComment: boolean, current = () => {}) {
    return {
      ...context,
      resourceAccess: {
        scope: 'documents' as const,
        grantedDocumentIds: everyDocumentGranted,
        documentAccess: {
          assertRequestCurrent: current,
          async requireDocument(documentId: string, permission: string) {
            if (documentId !== 'shared-doc' || (permission === 'can_comment' && !canComment))
              throw new BrainActionDeniedError('permission', { permission: 'can_comment' });
            return { documentId, assertCurrent: current };
          },
        },
      },
    };
  }

  test('document-scoped authority cannot list brain comments', async () => {
    const shared = thread('shared', 'shared-doc', 'shared');
    const store = storeWith([shared]);
    const providers = createAuthorizedCommentsProviders({
      store,
      documents: { resolve: () => ({ outcome: 'edit' }) },
    });
    await expect(
      providers.list(documentScope(true), { documentId: 'shared-doc' }),
    ).resolves.toMatchObject({
      ok: true,
      threads: [shared],
    });
    await expect(providers.list(documentScope(true), {})).resolves.toEqual({
      ok: false,
      reason: 'forbidden',
    });
    await expect(
      providers.list(documentScope(true), { documentId: 'sibling-doc' }),
    ).resolves.toEqual({
      ok: false,
      reason: 'document-not-found',
    });
    expect(store.list).toHaveBeenCalledTimes(1);
  });

  test("a brain Viewer who also holds file access lists a shared file's comments but not brain comments", async () => {
    const fileAccess = documentScope(true);
    const mixed: CommentsAuthorityContext = {
      ...context,
      resourceAccess: { ...fileAccess.resourceAccess, scope: 'project' },
      actionAccess: commentLease({
        async require(permission) {
          if (permission !== 'can_view')
            throw new BrainActionDeniedError('permission', { permission });
          return { assertCurrent() {} };
        },
      }),
    };
    const store = storeWith([thread('shared', 'shared-doc', 'shared')]);
    const providers = createAuthorizedCommentsProviders({
      store,
      documents: { resolve: () => ({ outcome: 'view' }) },
    });
    await expect(providers.list(mixed, { documentId: 'shared-doc' })).resolves.toMatchObject({
      ok: true,
    });
    await expect(providers.list(mixed, {})).rejects.toMatchObject({ reason: 'permission' });
    expect(store.list).toHaveBeenCalledTimes(1);
  });

  test("a brain member refused a page's comments gets the reasons the brain gave for commenting", async () => {
    const reasons = ['insufficient_role', 'workspace_read_only'] as const;
    const viewer: CommentsAuthorityContext = {
      ...context,
      resourceAccess: { ...documentScope(false).resourceAccess, scope: 'project' },
      actionAccess: commentLease({
        async require(permission) {
          if (permission !== 'can_view')
            throw new BrainActionDeniedError('permission', { permission, reasons });
          return { assertCurrent() {} };
        },
      }),
    };
    const store = storeWith([thread('shared', 'shared-doc', 'shared')]);
    store.applyOperation = vi.fn();
    const providers = createAuthorizedCommentsProviders({
      store,
      documents: { resolve: () => ({ outcome: 'edit' }) },
    });
    const refused = {
      ok: false,
      reason: 'forbidden',
      refusal: {
        code: 'INSUFFICIENT_ROLE',
        data: { permission: 'can_comment', reasons },
      },
    };
    await expect(providers.list(viewer, { documentId: 'shared-doc' })).resolves.toMatchObject(
      refused,
    );
    await expect(
      providers.applyOperation?.(viewer, {
        kind: 'create',
        operationId: '00000000-0000-4000-8000-000000000009',
        payload: {
          documentId: 'shared-doc',
          target: { kind: 'document' },
          visibility: 'shared',
          body: 'Refused',
        },
      }),
    ).resolves.toMatchObject(refused);
    expect(store.list).not.toHaveBeenCalled();
    expect(store.applyOperation).not.toHaveBeenCalled();
  });

  test('Guest Viewer cannot read comment bodies or counts on a visible document', async () => {
    const store = storeWith([thread('secret-comment', 'shared-doc', 'shared')]);
    const providers = createAuthorizedCommentsProviders({
      store,
      documents: { resolve: () => ({ outcome: 'view' }) },
    });
    const refused = {
      ok: false,
      reason: 'forbidden',
      refusal: {
        code: 'INSUFFICIENT_ROLE',
        data: { permission: 'can_comment' },
      },
    };
    await expect(
      providers.list(documentScope(false), { documentId: 'shared-doc' }),
    ).resolves.toMatchObject(refused);
    await expect(
      providers.counts(documentScope(false), { docId: 'shared-doc' }),
    ).resolves.toMatchObject(refused);
    expect(store.list).not.toHaveBeenCalled();
  });

  test('a thread on a page the caller can see but not comment on is refused with reasons, and a hidden thread is not found', async () => {
    const threads = [
      thread('visible', 'shared-doc', 'shared'),
      thread('private', 'shared-doc', 'private'),
      thread('unshared', 'sibling-doc', 'shared'),
    ];
    const store = storeWith(threads);
    store.read = vi.fn(async ({ threadId }: { threadId: string }) => {
      const found = threads.find((candidate) => candidate.id === threadId);
      return found
        ? { ok: true as const, thread: found }
        : { ok: false as const, reason: 'thread-not-found' as const };
    });
    store.applyOperation = vi.fn();
    const providers = createAuthorizedCommentsProviders({
      store,
      documents: { resolve: () => ({ outcome: 'view' }) },
    });
    const guest = documentScope(false);
    const routes = {
      read: (threadId: string) => providers.read(guest, { threadId }),
      update: (threadId: string) => providers.update(guest, { threadId, status: 'resolved' }),
      deleteThread: (threadId: string) => providers.deleteThread(guest, { threadId }),
      reply: (threadId: string) =>
        providers.applyOperation?.(guest, {
          kind: 'reply',
          operationId: '00000000-0000-4000-8000-000000000010',
          threadId,
          payload: { body: 'Refused' },
        }),
      editMessage: (threadId: string) =>
        providers.editMessage(guest, { threadId, messageId: `message-${threadId}`, body: 'x' }),
      deleteMessage: (threadId: string) =>
        providers.deleteMessage(guest, { threadId, messageId: `message-${threadId}` }),
    };
    for (const [route, attempt] of Object.entries(routes)) {
      await expect(attempt('visible'), route).resolves.toMatchObject({
        ok: false,
        reason: 'forbidden',
        refusal: {
          code: 'INSUFFICIENT_ROLE',
          data: { permission: 'can_comment' },
        },
      });
      for (const hidden of ['private', 'unshared', 'made-up'])
        await expect(attempt(hidden), `${route} ${hidden}`).resolves.toEqual({
          ok: false,
          reason: 'thread-not-found',
        });
    }
    expect(store.applyOperation).not.toHaveBeenCalled();
    expect(store.resolve).not.toHaveBeenCalled();
    expect(store.deleteThread).not.toHaveBeenCalled();
  });

  test('revocation during the storage read prevents returning acquired comment content', async () => {
    let revoked = false;
    const store = storeWith([]);
    store.list = vi.fn(async () => {
      revoked = true;
      return { ok: true, threads: [] };
    });
    const providers = createAuthorizedCommentsProviders({
      store,
      documents: { resolve: () => ({ outcome: 'edit' }) },
    });
    await expect(
      providers.list(
        documentScope(true, () => {
          if (revoked) throw new BrainActionDeniedError('stale', { permission: 'can_comment' });
        }),
        { documentId: 'shared-doc' },
      ),
    ).rejects.toMatchObject({ code: 'BRAIN_ACTION_STALE' });
  });
});

test.each(['credential', 'superseded', 'stale'] as const)(
  'preserves %s refusal from the request currency check before document acquisition',
  async (reason) => {
    const refusal = new BrainActionDeniedError(reason, { permission: 'can_comment' });
    const providers = createAuthorizedCommentsProviders({
      store: storeWith([]),
      documents: { resolve: () => ({ outcome: 'view' }) },
    });
    let checks = 0;
    const who: CommentsAuthorityContext = {
      ...context,
      resourceAccess: {
        scope: 'documents',
        grantedDocumentIds: everyDocumentGranted,
        documentAccess: {
          assertRequestCurrent() {
            if (++checks > 1) throw refusal;
          },
          async requireDocument() {
            throw new Error('Document lookup must not run');
          },
        },
      },
    };
    await expect(providers.list(who, { documentId: 'shared-doc' })).rejects.toMatchObject(
      reason === 'credential'
        ? { code: 'UNAUTHORIZED' }
        : {
            code: reason === 'stale' ? 'BRAIN_ACTION_STALE' : 'BRAIN_ACTION_SUPERSEDED',
            data: { permission: 'can_comment' },
          },
    );
  },
);

test('brain-scoped comment readers inherit brain authority and recheck it after reading', async () => {
  let revoked = false;
  const assertCurrent = vi.fn(() => {
    if (revoked) throw new BrainActionDeniedError('superseded', { permission: 'can_comment' });
  });
  const require = vi.fn(async () => ({ assertCurrent }));
  const requireDocument = vi.fn(async () => {
    throw new Error('Inherited project role must suffice');
  });
  const who: CommentsAuthorityContext = {
    ...context,
    actionAccess: commentLease({ require }),
    resourceAccess: {
      scope: 'project',
      documentAccess: { assertRequestCurrent() {}, requireDocument },
    },
  };
  const store = storeWith([thread('shared', 'shared-doc', 'shared')]);
  const providers = createAuthorizedCommentsProviders({
    store,
    documents: { resolve: () => ({ outcome: 'edit' }) },
  });
  await expect(providers.list(who, {})).resolves.toMatchObject({
    ok: true,
    threads: [expect.objectContaining({ id: 'shared' })],
  });
  expect(requireDocument).not.toHaveBeenCalled();
  expect(assertCurrent).toHaveBeenCalled();
  store.list = vi.fn(async () => {
    revoked = true;
    return { ok: true, threads: [] };
  });
  await expect(providers.list(who, {})).rejects.toMatchObject({ reason: 'superseded' });
});

test('file-only reads fail closed when storage cannot scope mention metadata', async () => {
  const { withActionAuthority: _factory, ...store } = storeWith([]);
  const providers = createAuthorizedCommentsProviders({
    store,
    documents: { resolve: () => ({ outcome: 'view' }) },
  });
  await expect(
    providers.list(
      {
        ...context,
        resourceAccess: {
          scope: 'documents',
          grantedDocumentIds: everyDocumentGranted,
          documentAccess: {
            assertRequestCurrent() {},
            async requireDocument(documentId) {
              return { documentId, assertCurrent() {} };
            },
          },
        },
      },
      { documentId: 'shared' },
    ),
  ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  expect(store.list).not.toHaveBeenCalled();
});
