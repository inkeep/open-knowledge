import { type CommentMessage, isCommentAuthor } from '@inkeep/openknowledge-core/comments-api';
import { messageText } from '@/lib/named-message';
import { brainWriterCreditLabel } from '@/lib/writer-credit-label';

export function agentCreditLabel(
  createdBy: CommentMessage['createdBy'],
  actor: { readonly name: string },
): string {
  return messageText(
    brainWriterCreditLabel({
      createdBy: createdBy && {
        name: createdBy.name.trim() || createdBy.email || createdBy.userId,
      },
      actor,
    }),
  );
}

export function writtenByViewer(
  message: Pick<CommentMessage, 'createdBy' | 'actor'>,
  principalId: string | null,
): boolean {
  return message.actor === null && principalId !== null && isCommentAuthor(message, principalId);
}

export function commentAuthorLabel(
  author: Pick<CommentMessage, 'createdBy' | 'actor'>,
): string | null {
  const { createdBy, actor } = author;
  if (actor === null) return createdBy?.name.trim() || null;
  if (createdBy === null && !actor.name.trim()) return null;
  return agentCreditLabel(createdBy, actor);
}
