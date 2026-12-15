import {
  type CommentMention,
  type CommentMessage,
  commentDocName,
  parseCommentTokens,
} from '@inkeep/openknowledge-core/comments-api';
import { displayNameFromClientName } from '@inkeep/openknowledge-core/utils/identity';
import { t } from '@lingui/core/macro';
import { agentCreditLabel } from './comment-author-label';

export function commentAgentLabel(
  message: CommentMessage,
  agentId: string,
  localAgents: readonly { readonly id: string; readonly name: string }[],
): string {
  const local = localAgents.find((agent) => agent.id === agentId);
  if (local !== undefined) return local.name;
  return agentCreditLabel(message.createdBy, { name: displayNameFromClientName(agentId) });
}

export function draftFromCommentMessage(
  message: CommentMessage,
  localAgents: readonly { readonly id: string; readonly name: string }[] = [],
): {
  body: string;
  mentions: CommentMention[];
} {
  const parts = parseCommentTokens(message.body);
  if (parts === null) return { body: message.body, mentions: [] };
  const names = new Map(
    message.resolvedMentions?.flatMap((mention) =>
      mention.name ? [[mention.userId, mention.name] as const] : [],
    ),
  );
  let body = '';
  const mentions: CommentMention[] = [];
  for (const part of parts) {
    if (part.kind === 'text') {
      body += part.text;
      continue;
    }
    if (part.kind === 'agent') {
      const label = commentAgentLabel(message, part.agentId, localAgents);
      mentions.push({
        kind: 'agent',
        agentId: part.agentId,
        start: body.length,
        end: body.length + label.length,
      });
      body += label;
      continue;
    }
    if (part.kind === 'file') {
      const resolved = message.resolvedDocuments?.find((item) => item.target === part.target);
      const label =
        part.alias ?? (resolved === undefined ? null : commentDocName(resolved)) ?? part.target;
      mentions.push({
        kind: 'file',
        target: part.target,
        alias: part.alias,
        anchor: part.anchor,
        extension: part.extension,
        start: body.length,
        end: body.length + label.length,
      });
      body += label;
      continue;
    }
    const label = names.get(part.userId) ?? t`Unknown user`;
    mentions.push({
      userId: part.userId,
      start: body.length,
      end: body.length + label.length,
    });
    body += label;
  }
  return { body, mentions };
}
