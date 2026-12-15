export {
  type AuthorizedCommentsOptions,
  type AuthorizedCommentsProviders,
  type CommentsAuthorityComposition,
  type CommentsInvalidationAudience,
  createAuthorizedCommentsProviders,
  type DocumentPermission,
  type DocumentPermissionOutcome,
  type DocumentPermissionResolver,
  UNAVAILABLE_COMMENTS_AUTHORITY,
} from './comments/authorization.ts';
export type {
  CommentEvent,
  CommentEventActor,
  CommentEventRecipient,
  CommentEventThread,
} from './comments/comment-events.ts';
export type {
  CommentMentionScope,
  CommentsApiProviders,
  CommentsAuthorityContext,
  CommentsAuthorityResult,
  CommentsProviderFailure,
  CommentThreadCountsProviderResult,
  CommentThreadDeletionProviderResult,
  CommentThreadListProviderResult,
  CommentThreadPassagesResult,
  CommentThreadProviderResult,
} from './comments/providers.ts';
export { agentCommentAuthorId, isAgentCommentWriter } from './comments/providers.ts';
export {
  commentThreadIdsInUpdates,
  commentThreadMarkKey,
  type DocumentLineageStamp,
  NotAV1UpdateError,
  rewriteCommentThreadMarks,
  rewriteDocumentLineage,
  type ThreadMarkRewrite,
} from './comments/thread-mark-rekey.ts';
export {
  type CommentPassageReading,
  type CommentPassageThread,
  commentThreadPassagesInDocument,
} from './comments/thread-passage.ts';
export {
  type CommentsSignalAudience,
  type CommentsTransitions,
  reportCommentsTransition,
} from './comments/transition-telemetry.ts';
