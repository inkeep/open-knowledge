import {
  COMMENT_BODY_MAX_LENGTH,
  COMMENT_CONTEXT_MAX_LENGTH,
  COMMENT_PROPERTY_KEY_MAX_LENGTH,
  COMMENT_PROPERTY_PATH_MAX_ITEMS,
  COMMENT_QUOTE_MAX_LENGTH,
  type CommentOperation,
  type CommentsService,
  type CommentWriter,
  commentOperationTarget,
  commentTextLength,
  type ServedCommentThreadPassage,
  type StoredCommentMessage,
  type StoredCommentThread,
  threadStatusEventFor,
} from '@inkeep/openknowledge-core/comments-api';
import {
  BRAIN_ACCESS_CAUSE_CODES,
  BrainActionDeniedError,
} from '@inkeep/openknowledge-core/public-api';
import { resourceIdFromUuid } from '@inkeep/openknowledge-core/resource-ids';
import { ORPCError } from '@orpc/server';
import {
  assertBrainMutationAuthority,
  type BrainActionAccess,
  type BrainActionAuthority,
} from '../brain-action-authority.ts';
import { requireEffectiveDocumentAuthority } from '../document-action-authority.ts';
import { getLogger } from '../runtime-logger.ts';
import {
  type CommentEvent,
  type CommentEventActor,
  editEvents,
  messageDeletedEvent,
  messageEvents,
  statusEvent,
  threadDeletedEvent,
  writerActor,
} from './comment-events.ts';
import type {
  CommentMentionScope,
  CommentsApiProviders,
  CommentsAuthorityContext,
  CommentsAuthorityResult,
  CommentsProviderFailure,
  CommentThreadPassagesResult,
  ListCommentThreadsCommand,
} from './providers.ts';
import type { CommentPassageThread } from './thread-passage.ts';
import { reportCommentsTransition } from './transition-telemetry.ts';

type MaybePromise<T> = T | Promise<T>;

const PERMISSION_REFUSALS: ReadonlySet<string> = new Set(
  BRAIN_ACCESS_CAUSE_CODES.filter(
    (code) => code !== 'BRAIN_ACTION_SUPERSEDED' && code !== 'BRAIN_ACTION_STALE',
  ),
);

export type DocumentPermission = 'view' | 'edit';

export type DocumentPermissionOutcome =
  | { readonly outcome: DocumentPermission }
  | { readonly outcome: 'none' }
  | { readonly outcome: 'unavailable'; readonly cause?: unknown };

export interface DocumentPermissionResolver {
  resolve(
    context: CommentsAuthorityContext,
    docId: string,
  ): MaybePromise<DocumentPermissionOutcome>;
}

export interface CommentsAuthorityComposition {
  resolveAuthority(request: Request): MaybePromise<CommentsAuthorityResult>;
  readonly documents: DocumentPermissionResolver;
}

export const UNAVAILABLE_COMMENTS_AUTHORITY: CommentsAuthorityComposition = {
  resolveAuthority: () => ({ outcome: 'unavailable' }),
  documents: { resolve: () => ({ outcome: 'unavailable' }) },
};

export interface AuthorizedCommentsOptions {
  readonly store: CommentsService & {
    withActionAuthority?(
      authority: BrainActionAuthority | undefined,
      mentionScope: CommentMentionScope,
      writer?: CommentWriter,
    ): CommentsService;
  };
  readonly documents: DocumentPermissionResolver;
  readonly onMutationCommitted?: (audience: CommentsInvalidationAudience) => void;
  readonly onCommentEvent?: (event: CommentEvent) => void;
  readonly readPersistedPassages?: (
    docId: string,
    threads: readonly CommentPassageThread[],
  ) => Promise<ReadonlyMap<string, ServedCommentThreadPassage>>;
}

export interface AuthorizedCommentsProviders extends CommentsApiProviders {
  threadPassages(
    context: CommentsAuthorityContext,
    threads: readonly StoredCommentThread[],
  ): Promise<CommentThreadPassagesResult>;
}

export type CommentsInvalidationAudience =
  | { readonly kind: 'workspace' }
  | { readonly kind: 'principal'; readonly principalId: string };

const FORBIDDEN = { ok: false, reason: 'forbidden' } as const satisfies CommentsProviderFailure;
const NOT_AUTHOR = { ok: false, reason: 'not-author' } as const satisfies CommentsProviderFailure;
const THREAD_NOT_FOUND = {
  ok: false,
  reason: 'thread-not-found',
} as const satisfies CommentsProviderFailure;
const DOCUMENT_NOT_FOUND = {
  ok: false,
  reason: 'document-not-found',
} as const satisfies CommentsProviderFailure;
const MESSAGE_NOT_FOUND = {
  ok: false,
  reason: 'message-not-found',
} as const satisfies CommentsProviderFailure;
const TOO_LARGE = { ok: false, reason: 'too-large' } as const satisfies CommentsProviderFailure;

function unavailable(cause: unknown): CommentsProviderFailure {
  return { ok: false, reason: 'authority-unavailable', cause };
}

function passageFor(
  found: ReadonlyMap<string, ServedCommentThreadPassage>,
  threadId: string,
): ServedCommentThreadPassage {
  return found.get(threadId) ?? { kind: 'lost', reason: null };
}

const log = getLogger('comments.passages');

export function exceedsCommentLimits(operation: CommentOperation): boolean {
  if (commentTextLength(operation.payload.body) > COMMENT_BODY_MAX_LENGTH) return true;
  if (operation.kind !== 'create') return false;
  const { target } = operation.payload;
  if (target.kind === 'property')
    return (
      commentTextLength(target.key) > COMMENT_PROPERTY_KEY_MAX_LENGTH ||
      target.path.length > COMMENT_PROPERTY_PATH_MAX_ITEMS ||
      target.path.some(
        (step) =>
          typeof step === 'string' && commentTextLength(step) > COMMENT_PROPERTY_KEY_MAX_LENGTH,
      )
    );
  if (target.kind !== 'text') return false;
  const { quote = '', prefix = '', suffix = '' } = target;
  return (
    commentTextLength(quote) > COMMENT_QUOTE_MAX_LENGTH ||
    commentTextLength(prefix) > COMMENT_CONTEXT_MAX_LENGTH ||
    commentTextLength(suffix) > COMMENT_CONTEXT_MAX_LENGTH
  );
}

function commentCursor(thread: { readonly createdAt: string; readonly id: string }): string {
  const bytes = new TextEncoder().encode(JSON.stringify([Date.parse(thread.createdAt), thread.id]));
  return btoa(String.fromCharCode(...bytes));
}

function decodeCommentCursor(cursor: string): { createdAt: number; threadId: string } | undefined {
  try {
    const value: unknown = JSON.parse(
      new TextDecoder('utf-8', { fatal: true }).decode(
        Uint8Array.from(atob(cursor), (character) => character.charCodeAt(0)),
      ),
    );
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === 'number' &&
      Number.isSafeInteger(value[0]) &&
      typeof value[1] === 'string' &&
      value[1].length > 0
    )
      return { createdAt: value[0], threadId: value[1] };
  } catch {}
  return undefined;
}

function eventActor(context: CommentsAuthorityContext): CommentEventActor {
  return writerActor(context.actor.id, context.writer);
}

type PermissionResult =
  | { readonly ok: true; readonly permission: DocumentPermission }
  | { readonly ok: false; readonly reason: 'denied' }
  | {
      readonly ok: false;
      readonly reason: 'forbidden';
      readonly refusal: ORPCError<string, unknown>;
    }
  | { readonly ok: false; readonly reason: 'authority-unavailable'; readonly cause: unknown };

type ThreadGateResult =
  | {
      readonly ok: true;
      readonly thread: StoredCommentThread;
      readonly permission: DocumentPermission;
    }
  | CommentsProviderFailure;

const COMMENT_LIST_SCAN_BATCHES = 3;

function visibleTo(thread: StoredCommentThread, actorId: string): boolean {
  return thread.visibility === 'shared' || thread.createdBy === actorId;
}

function authoredBy(
  messages: readonly StoredCommentMessage[],
  messageId: string,
): StoredCommentMessage | undefined {
  return messages.find((message) => message.id === messageId);
}

const BRAIN_READ_AUTHORITY_KEYS = { declared: 'project', view: 'project-view' } as const;
type BrainReadPermission = keyof typeof BRAIN_READ_AUTHORITY_KEYS;

function brainRead(access: BrainActionAccess, permission: BrainReadPermission) {
  return permission === 'view' ? access.requireView() : access.require();
}

type RequestCommentAuthorityContext = CommentsAuthorityContext & {
  readonly commentAuthorities: Map<string, Promise<BrainActionAuthority | undefined>>;
};
type ScopedCommentsContext = RequestCommentAuthorityContext & {
  readonly store: CommentsService;
  readonly mentionScope: CommentMentionScope;
};
type ScopedCommentsProviders = {
  [K in keyof Required<AuthorizedCommentsProviders>]: Required<AuthorizedCommentsProviders>[K] extends (
    context: CommentsAuthorityContext,
    ...args: infer Args
  ) => infer Result
    ? (context: ScopedCommentsContext, ...args: Args) => Result
    : never;
};

export function createCommentAuthorityContext(
  context: CommentsAuthorityContext,
): RequestCommentAuthorityContext {
  return { ...context, commentAuthorities: context.commentAuthorities ?? new Map() };
}

function commentAuthority(
  context: RequestCommentAuthorityContext,
  key: string,
  acquire: () => Promise<BrainActionAuthority | undefined>,
) {
  let pending = context.commentAuthorities.get(key);
  if (!pending) {
    pending = acquire().catch((error: unknown) => {
      context.commentAuthorities.delete(key);
      throw error;
    });
    context.commentAuthorities.set(key, pending);
  }
  return pending;
}

export function requireCommentAuthority(context: RequestCommentAuthorityContext, docId: string) {
  return commentAuthority(context, `document:${docId}`, async () => {
    const access = context.resourceAccess;
    if (!access?.documentAccess) return context.actionAccess?.require();
    return requireEffectiveDocumentAuthority(
      { ...access, documentAccess: access.documentAccess },
      context.actionAccess,
      () => ({ documentId: docId, exists: true }),
      'can_comment',
    );
  });
}

export function createAuthorizedCommentsProviders(
  options: AuthorizedCommentsOptions,
): AuthorizedCommentsProviders {
  const { store, documents } = options;
  const brainAuthority = async (
    context: ScopedCommentsContext,
    permission: BrainReadPermission,
  ): Promise<boolean> => {
    const access = context.actionAccess;
    if (context.resourceAccess?.scope === 'documents' || !access) return false;
    await commentAuthority(context, BRAIN_READ_AUTHORITY_KEYS[permission], () =>
      brainRead(access, permission),
    );
    return true;
  };

  const mutationStore = async (
    context: ScopedCommentsContext,
    docId: string,
  ): Promise<{ readonly ok: true; readonly store: CommentsService } | CommentsProviderFailure> => {
    if (!context.actionAccess && !context.resourceAccess?.documentAccess) {
      assertBrainMutationAuthority(undefined);
      if (context.writer === undefined) return { ok: true, store };
    }
    if (!store.withActionAuthority)
      return unavailable(new Error('Comment action enforcement is unavailable.'));
    const authority = await requireCommentAuthority(context, docId);
    context.resourceAccess?.documentAccess?.assertAvailable?.();
    return {
      ok: true,
      store: store.withActionAuthority(authority, context.mentionScope, context.writer),
    };
  };

  const invalidate = (thread: StoredCommentThread): void => {
    options.onMutationCommitted?.(
      thread.visibility === 'shared'
        ? { kind: 'workspace' }
        : { kind: 'principal', principalId: thread.createdBy },
    );
  };

  const report = (events: readonly CommentEvent[]): void => {
    for (const event of events) options.onCommentEvent?.(event);
  };

  const afterMutation = async <
    T extends { readonly ok: boolean; readonly thread?: StoredCommentThread },
  >(
    result: Promise<T>,
    knownThread?: StoredCommentThread,
  ): Promise<T> => {
    const settled = await result;
    if (settled.ok) {
      const thread = settled.thread ?? knownThread;
      if (thread !== undefined) invalidate(thread);
    }
    return settled;
  };

  const permissionFor = async (
    context: ScopedCommentsContext,
    docId: string,
  ): Promise<PermissionResult> => {
    let outcome: DocumentPermissionOutcome;
    try {
      if (context.resourceAccess?.documentAccess) await requireCommentAuthority(context, docId);
      outcome = await documents.resolve(context, docId);
    } catch (cause) {
      if (cause instanceof ORPCError) {
        if (cause.code === 'NOT_FOUND') return { ok: false, reason: 'denied' };
        if (PERMISSION_REFUSALS.has(cause.code))
          return { ok: false, reason: 'forbidden', refusal: cause };
        throw cause;
      }
      if (cause instanceof BrainActionDeniedError) throw cause;
      return { ok: false, reason: 'authority-unavailable', cause };
    }
    switch (outcome.outcome) {
      case 'view':
      case 'edit':
        return { ok: true, permission: outcome.outcome };
      case 'none':
        return { ok: false, reason: 'denied' };
      case 'unavailable':
        return { ok: false, reason: 'authority-unavailable', cause: outcome.cause };
    }
  };

  const documentGate = async (
    context: ScopedCommentsContext,
    docId: string,
  ): Promise<{ ok: true; permission: DocumentPermission } | CommentsProviderFailure> => {
    const permission = await permissionFor(context, docId);
    if (permission.ok) return permission;
    return permission.reason === 'forbidden'
      ? { ok: false, reason: 'forbidden', refusal: permission.refusal }
      : permission.reason === 'denied'
        ? DOCUMENT_NOT_FOUND
        : unavailable(permission.cause);
  };

  const threadGate = async (
    context: ScopedCommentsContext,
    threadId: string,
  ): Promise<ThreadGateResult> => {
    const found = await context.store.read({ threadId });
    if (!found.ok) return found;
    if (!visibleTo(found.thread, context.actor.id)) return THREAD_NOT_FOUND;
    const permission = await permissionFor(context, found.thread.documentId);
    if (permission.ok) return { ok: true, thread: found.thread, permission: permission.permission };
    return permission.reason === 'forbidden'
      ? { ok: false, reason: 'forbidden', refusal: permission.refusal }
      : permission.reason === 'denied'
        ? THREAD_NOT_FOUND
        : unavailable(permission.cause);
  };

  const editableThread = async (
    context: ScopedCommentsContext,
    threadId: string,
  ): Promise<ThreadGateResult> => {
    const gate = await threadGate(context, threadId);
    if (!gate.ok) return gate;
    return context.actionAccess ||
      context.resourceAccess?.documentAccess ||
      gate.permission === 'edit'
      ? gate
      : FORBIDDEN;
  };

  const ownMessage = async (
    context: ScopedCommentsContext,
    command: { threadId: string; messageId: string },
  ): Promise<ThreadGateResult> => {
    const gate = await editableThread(context, command.threadId);
    if (!gate.ok) return gate;
    const message = authoredBy(gate.thread.messages, command.messageId);
    if (message === undefined) return MESSAGE_NOT_FOUND;
    return message.createdBy === context.actor.id ? gate : NOT_AUTHOR;
  };

  const visibleThreads = async (
    context: ScopedCommentsContext,
    command: ListCommentThreadsCommand,
  ): Promise<
    | { ok: true; threads: readonly StoredCommentThread[]; nextCursor: string | null }
    | CommentsProviderFailure
  > => {
    if (
      context.resourceAccess?.documentAccess &&
      command.documentId === undefined &&
      !(await brainAuthority(context, 'declared'))
    )
      return FORBIDDEN;
    const after = command.cursor === undefined ? undefined : decodeCommentCursor(command.cursor);
    if (command.cursor !== undefined && after === undefined)
      return { ok: false, reason: 'invalid-cursor' };
    if (command.documentId !== undefined) {
      const gate = await documentGate(context, command.documentId);
      if (!gate.ok) return gate;
    }
    const permissions = new Map<string, PermissionResult>();
    const found: StoredCommentThread[] = [];
    const batchSize = command.limit === undefined ? undefined : command.limit + 1;
    const filled = () => command.limit !== undefined && found.length > command.limit;
    let position = after;
    let exhausted = false;
    let interrupted = false;
    let batches = 0;
    while (
      !exhausted &&
      !interrupted &&
      !filled() &&
      (found.length === 0 || batches < COMMENT_LIST_SCAN_BATCHES)
    ) {
      command.signal?.throwIfAborted();
      batches += 1;
      const scanned = await context.store.list({
        documentId: command.documentId,
        status: command.status,
        viewer: context.actor.id,
        ...(position === undefined ? {} : { after: position }),
        ...(batchSize === undefined ? {} : { limit: batchSize }),
      });
      if (!scanned.ok) return scanned;
      exhausted = batchSize === undefined || scanned.threads.length < batchSize;
      const lastScanned = scanned.threads.at(-1);
      if (lastScanned)
        position = { createdAt: Date.parse(lastScanned.createdAt), threadId: lastScanned.id };
      command.signal?.throwIfAborted();
      const unchecked = [...new Set(scanned.threads.map((thread) => thread.documentId))].filter(
        (docId) => !permissions.has(docId),
      );
      for (const [docId, permission] of await Promise.all(
        unchecked.map(async (docId) => [docId, await permissionFor(context, docId)] as const),
      ))
        permissions.set(docId, permission);
      for (const thread of scanned.threads) {
        if (filled()) break;
        const permission = permissions.get(thread.documentId);
        if (permission && !permission.ok && permission.reason === 'authority-unavailable') {
          if (command.limit === undefined || !found.length) return unavailable(permission.cause);
          log.warn(
            { docId: thread.documentId, err: permission.cause },
            'Comment page ended early: permission unavailable',
          );
          interrupted = true;
          break;
        }
        if (permission?.ok && visibleTo(thread, context.actor.id)) found.push(thread);
      }
    }
    if (command.limit === undefined) return { ok: true, threads: found, nextCursor: null };
    const threads = found.slice(0, command.limit);
    const last = threads.at(-1);
    const continues = filled() || !exhausted || interrupted;
    return { ok: true, threads, nextCursor: continues && last ? commentCursor(last) : null };
  };

  const visibleCounts = async (
    context: ScopedCommentsContext,
    command: ListCommentThreadsCommand,
  ) => {
    if (command.documentId !== undefined) {
      const gate = await documentGate(context, command.documentId);
      if (!gate.ok) return gate;
    }
    command.signal?.throwIfAborted();
    const result = await context.store.countByDocument({
      documentId: command.documentId,
      status: command.status,
      viewer: context.actor.id,
    });
    if (!result.ok) return result;
    command.signal?.throwIfAborted();
    const checked = await Promise.all(
      result.counts.map(async (counts) => ({
        counts,
        permission: await permissionFor(context, counts.docId),
      })),
    );
    let open = 0;
    let resolved = 0;
    for (const { counts, permission } of checked) {
      if (permission.ok) {
        open += counts.open;
        resolved += counts.resolved;
      } else if (permission.reason === 'authority-unavailable')
        return unavailable(permission.cause);
    }
    return { ok: true as const, open, resolved };
  };

  const providers = {
    list: async (context, command) => {
      const page = await visibleThreads(context, command);
      if (!page.ok || command.includeTotalCount !== true) return page;
      const counts = await visibleCounts(context, command);
      if (!counts.ok) return counts;
      return { ...page, totalCount: counts.open + counts.resolved };
    },

    counts: async (context, command) => {
      const counts = await visibleCounts(context, { documentId: command.docId });
      if (!counts.ok) return counts;
      return {
        ok: true,
        counts: { docId: command.docId, open: counts.open, resolved: counts.resolved },
      };
    },

    threadPassages: async (context, threads) => {
      const byDoc = new Map<string, StoredCommentThread[]>();
      for (const thread of threads) {
        if (thread.target.kind !== 'text' || !visibleTo(thread, context.actor.id)) continue;
        byDoc.set(thread.documentId, [...(byDoc.get(thread.documentId) ?? []), thread]);
      }
      const passages = new Map<string, ServedCommentThreadPassage>();
      const read = options.readPersistedPassages;
      if (byDoc.size === 0 || !read) return { ok: true, passages };
      for (const [docId, docThreads] of byDoc) {
        const permission = await permissionFor(context, docId);
        if (!permission.ok) {
          if (permission.reason === 'authority-unavailable')
            log.warn(
              { docId, err: permission.cause },
              'Comment passages skipped: permission unavailable',
            );
          continue;
        }
        try {
          const found = await read(
            docId,
            docThreads.map(({ id, target }) => ({ threadId: id, target })),
          );
          for (const thread of docThreads) passages.set(thread.id, passageFor(found, thread.id));
        } catch (error) {
          log.warn({ docId, err: error }, 'Comment passages skipped: document read failed');
        }
      }
      return { ok: true, passages };
    },

    applyOperation: async (context, operation) => {
      if (!store.applyOperation)
        return unavailable(new Error('Comment operations are unavailable.'));
      if (exceedsCommentLimits(operation)) return TOO_LARGE;
      let edited: StoredCommentThread | undefined;
      let docId: string;
      if (operation.kind === 'create') {
        docId = operation.payload.documentId;
        const gate = await documentGate(context, operation.payload.documentId);
        if (!gate.ok) return gate;
        if (
          !context.actionAccess &&
          !context.resourceAccess?.documentAccess &&
          gate.permission !== 'edit'
        )
          return FORBIDDEN;
      } else if (operation.kind === 'reply') {
        const gate = await editableThread(context, operation.threadId);
        if (!gate.ok) return gate;
        docId = gate.thread.documentId;
      } else {
        const gate = await ownMessage(context, operation);
        if (!gate.ok) return gate;
        edited = gate.thread;
        docId = gate.thread.documentId;
      }
      const scoped = await mutationStore(context, docId);
      if (!scoped.ok) return scoped;
      if (!scoped.store.applyOperation)
        return unavailable(new Error('Comment operations are unavailable.'));
      const startedAt = Date.now();
      const result = await scoped.store.applyOperation(context.actor.id, operation);
      if ('state' in result) {
        reportCommentsTransition('operation', {
          trigger: operation.kind,
          from: 'requested',
          to: result.state,
          durationMs: Date.now() - startedAt,
        });
        if (result.state === 'applied') invalidate(result.thread);
        const { messageId } = commentOperationTarget(operation);
        report(
          edited === undefined
            ? messageEvents(
                operation.kind === 'create' ? 'created' : 'replied',
                result.thread,
                (message) =>
                  message.id === resourceIdFromUuid('commentMessage', operation.operationId),
                context.actor.id,
                result.committedBy,
              )
            : editEvents(edited, result.thread, messageId, eventActor(context)),
        );
      }
      return result;
    },

    read: async (context, command) => {
      const gate = await threadGate(context, command.threadId);
      return gate.ok ? { ok: true, thread: gate.thread } : gate;
    },

    update: async (context, command) => {
      const gate = await editableThread(context, command.threadId);
      if (!gate.ok) return gate;
      const scoped = await mutationStore(context, gate.thread.documentId);
      if (!scoped.ok) return scoped;
      const event = threadStatusEventFor(command.status);
      const startedAt = Date.now();
      const settled = await (event === 'resolve'
        ? scoped.store.resolve({ threadId: command.threadId })
        : scoped.store.reopen({ threadId: command.threadId }));
      if (!settled.ok) return settled;
      reportCommentsTransition('thread_status', {
        trigger: event,
        from: settled.from,
        to: settled.thread.status,
        durationMs: Date.now() - startedAt,
      });
      if (settled.step.kind === 'move') {
        invalidate(settled.thread);
        report([statusEvent(gate.thread, settled.thread, eventActor(context))]);
      }
      return { ok: true, thread: settled.thread };
    },

    deleteThread: async (context, command) => {
      const gate = await editableThread(context, command.threadId);
      if (!gate.ok) return gate;
      if (gate.thread.createdBy !== context.actor.id) return NOT_AUTHOR;
      const scoped = await mutationStore(context, gate.thread.documentId);
      if (!scoped.ok) return scoped;
      const deleted = await afterMutation(
        scoped.store.deleteThread(context.actor.id, command),
        gate.thread,
      );
      if (deleted.ok) report([threadDeletedEvent(gate.thread, eventActor(context))]);
      return deleted;
    },

    editMessage: async (context, command) => {
      if (commentTextLength(command.body) > COMMENT_BODY_MAX_LENGTH) return TOO_LARGE;
      const gate = await ownMessage(context, command);
      if (!gate.ok) return gate;
      const scoped = await mutationStore(context, gate.thread.documentId);
      if (!scoped.ok) return scoped;
      const edited = await afterMutation(scoped.store.editMessage(context.actor.id, command));
      if (edited.ok)
        report(editEvents(gate.thread, edited.thread, command.messageId, eventActor(context)));
      return edited;
    },

    deleteMessage: async (context, command) => {
      const gate = await ownMessage(context, command);
      if (!gate.ok) return gate;
      const scoped = await mutationStore(context, gate.thread.documentId);
      if (!scoped.ok) return scoped;
      const deleted = await afterMutation(scoped.store.deleteMessage(context.actor.id, command));
      if (deleted.ok)
        report([messageDeletedEvent(deleted.thread, command.messageId, eventActor(context))]);
      return deleted;
    },
  } satisfies ScopedCommentsProviders;

  const scopedContext = (context: CommentsAuthorityContext): ScopedCommentsContext => {
    const mentionScope: CommentMentionScope =
      context.resourceAccess?.scope === 'documents' ? 'document' : 'project';
    const scopedStore =
      mentionScope === 'document'
        ? store.withActionAuthority?.(undefined, mentionScope, context.writer)
        : store;
    if (!scopedStore)
      throw new ORPCError('SERVICE_UNAVAILABLE', {
        message: 'Comment scope enforcement is unavailable',
      });
    return { ...createCommentAuthorityContext(context), store: scopedStore, mentionScope };
  };

  const protectedRead =
    <Args extends unknown[], Result>(
      read: (context: ScopedCommentsContext, ...args: Args) => MaybePromise<Result>,
      permission: BrainReadPermission = 'declared',
    ) =>
    async (context: CommentsAuthorityContext, ...args: Args): Promise<Result> => {
      const checked = scopedContext(context);
      if (context.resourceAccess?.documentAccess)
        await context.resourceAccess.documentAccess.assertRequestCurrent();
      else {
        const access = context.actionAccess;
        if (access)
          await commentAuthority(checked, BRAIN_READ_AUTHORITY_KEYS[permission], () =>
            brainRead(access, permission),
          );
      }
      const result = await read(checked, ...args);
      for (const pending of checked.commentAuthorities.values()) (await pending)?.assertCurrent();
      return result;
    };

  const protectedMutation =
    <Args extends unknown[], Result>(
      mutate: (context: ScopedCommentsContext, ...args: Args) => Promise<Result>,
    ) =>
    async (context: CommentsAuthorityContext, ...args: Args): Promise<Result> => {
      await context.resourceAccess?.documentAccess?.assertRequestCurrent();
      return mutate(scopedContext(context), ...args);
    };

  return {
    applyOperation: protectedMutation(providers.applyOperation),
    update: protectedMutation(providers.update),
    deleteThread: protectedMutation(providers.deleteThread),
    editMessage: protectedMutation(providers.editMessage),
    deleteMessage: protectedMutation(providers.deleteMessage),
    list: protectedRead(providers.list),
    counts: protectedRead(providers.counts),
    read: protectedRead(providers.read),
    threadPassages: protectedRead(providers.threadPassages),
  } satisfies Required<AuthorizedCommentsProviders>;
}
