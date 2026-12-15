import type { User } from '../public-api/schemas.ts';

interface CreditedComment {
  readonly createdBy: User | null;
}

export function isCommentAuthor(comment: CreditedComment, principalId: string): boolean {
  return comment.createdBy !== null && comment.createdBy.userId === principalId;
}

export function mayDeleteCommentThread(
  thread: CreditedComment & { readonly visibility: string },
  principalId: string,
): boolean {
  return thread.visibility === 'private' || isCommentAuthor(thread, principalId);
}
