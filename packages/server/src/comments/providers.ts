import { createHash } from 'node:crypto';
import type {
  CommentMessageRef,
  CommentOperation,
  CommentOperationResult,
  CommentsServiceFailure,
  CommentThreadCounts,
  CommentThreadRef,
  CommentWriter,
  EditCommentMessageRequest,
  ListCommentThreadsRequest,
  ServedCommentThreadPassage,
  StoredCommentMessage,
  StoredCommentThread,
  UpdateCommentThreadRequest,
} from '@inkeep/openknowledge-core/comments-api';
import { presentCredit } from '@inkeep/openknowledge-core/utils/identity';
import type { ORPCError } from '@orpc/server';
import type {
  BrainActionAccess,
  BrainActionAuthority,
  DocumentRequestAccess,
} from '../brain-action-authority.ts';

type MaybePromise<T> = T | Promise<T>;

export type CommentMentionScope = 'project' | 'document';

export function agentCommentAuthorId(ownerId: string, clientId: string | null | undefined): string {
  const client = clientId ?? 'unidentified-client';
  return `agent-${createHash('sha256').update(`${ownerId}\0${client}`).digest('hex').slice(0, 32)}`;
}

export function isAgentCommentWriter(writer: CommentWriter): boolean {
  if (writer.connectionType === 'system') return false;
  const write = {
    principalId: writer.principalId,
    actorClientId: writer.clientId,
    actorConnectionType: writer.connectionType,
    actorSessionName: writer.sessionName,
  };
  return presentCredit({ kind: 'attributed', write }, { personOf: () => undefined }).actor !== null;
}

export interface CommentsAuthorityContext {
  readonly workspaceId: string;
  readonly commentAuthorities?: Map<string, Promise<BrainActionAuthority | undefined>>;
  readonly actionAccess?: BrainActionAccess;
  readonly resourceAccess?: DocumentRequestAccess;
  readonly actor: { readonly kind: 'principal'; readonly id: string };
  readonly writer?: CommentWriter;
}

export type CommentsAuthorityResult =
  | { readonly outcome: 'resolved'; readonly context: CommentsAuthorityContext }
  | { readonly outcome: 'anonymous' }
  | { readonly outcome: 'refused' }
  | { readonly outcome: 'forbidden' }
  | { readonly outcome: 'unavailable'; readonly cause?: unknown };

export type CommentsProviderFailure =
  | CommentsServiceFailure
  | {
      readonly ok: false;
      readonly reason: 'forbidden';
      readonly refusal?: ORPCError<string, unknown>;
    }
  | { readonly ok: false; readonly reason: 'not-author' }
  | { readonly ok: false; readonly reason: 'too-large' }
  | { readonly ok: false; readonly reason: 'invalid-cursor' };

export type CommentThreadProviderResult =
  | { readonly ok: true; readonly thread: StoredCommentThread }
  | CommentsProviderFailure;

export type CommentThreadListProviderResult =
  | {
      readonly ok: true;
      readonly threads: readonly StoredCommentThread[];
      readonly nextCursor: string | null;
      readonly totalCount?: number;
    }
  | CommentsProviderFailure;

export type CommentThreadCountsProviderResult =
  | { readonly ok: true; readonly counts: CommentThreadCounts }
  | CommentsProviderFailure;

export type CommentThreadDeletionProviderResult =
  | { readonly ok: true; readonly thread: StoredCommentThread }
  | CommentsProviderFailure;

export type CommentMessageDeletionProviderResult =
  | {
      readonly ok: true;
      readonly thread: StoredCommentThread;
      readonly message: StoredCommentMessage;
    }
  | CommentsProviderFailure;

export type CommentThreadPassagesResult =
  | { readonly ok: true; readonly passages: ReadonlyMap<string, ServedCommentThreadPassage> }
  | CommentsProviderFailure;

export type ListCommentThreadsCommand = ListCommentThreadsRequest & {
  readonly cursor?: string;
  readonly limit?: number;
  readonly includeTotalCount?: boolean;
  readonly signal?: AbortSignal;
};

export interface CommentsApiProviders {
  threadPassages?(
    context: CommentsAuthorityContext,
    threads: readonly StoredCommentThread[],
  ): Promise<CommentThreadPassagesResult>;
  list(
    context: CommentsAuthorityContext,
    command: ListCommentThreadsCommand,
  ): MaybePromise<CommentThreadListProviderResult>;
  counts(
    context: CommentsAuthorityContext,
    command: { readonly docId: string },
  ): MaybePromise<CommentThreadCountsProviderResult>;
  applyOperation?(
    context: CommentsAuthorityContext,
    operation: CommentOperation,
  ): MaybePromise<CommentOperationResult | CommentsProviderFailure>;
  read(
    context: CommentsAuthorityContext,
    command: CommentThreadRef,
  ): MaybePromise<CommentThreadProviderResult>;
  update(
    context: CommentsAuthorityContext,
    command: CommentThreadRef & UpdateCommentThreadRequest,
  ): MaybePromise<CommentThreadProviderResult>;
  deleteThread(
    context: CommentsAuthorityContext,
    command: CommentThreadRef,
  ): MaybePromise<CommentThreadDeletionProviderResult>;
  editMessage(
    context: CommentsAuthorityContext,
    command: EditCommentMessageRequest,
  ): MaybePromise<CommentThreadProviderResult>;
  deleteMessage(
    context: CommentsAuthorityContext,
    command: CommentMessageRef,
  ): MaybePromise<CommentMessageDeletionProviderResult>;
}
