import {
  type CommentOperation,
  presentCommentMessage,
  presentCommentThread,
  type StoredCommentThread,
} from '@inkeep/openknowledge-core/comments-api';
import {
  BrainActionDeniedError,
  causeError,
  listPublicApiProcedures,
  publicApiContract,
} from '@inkeep/openknowledge-core/public-api';
import { resourceIdFromUuid } from '@inkeep/openknowledge-core/resource-ids';
import { implement, ORPCError, type ORPCErrorConstructorMap } from '@orpc/server';
import type { DocumentRequestAccess } from '../brain-action-authority.ts';
import {
  createCommentAuthorityContext,
  exceedsCommentLimits,
  requireCommentAuthority,
} from '../comments/authorization.ts';
import {
  type CommentsApiProviders,
  type CommentsAuthorityContext,
  type CommentsProviderFailure,
  isAgentCommentWriter,
} from '../comments/providers.ts';
import { checkAgentCommentTarget, commentPassageReader } from '../comments/quote-anchor.ts';
import { documentActionRefusal } from '../document-action-authority.ts';
import type { ResolvedClient, ResolvedPrincipal } from '../identity/principal-resolver.ts';
import type { WriterActor } from '../identity/resolve-actor.ts';
import type { DocumentReadService } from '../storage/document-read-service.ts';
import { type DocRegistry, QUARANTINED_PAGE_DETAIL } from '../storage/providers.ts';
import {
  type BrainAbandonedWorkOptions,
  type BrainAuthorizationOptions,
  type BrainRequestContext,
  brainAuthorization,
  brainHandlerOptions,
  brainOwnership,
  createBrainPublicApiHandler,
} from './brain-authorization.ts';
import type { BrainIdOptions } from './brain-id.ts';
import { BRAIN_NOT_FOUND_MESSAGE } from './brain-ownership.ts';
import { type BrainCallSemanticsOptions, callSemanticsOf } from './family.ts';
import { withFailureRecord, withoutRetryAfter } from './handler.ts';
import { publicApiOperations } from './host.ts';
import { localV1Routes } from './local-v1-routes.ts';
import type { AgentRunAttribution } from './operations.ts';

export interface BrainCommentsPublicApiOptions
  extends BrainIdOptions,
    BrainAuthorizationOptions,
    BrainAbandonedWorkOptions,
    BrainCallSemanticsOptions {
  readonly providers: CommentsApiProviders;
  readonly registry: Pick<DocRegistry, 'resolvePath' | 'pathForId'>;
  readonly documents: Pick<DocumentReadService, 'readDoc'>;
}

type CommentCreateErrors = ORPCErrorConstructorMap<
  (typeof publicApiContract.brains.comments.create)['~orpc']['errorMap']
>;
type CommentMessageDeleteErrors = ORPCErrorConstructorMap<
  (typeof publicApiContract.brains.comments.messages.delete)['~orpc']['errorMap']
>;
type CommentErrors = Pick<
  CommentCreateErrors,
  'NOT_FOUND' | 'BAD_REQUEST' | 'STORAGE_ERROR' | 'SERVICE_UNAVAILABLE'
> &
  Partial<
    Pick<CommentCreateErrors, 'PAYLOAD_TOO_LARGE' | 'IDEMPOTENCY_KEY_REUSED' | 'STORAGE_FULL'> &
      Pick<CommentMessageDeleteErrors, 'LAST_MESSAGE_NOT_DELETABLE'>
  >;

function unexpected(failure: CommentsProviderFailure): never {
  throw new Error(`Comment read failed with ${failure.reason}`);
}

interface CommentCallContext {
  readonly request: Request;
  readonly actor: CommentsAuthorityContext;
  readonly resourceAccess?: DocumentRequestAccess;
  readonly principal?: ResolvedPrincipal;
  readonly client?: ResolvedClient;
  readonly agent?: AgentRunAttribution;
  readonly writer?: WriterActor;
}

function caller(context: CommentCallContext) {
  return createCommentAuthorityContext({
    ...context.actor,
    resourceAccess: context.resourceAccess,
    ...(context.writer === undefined ? {} : { writer: context.writer }),
  });
}

function agentCall(context: CommentCallContext): boolean {
  return context.writer !== undefined && isAgentCommentWriter(context.writer);
}

const NOT_FOUND_RESOURCES = {
  'document-not-found': 'document',
  'thread-not-found': 'thread',
  'message-not-found': 'message',
} as const;

function providerFailure(errors: CommentErrors, failure: CommentsProviderFailure): never {
  switch (failure.reason) {
    case 'forbidden':
      throw failure.refusal ?? new ORPCError('FORBIDDEN', { message: 'Comment access denied' });
    case 'not-author':
      throw causeError('NOT_AUTHOR', {
        message: 'Only the author can change or delete this comment',
      });
    case 'document-not-found':
    case 'thread-not-found':
    case 'message-not-found':
      throw errors.NOT_FOUND({
        message: 'Comment resource not found',
        data: { resource: NOT_FOUND_RESOURCES[failure.reason] },
      });
    case 'mention-invalid':
      throw errors.BAD_REQUEST({ message: 'Invalid comment mention' });
    case 'too-large':
      if (!errors.PAYLOAD_TOO_LARGE) return unexpected(failure);
      throw errors.PAYLOAD_TOO_LARGE({
        message: 'Comment text is longer than a comment accepts',
        data: { committed: false },
      });
    case 'invalid-cursor':
      throw errors.BAD_REQUEST({ message: 'Invalid comment page cursor' });
    case 'operation-conflict':
      if (!errors.IDEMPOTENCY_KEY_REUSED) return unexpected(failure);
      throw errors.IDEMPOTENCY_KEY_REUSED({
        message:
          'This key is in use and the original comment could not be matched. Check the thread before trying again.',
      });
    case 'last-message':
      if (!errors.LAST_MESSAGE_NOT_DELETABLE) return unexpected(failure);
      throw errors.LAST_MESSAGE_NOT_DELETABLE({
        message: 'A thread keeps at least one message; delete the thread instead',
      });
    case 'stored-state-invalid':
      throw withFailureRecord(
        withoutRetryAfter(
          errors.STORAGE_ERROR({
            message: 'Stored comment data could not be read',
            data: { committed: false },
            cause: failure.cause,
          }),
        ),
      );
    case 'project-storage-full':
      if (!errors.STORAGE_FULL) return unexpected(failure);
      throw errors.STORAGE_FULL({
        message: failure.message,
        data: { committed: false },
        cause: failure.cause,
      });
    case 'authority-unavailable':
      throw errors.SERVICE_UNAVAILABLE({
        message: 'Comment authority unavailable',
        cause: failure.cause,
      });
  }
}

function unwrap<T>(errors: CommentErrors, result: ({ ok: true } & T) | CommentsProviderFailure): T {
  if (!result.ok) return providerFailure(errors, result);
  return result;
}

export const DOCUMENT_COMMENT_OPERATION_IDS: readonly string[] = listPublicApiProcedures({
  operation0: publicApiContract.brains.comments.list,
  operation1: publicApiContract.brains.comments.create,
  operation2: publicApiContract.brains.comments.get,
  operation3: publicApiContract.brains.comments.update,
  operation4: publicApiContract.brains.comments.delete,
  operation5: publicApiContract.brains.comments.messages.create,
  operation6: publicApiContract.brains.comments.messages.get,
  operation7: publicApiContract.brains.comments.messages.update,
  operation8: publicApiContract.brains.comments.messages.delete,
}).map((entry) => entry.route.operationId);

export function createBrainCommentsPublicApi(options: BrainCommentsPublicApiOptions) {
  const os = implement(localV1Routes.comments.contract).$context<BrainRequestContext>();
  const authorized = brainAuthorization(options, DOCUMENT_COMMENT_OPERATION_IDS);
  const api = os
    .use(authorized)
    .use(brainOwnership(options))
    .use(callSemanticsOf(options))
    .use(async ({ next, errors }) => {
      try {
        return await next();
      } catch (cause) {
        const refusal = documentActionRefusal(cause);
        if (
          !(refusal instanceof ORPCError) ||
          refusal.defined ||
          !(refusal.cause instanceof BrainActionDeniedError)
        )
          throw cause;
        if (refusal.code === 'NOT_FOUND')
          throw errors.NOT_FOUND({ message: 'Comment resource not found', cause });
        throw refusal;
      }
    })
    .use(async ({ next, errors, context }) => {
      try {
        return await next();
      } catch (cause) {
        if (
          cause instanceof ORPCError &&
          cause.code === 'NOT_FOUND' &&
          cause.data?.resource !== 'message' &&
          context.resourceAccess?.scope === 'documents'
        )
          throw errors.NOT_FOUND({
            message: BRAIN_NOT_FOUND_MESSAGE,
            data: { resource: 'brain' },
            cause,
          });
        throw cause;
      }
    });
  const readPassage = commentPassageReader(options.registry, options.documents);

  const documentIdAt = (errors: CommentErrors, path: string): string => {
    const resolved = options.registry.resolvePath(path);
    if (!resolved.ok) providerFailure(errors, { ok: false, reason: 'document-not-found' });
    return resolved.id;
  };

  const documentId = (
    errors: CommentErrors,
    input: { readonly documentId?: string; readonly path?: string },
  ): string | undefined =>
    input.path === undefined ? input.documentId : documentIdAt(errors, input.path);

  const assertAgentTarget = async (
    errors: CommentErrors,
    context: CommentCallContext,
    who: ReturnType<typeof caller>,
    operation: Extract<CommentOperation, { kind: 'create' }>,
  ): Promise<void> => {
    if (!agentCall(context)) return;
    const { documentId: docId, target } = operation.payload;
    let authority: Awaited<ReturnType<typeof requireCommentAuthority>>;
    try {
      authority = await requireCommentAuthority(who, docId);
    } catch (error) {
      if (error instanceof ORPCError && error.code === 'NOT_FOUND')
        providerFailure(errors, { ok: false, reason: 'document-not-found' });
      throw error;
    }
    if (exceedsCommentLimits(operation))
      providerFailure(errors, { ok: false, reason: 'too-large' });
    const result = await checkAgentCommentTarget(docId, target, readPassage);
    authority?.assertCurrent();
    switch (result) {
      case 'ok':
        return;
      case 'quote-required':
        throw errors.BAD_REQUEST({
          message: 'A text comment needs the exact passage in target.quote',
        });
      case 'passage-not-found':
        throw causeError('COMMENT_PASSAGE_NOT_FOUND', {
          message:
            'The passage was not found uniquely in the document. Add nearby prefix or suffix text if it appears more than once',
        });
      case 'quarantined':
        throw errors.BAD_REQUEST({
          message: `The document can no longer be read. ${QUARANTINED_PAGE_DETAIL}`,
        });
      case 'unavailable':
        throw errors.SERVICE_UNAVAILABLE({ message: 'The document could not be read' });
    }
  };

  const alreadyCreated = async (
    who: ReturnType<typeof caller>,
    operationId: string,
  ): Promise<boolean> => {
    const threadId = resourceIdFromUuid('commentThread', operationId);
    return (await options.providers.read(who, { threadId })).ok;
  };

  const withPassages = async (
    errors: CommentErrors,
    who: ReturnType<typeof caller>,
    threads: readonly StoredCommentThread[],
  ) => {
    const read =
      options.providers.threadPassages === undefined
        ? undefined
        : unwrap(errors, await options.providers.threadPassages(who, threads));
    return threads.map((thread) => ({
      ...presentCommentThread(thread, options.projectId),
      passage: read?.passages.get(thread.id) ?? null,
    }));
  };

  const withPassage = async (
    errors: CommentErrors,
    who: ReturnType<typeof caller>,
    thread: StoredCommentThread,
  ) => {
    const [read] = await withPassages(errors, who, [thread]);
    return read ?? { ...presentCommentThread(thread, options.projectId), passage: null };
  };

  const presentedMessage = (
    errors: CommentErrors,
    thread: StoredCommentThread,
    matches: (message: StoredCommentThread['messages'][number]) => boolean,
  ) => {
    const message = thread.messages.find(matches);
    if (message === undefined)
      return providerFailure(errors, { ok: false, reason: 'message-not-found' });
    return presentCommentMessage(message, options.projectId, thread.documentId);
  };

  const applyOperation = (errors: CommentErrors) => {
    const apply = options.providers.applyOperation;
    if (!apply)
      throw withoutRetryAfter(
        errors.SERVICE_UNAVAILABLE({ message: 'Comment operations unavailable' }),
      );
    return apply;
  };

  const router = os.router({
    brains: {
      comments: {
        list: api.brains.comments.list.handler(async ({ context, input, errors, signal }) => {
          const who = caller(context);
          const { threads, nextCursor, totalCount } = unwrap(
            errors,
            await options.providers.list(who, {
              documentId: documentId(errors, input),
              status: input.status,
              cursor: input.cursor,
              limit: input.limit,
              includeTotalCount: input.includeTotalCount,
              signal,
            }),
          );
          return {
            items: await withPassages(errors, who, threads),
            nextCursor,
            ...(totalCount === undefined ? {} : { totalCount }),
          };
        }),
        create: api.brains.comments.create.handler(async ({ context, input, errors }) => {
          const apply = applyOperation(errors);
          const who = caller(context);
          const docId = documentId(errors, input);
          if (docId === undefined)
            throw errors.BAD_REQUEST({
              message: 'Pass exactly one of documentId or path',
            });
          const operation = {
            kind: 'create' as const,
            operationId: input.idempotencyKey ?? crypto.randomUUID(),
            payload: {
              documentId: docId,
              target: input.target,
              visibility: input.visibility,
              body: input.body,
            },
          };
          if (
            agentCall(context) &&
            (input.idempotencyKey === undefined ||
              !(await alreadyCreated(who, operation.operationId)))
          )
            await assertAgentTarget(errors, context, who, operation);
          const result = await apply(who, operation);
          if ('ok' in result) return providerFailure(errors, result);
          return withPassage(errors, who, result.thread);
        }),
        get: api.brains.comments.get.handler(async ({ context, input, errors }) => {
          const who = caller(context);
          const { thread } = unwrap(
            errors,
            await options.providers.read(who, { threadId: input.threadId }),
          );
          return withPassage(errors, who, thread);
        }),
        update: api.brains.comments.update.handler(async ({ context, input, errors }) => {
          const who = caller(context);
          const { thread } = unwrap(
            errors,
            await options.providers.update(who, {
              threadId: input.threadId,
              status: input.status,
            }),
          );
          return withPassage(errors, who, thread);
        }),
        delete: api.brains.comments.delete.handler(async ({ context, input, errors }) => {
          const who = caller(context);
          const current = unwrap(
            errors,
            await options.providers.read(who, { threadId: input.threadId }),
          );
          const { passage } = await withPassage(errors, who, current.thread);
          const { thread } = unwrap(
            errors,
            await options.providers.deleteThread(who, { threadId: input.threadId }),
          );
          return { ...presentCommentThread(thread, options.projectId), passage };
        }),
        messages: {
          create: api.brains.comments.messages.create.handler(
            async ({ context, input, errors }) => {
              const apply = applyOperation(errors);
              const who = caller(context);
              const operationId = input.idempotencyKey ?? crypto.randomUUID();
              const result = await apply(who, {
                kind: 'reply',
                operationId,
                threadId: input.threadId,
                payload: { body: input.body },
              });
              if ('ok' in result) return providerFailure(errors, result);
              if (result.replayedMessage !== undefined)
                return presentCommentMessage(
                  result.replayedMessage,
                  options.projectId,
                  result.thread.documentId,
                );
              const messageId = resourceIdFromUuid('commentMessage', operationId);
              return presentedMessage(errors, result.thread, ({ id }) => id === messageId);
            },
          ),
          get: api.brains.comments.messages.get.handler(async ({ context, input, errors }) => {
            const { thread } = unwrap(
              errors,
              await options.providers.read(caller(context), { threadId: input.threadId }),
            );
            return presentedMessage(errors, thread, ({ id }) => id === input.messageId);
          }),
          update: api.brains.comments.messages.update.handler(
            async ({ context, input, errors }) => {
              const who = caller(context);
              const { thread } = unwrap(
                errors,
                await options.providers.editMessage(who, {
                  threadId: input.threadId,
                  messageId: input.messageId,
                  body: input.body,
                }),
              );
              return presentedMessage(errors, thread, ({ id }) => id === input.messageId);
            },
          ),
          delete: api.brains.comments.messages.delete.handler(
            async ({ context, input, errors }) => {
              const { thread, message } = unwrap(
                errors,
                await options.providers.deleteMessage(caller(context), {
                  threadId: input.threadId,
                  messageId: input.messageId,
                }),
              );
              return presentCommentMessage(message, options.projectId, thread.documentId);
            },
          ),
        },
      },
    },
  });

  const handler = createBrainPublicApiHandler(router, authorized, brainHandlerOptions(options));
  return publicApiOperations(handler);
}
