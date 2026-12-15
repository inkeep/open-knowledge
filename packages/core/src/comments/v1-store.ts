import type { CommentOperation, CommentOperationResult } from './operations.ts';
import type { ThreadStatusState, ThreadStatusStep } from './thread-status-machine.ts';
import type {
  CommentMentionCandidate,
  CommentMentionPerson,
  CommentMessageRef,
  CommentThreadCounts,
  CommentThreadRef,
  CreateCommentThreadRequest,
  EditCommentMessageRequest,
  ListCommentThreadsRequest,
  ReplyToCommentThreadRequest,
  StoredCommentMessage,
  StoredCommentThread,
} from './v1-contract.ts';

export type CommentsServiceFailure =
  | { readonly ok: false; readonly reason: 'document-not-found' }
  | { readonly ok: false; readonly reason: 'thread-not-found' }
  | { readonly ok: false; readonly reason: 'message-not-found' }
  | { readonly ok: false; readonly reason: 'last-message' }
  | { readonly ok: false; readonly reason: 'mention-invalid' }
  | { readonly ok: false; readonly reason: 'operation-conflict' }
  | {
      readonly ok: false;
      readonly reason: 'project-storage-full';
      readonly message: string;
      readonly cause: unknown;
    }
  | { readonly ok: false; readonly reason: 'stored-state-invalid'; readonly cause: unknown }
  | { readonly ok: false; readonly reason: 'authority-unavailable'; readonly cause: unknown };

export type CommentThreadOutcome =
  | { readonly ok: true; readonly thread: StoredCommentThread }
  | CommentsServiceFailure;

export type CommentThreadStatusOutcome =
  | {
      readonly ok: true;
      readonly thread: StoredCommentThread;
      readonly from: ThreadStatusState;
      readonly step: ThreadStatusStep;
    }
  | CommentsServiceFailure;

export type CommentThreadListOutcome =
  | { readonly ok: true; readonly threads: readonly StoredCommentThread[] }
  | CommentsServiceFailure;

export type CommentThreadDeletionOutcome =
  | { readonly ok: true; readonly thread: StoredCommentThread }
  | CommentsServiceFailure;

export type CommentMessageDeletionOutcome =
  | {
      readonly ok: true;
      readonly thread: StoredCommentThread;
      readonly message: StoredCommentMessage;
    }
  | CommentsServiceFailure;

export type CommentMentionCandidatesOutcome =
  | ({
      readonly ok: true;
      readonly candidates: readonly CommentMentionCandidate[];
    } & (
      | { readonly people?: undefined; readonly peopleComplete?: undefined }
      | { readonly people: readonly CommentMentionPerson[]; readonly peopleComplete: boolean }
    ))
  | CommentsServiceFailure;

export interface CommentsService {
  listMentionCandidates(): Promise<CommentMentionCandidatesOutcome>;
  create(actor: string, command: CreateCommentThreadRequest): Promise<CommentThreadOutcome>;
  list(
    command: ListCommentThreadsRequest & {
      readonly viewer?: string;
      readonly after?: { readonly createdAt: number; readonly threadId: string };
      readonly limit?: number;
    },
  ): Promise<CommentThreadListOutcome>;
  countByDocument(
    command: ListCommentThreadsRequest & { readonly viewer: string },
  ): Promise<
    { readonly ok: true; readonly counts: readonly CommentThreadCounts[] } | CommentsServiceFailure
  >;
  read(command: CommentThreadRef): Promise<CommentThreadOutcome>;
  reply(actor: string, command: ReplyToCommentThreadRequest): Promise<CommentThreadOutcome>;
  editMessage(actor: string, command: EditCommentMessageRequest): Promise<CommentThreadOutcome>;
  deleteMessage(actor: string, command: CommentMessageRef): Promise<CommentMessageDeletionOutcome>;
  resolve(command: CommentThreadRef): Promise<CommentThreadStatusOutcome>;
  reopen(command: CommentThreadRef): Promise<CommentThreadStatusOutcome>;
  deleteThread(actor: string, command: CommentThreadRef): Promise<CommentThreadDeletionOutcome>;
  applyOperation?(
    actor: string,
    operation: CommentOperation,
  ): Promise<CommentOperationResult | CommentsServiceFailure>;
}
