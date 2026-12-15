import { parseCommentTokens } from './mention-tokens.ts';
import type { CommentMessage } from './v1-contract.ts';

export const UNKNOWN_MENTIONED_USER = 'Unknown user';

type DisplayedMessage = Pick<
  CommentMessage,
  'body' | 'createdBy' | 'actor' | 'resolvedDocuments' | 'resolvedMentions'
>;

type CommentAuthor = Pick<CommentMessage, 'createdBy' | 'actor'>;

export function commentAuthorName({ createdBy, actor }: CommentAuthor): string | null {
  if (actor === null) return createdBy?.name.trim() || null;
  if (createdBy === null) return actor.name;
  return `${createdBy.name.trim() || createdBy.email || createdBy.userId}'s agent`;
}

export function commentAgentRequesterLabel(author: CommentAuthor): string {
  const name = commentAuthorName(author)?.trim() || null;
  if (author.actor !== null && name !== null) return name;
  return `${name ?? 'User'}'s agent`;
}

export function commentDisplayText(message: DisplayedMessage): string {
  const parts = parseCommentTokens(message.body);
  if (parts === null) return message.body;
  const documentPaths = new Map(
    message.resolvedDocuments.map(({ target, path }) => [target, path]),
  );
  const people = new Map(
    message.resolvedMentions.map(({ userId, name }) => [userId, name || UNKNOWN_MENTIONED_USER]),
  );
  const shown = (part: (typeof parts)[number]): string => {
    switch (part.kind) {
      case 'text':
        return part.text;
      case 'agent':
        return commentAgentRequesterLabel(message);
      case 'file':
        return part.alias ?? documentPaths.get(part.target) ?? part.target;
      case 'mention':
        return people.get(part.userId) ?? UNKNOWN_MENTIONED_USER;
    }
  };
  return parts.map(shown).join('');
}
