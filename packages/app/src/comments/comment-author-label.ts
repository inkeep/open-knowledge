import type { CommentMessage } from '@inkeep/openknowledge-core/comments-api';
import { t } from '@lingui/core/macro';
import { messageText } from '@/lib/named-message';
import { writerCreditLabel } from '@/lib/writer-credit-label';

export function commentAuthorLabel(
  author: Pick<CommentMessage, 'createdBy' | 'actor'>,
): string | null {
  const { createdBy, actor } = author;
  if (createdBy === null)
    return actor?.name.trim() ? messageText(writerCreditLabel(author, 'history')) : null;
  if (actor === null) return createdBy.name.trim() || null;
  const name = createdBy.name.trim() || createdBy.email || createdBy.userId;
  return t`${name}'s agent`;
}
