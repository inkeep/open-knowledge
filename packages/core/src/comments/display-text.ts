import { agentOfPerson, displayNameFromClientName } from '../utils/client-names.ts';
import { parseCommentTokens } from './mention-tokens.ts';
import type { CommentMessage } from './v1-contract.ts';

export const UNKNOWN_MENTIONED_USER = 'Unknown user';

type DisplayedMessage = Pick<
  CommentMessage,
  'body' | 'createdBy' | 'actor' | 'resolvedDocuments' | 'resolvedMentions'
>;

type CommentAuthor = Pick<CommentMessage, 'createdBy' | 'actor'>;

function agentLabel(createdBy: CommentMessage['createdBy'], agentName: string): string {
  if (createdBy === null) return agentName;
  return agentOfPerson(createdBy.name.trim() || createdBy.email || createdBy.userId, agentName);
}

export function commentAuthorName({ createdBy, actor }: CommentAuthor): string | null {
  if (actor === null) return createdBy?.name.trim() || null;
  return agentLabel(createdBy, actor.name);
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
        return agentLabel(message.createdBy, displayNameFromClientName(part.agentId));
      case 'file':
        return part.alias ?? documentPaths.get(part.target) ?? part.target;
      case 'mention':
        return people.get(part.userId) ?? UNKNOWN_MENTIONED_USER;
    }
  };
  return parts.map(shown).join('');
}
