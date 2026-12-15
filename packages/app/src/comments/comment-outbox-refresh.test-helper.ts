import {
  type CommentMessage,
  type CommentThread,
  commentOperationTarget,
} from '@inkeep/openknowledge-core/comments-api';
import { FIXTURE_BRAIN_ID } from '@/test-utils/file-items.test-helper';
import {
  type CommentDraftScope,
  type CommentOutboxRecord,
  listCommentOutbox,
  openCommentDraftSession,
} from './comment-draft-repository';
import type { CommentsSnapshot } from './v1-store';

function listedThread(
  scope: CommentDraftScope,
  record: CommentOutboxRecord,
  threadId: string,
  messages: readonly CommentMessage[],
): CommentThread {
  const createdAt = record.operation.clientCreatedAt ?? 0;
  return {
    brainId: FIXTURE_BRAIN_ID,
    id: threadId,
    documentId: record.docId,
    target: { kind: 'document' as const },
    visibility: 'shared' as const,
    createdBy: { userId: scope.principalId, name: '', image: null, email: '' },
    actor: null,
    status: 'open' as const,
    createdAt: new Date(createdAt).toISOString(),
    updatedAt: null,
    path: null,
    passage: null,
    messages: [...messages],
  };
}

function listedMessage(
  scope: CommentDraftScope,
  record: CommentOutboxRecord,
  threadId: string,
  messageId: string,
): CommentMessage {
  const createdAt = record.operation.clientCreatedAt ?? 0;
  return {
    brainId: FIXTURE_BRAIN_ID,
    documentId: record.docId,
    id: messageId,
    threadId,
    createdBy: { userId: scope.principalId, name: '', image: null, email: '' },
    actor: null,
    body: record.operation.payload.body,
    resolvedDocuments: [],
    resolvedMentions: [],
    createdAt: new Date(createdAt).toISOString(),
    updatedAt: null,
  };
}

export async function refreshedOutboxPosts(scope: CommentDraftScope): Promise<CommentsSnapshot> {
  const session = await openCommentDraftSession(scope);
  const records = await listCommentOutbox(session);
  const threads: CommentThread[] = records.flatMap((record) => {
    const { operation } = record;
    const { threadId, messageId } = commentOperationTarget(operation);
    if (operation.kind === 'reply')
      return [
        listedThread(scope, record, operation.threadId, [
          listedMessage(scope, record, operation.threadId, messageId),
        ]),
      ];
    if (record.status !== 'confirmed' || record.threadId === null) return [];
    return [
      listedThread(
        scope,
        record,
        record.threadId,
        operation.kind === 'edit' ? [listedMessage(scope, record, threadId, messageId)] : [],
      ),
    ];
  });
  return { status: 'ready', threads, refreshing: false, failure: null };
}
