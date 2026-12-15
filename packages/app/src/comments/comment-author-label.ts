import type { CommentMessage } from '@inkeep/openknowledge-core/comments-api';
import { messageText } from '@/lib/named-message';
import { writerCreditLabel } from '@/lib/writer-credit-label';

export function agentCreditLabel(
  createdBy: CommentMessage['createdBy'],
  actor: { readonly name: string },
): string {
  return messageText(
    writerCreditLabel({
      createdBy: createdBy && {
        name: createdBy.name.trim() || createdBy.email || createdBy.userId,
      },
      actor,
    }),
  );
}

export function commentAuthorLabel(
  author: Pick<CommentMessage, 'createdBy' | 'actor'>,
): string | null {
  const { createdBy, actor } = author;
  if (actor === null) return createdBy?.name.trim() || null;
  if (createdBy === null && !actor.name.trim()) return null;
  return agentCreditLabel(createdBy, actor);
}
