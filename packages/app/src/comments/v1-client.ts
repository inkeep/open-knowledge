import type {
  CommentMessage,
  CommentMessageInput,
  CommentOperation,
  CommentTarget,
  CommentThread,
  CommentThreadStatus,
  CommentVisibility,
  UpdateCommentThreadRequest,
} from '@inkeep/openknowledge-core/comments-api';
import {
  CommentThreadAnswerSchema,
  commentThreadFilledIn,
} from '@inkeep/openknowledge-core/comments-api';
import {
  classifyPublicApiError,
  decodeRefusal,
  type PublicApiClientOptions,
  type PublicApiErrorKind,
  type PublicApiErrorSource,
  paginate,
  publicApiCallNotSent,
  publicApiResponseIssueFields,
  readingOwnIdFrom,
  retryAfterMs,
} from '@inkeep/openknowledge-core/public-api';
import { z } from 'zod';
import { BrainApiUnavailableError, connectBrainApi } from '@/lib/brain-api-support';
import type {
  BrainApiReadBinding,
  BrainBrainPin,
  BrainRequestScope,
} from '@/lib/public-api-client';
import {
  answerIssueFields,
  type PublicApiCall,
  type PublicApiFailurePair,
  publicApiCall,
  publicApiFailureReason,
  type SharedPublicApiFailureReason,
  unreadableAnswerFacts,
  warnUnlabelledPublicApiFailure,
  warnUnreadablePublicApiResponse,
} from '@/lib/public-api-failure';

type CommentsFailureReason =
  | SharedPublicApiFailureReason
  | 'not-found'
  | 'invalid-request'
  | 'state-invalid'
  | 'request-failed'
  | 'project-storage-full'
  | 'not-author';

export interface CommentsFailure {
  readonly ok: false;
  readonly reason: CommentsFailureReason;
  readonly status: number | null;
  readonly source: PublicApiErrorSource;
  readonly retryAfterMs?: number;
}

export type CommentsResult<Value> = { readonly ok: true; readonly value: Value } | CommentsFailure;

function failure(
  reason: CommentsFailureReason,
  status: number | null,
  source: PublicApiErrorSource,
  retryAfterMs: number | null = null,
): CommentsFailure {
  return {
    ok: false,
    reason,
    status,
    source,
    ...(retryAfterMs === null ? {} : { retryAfterMs }),
  };
}

const COMMENTS_REASONS: ReadonlyMap<
  PublicApiErrorKind,
  'not-found' | 'state-invalid' | 'invalid-request'
> = new Map([
  ['not-found', 'not-found'],
  ['conflict', 'state-invalid'],
  ['precondition-failed', 'invalid-request'],
  ['invalid-request', 'invalid-request'],
  ['payload-too-large', 'invalid-request'],
  ['unsupported-media-type', 'invalid-request'],
]);

type Validation = PublicApiClientOptions['validation'];

const CALLS = {
  list: publicApiCall((api) => api.brains.comments.list),
  create: publicApiCall((api) => api.brains.comments.create),
  get: publicApiCall((api) => api.brains.comments.get),
  update: publicApiCall((api) => api.brains.comments.update),
  delete: publicApiCall((api) => api.brains.comments.delete),
  reply: publicApiCall((api) => api.brains.comments.messages.create),
  editMessage: publicApiCall((api) => api.brains.comments.messages.update),
  deleteMessage: publicApiCall((api) => api.brains.comments.messages.delete),
};

class UnreadableAnswer extends Error {
  readonly facts: PublicApiFailurePair;
  readonly fields: readonly string[];

  constructor(facts: PublicApiFailurePair, fields: readonly string[]) {
    super('The answer did not carry the fields this client reads.');
    this.facts = facts;
    this.fields = fields;
  }
}

function publicFailure(
  call: PublicApiCall,
  error: unknown,
  retryAfterMs: number | null,
): CommentsFailure {
  if (error instanceof UnreadableAnswer) {
    warnUnreadablePublicApiResponse('comments', call.procedure, null, error.fields);
    return failure(
      publicApiFailureReason(error.facts, COMMENTS_REASONS, call),
      null,
      error.facts.source,
    );
  }
  const classification = classifyPublicApiError(error);
  const { kind, source, status } = classification;
  if (source === 'api' && kind === 'storage-full')
    return failure('project-storage-full', status, source);
  if (
    classification.source === 'api' &&
    kind === 'forbidden' &&
    decodeRefusal(classification.data).reason === 'not_author'
  )
    return failure('not-author', status, source);
  if (kind === 'malformed-response') {
    warnUnreadablePublicApiResponse(
      'comments',
      call.procedure,
      status ?? null,
      publicApiResponseIssueFields(error),
    );
  }
  warnUnlabelledPublicApiFailure('comments', call.procedure, classification, error);
  return failure(
    publicApiFailureReason(classification, COMMENTS_REASONS, call),
    status ?? null,
    source,
    retryAfterMs,
  );
}

function retryAfter(response: Response): number | null {
  const wait = retryAfterMs(response.headers?.get('Retry-After'), Date.now());
  return wait === undefined ? null : Math.max(0, wait);
}

async function publicCall<Procedure, Value>(
  call: PublicApiCall<Procedure>,
  validation: Validation,
  run: (procedure: Procedure, brainId: string) => Promise<Value>,
  pin: BrainBrainPin = {},
): Promise<CommentsResult<Value>> {
  let paced: number | null = null;
  try {
    const { brainId, api } = await connectBrainApi(validation, {
      ...pin,
      observe: (response) => {
        paced = retryAfter(response);
      },
    }).catch((error: unknown) => {
      throw publicApiCallNotSent(error);
    });
    return { ok: true, value: await run(call.select(api), brainId) };
  } catch (error) {
    if (error instanceof BrainApiUnavailableError) return failure('unavailable', null, 'client');
    return publicFailure(call, error, paced);
  }
}

const AppliedThreadSchema = readingOwnIdFrom('threadId', z.object({ id: z.string().min(1) }));

const AppliedOperationSchema = z
  .object({ threadId: z.string().min(1) })
  .transform(({ threadId }) => ({ state: 'applied' as const, thread: { id: threadId } }));

const CreatedOperationSchema = AppliedThreadSchema.transform((thread) => ({
  state: 'applied' as const,
  thread,
}));

const CreatedThreadAnswerSchema = z
  .looseObject({ warnings: z.unknown().optional() })
  .transform(({ warnings: _warnings, ...thread }) => commentThreadFilledIn(thread))
  .pipe(CommentThreadAnswerSchema);

type AppliedAnswer = z.output<typeof AppliedOperationSchema>;

export type AppliedCommentOperation =
  | (AppliedAnswer & { readonly kind: 'create'; readonly created: CommentThread | null })
  | (AppliedAnswer & { readonly kind: 'reply' | 'edit' });

const ThreadMessagesSchema = readingOwnIdFrom(
  'threadId',
  z.object({
    id: z.string().min(1),
    messages: z.array(
      readingOwnIdFrom('messageId', z.object({ id: z.string().min(1), body: z.string() })),
    ),
  }),
);

export type CommentThreadMessages = z.output<typeof ThreadMessagesSchema>;

function readableAnswer<Schema extends z.ZodType>(
  schema: Schema,
  answer: unknown,
): z.output<Schema> {
  const parsed = schema.safeParse(answer);
  if (parsed.success) return parsed.data;
  throw new UnreadableAnswer(unreadableAnswerFacts(answer), answerIssueFields(parsed.error.issues));
}

export function listCommentThreads(
  request: {
    documentId?: string;
    status?: CommentThreadStatus;
  },
  options: {
    readonly signal?: AbortSignal;
    readonly onPage?: (threads: readonly CommentThread[]) => void;
  } = {},
): Promise<CommentsResult<readonly CommentThread[]>> {
  const { onPage, ...call } = options;
  return publicCall(CALLS.list, 'full', async (list, brainId) => {
    const threads: CommentThread[] = [];
    const nextPage = (input: Parameters<typeof list>[0]) => {
      if (input.cursor !== undefined) onPage?.([...threads]);
      return list(input, call);
    };
    for await (const thread of paginate(nextPage, { brainId: brainId, ...request }))
      threads.push(thread);
    return threads;
  });
}

export function createCommentThread(request: {
  docId: string;
  target: CommentTarget;
  visibility: CommentVisibility;
  body: string;
}): Promise<CommentsResult<CommentThread>> {
  return publicCall(CALLS.create, 'full', async (create, brainId) => {
    const { docId, ...rest } = request;
    return await create({
      brainId: brainId,
      documentId: docId,
      ...rest,
      idempotencyKey: crypto.randomUUID(),
    });
  });
}

export function applyCommentOperation(
  operation: CommentOperation,
  scope?: BrainRequestScope,
): Promise<CommentsResult<AppliedCommentOperation>> {
  switch (operation.kind) {
    case 'create':
      return publicCall(
        CALLS.create,
        'except-outputs',
        async (create, brainId) => {
          const answer = await create({
            brainId: brainId,
            ...operation.payload,
            idempotencyKey: operation.operationId,
          });
          const applied = readableAnswer(CreatedOperationSchema, answer);
          const created = CreatedThreadAnswerSchema.safeParse(answer);
          if (!created.success)
            warnUnreadablePublicApiResponse(
              'comments',
              CALLS.create.procedure,
              null,
              answerIssueFields(created.error.issues),
            );
          return {
            ...applied,
            kind: 'create' as const,
            created: created.success ? created.data : null,
          };
        },
        { scope },
      );
    case 'reply':
      return publicCall(
        CALLS.reply,
        'except-outputs',
        async (reply, brainId) => ({
          ...readableAnswer(
            AppliedOperationSchema,
            await reply({
              brainId: brainId,
              threadId: operation.threadId,
              ...operation.payload,
              idempotencyKey: operation.operationId,
            }),
          ),
          kind: 'reply' as const,
        }),
        { scope },
      );
    case 'edit':
      return publicCall(
        CALLS.editMessage,
        'except-outputs',
        async (editMessage, brainId) => ({
          ...readableAnswer(
            AppliedOperationSchema,
            await editMessage({
              brainId: brainId,
              threadId: operation.threadId,
              messageId: operation.messageId,
              ...operation.payload,
            }),
          ),
          kind: 'edit' as const,
        }),
        { scope },
      );
  }
}

export function readCommentThread(
  threadId: string,
  readBinding?: BrainApiReadBinding,
): Promise<CommentsResult<CommentThread>> {
  return publicCall(
    CALLS.get,
    'full',
    async (get, brainId) => await get({ brainId, threadId }),
    readBinding === undefined ? {} : { readBinding },
  );
}

export function readCommentThreadMessages(
  threadId: string,
): Promise<CommentsResult<CommentThreadMessages>> {
  return publicCall(CALLS.get, 'except-outputs', async (get, brainId) =>
    readableAnswer(ThreadMessagesSchema, await get({ brainId, threadId })),
  );
}

export function updateCommentThread(
  threadId: string,
  update: UpdateCommentThreadRequest,
): Promise<CommentsResult<CommentThread>> {
  return publicCall(
    CALLS.update,
    'full',
    async (updateThread, brainId) => await updateThread({ brainId: brainId, threadId, ...update }),
  );
}

export function deleteCommentThread(threadId: string): Promise<CommentsResult<string>> {
  return publicCall(
    CALLS.delete,
    'full',
    async (deleteThread, brainId) => (await deleteThread({ brainId: brainId, threadId })).id,
  );
}

export function replyToCommentThread(
  threadId: string,
  message: CommentMessageInput,
): Promise<CommentsResult<CommentMessage>> {
  return publicCall(
    CALLS.reply,
    'full',
    async (reply, brainId) =>
      await reply({
        brainId: brainId,
        threadId,
        ...message,
        idempotencyKey: crypto.randomUUID(),
      }),
  );
}

export function editCommentMessage(
  threadId: string,
  messageId: string,
  message: CommentMessageInput,
): Promise<CommentsResult<CommentMessage>> {
  return publicCall(
    CALLS.editMessage,
    'full',
    async (editMessage, brainId) =>
      await editMessage({ brainId: brainId, threadId, messageId, ...message }),
  );
}

export function deleteCommentMessage(
  threadId: string,
  messageId: string,
): Promise<CommentsResult<CommentMessage>> {
  return publicCall(
    CALLS.deleteMessage,
    'full',
    async (deleteMessage, brainId) =>
      await deleteMessage({ brainId: brainId, threadId, messageId }),
  );
}
