import {
  type CommentVisibility,
  type CommentWriter,
  commentDocName,
  type StoredCommentMessage,
  type StoredCommentThread,
} from '@inkeep/openknowledge-core/comments-api';
import {
  type COMMENT_MESSAGE_NOTIFICATION_TYPES,
  isNotificationEventDelivered,
  notificationEventNameOfType,
} from '@inkeep/openknowledge-core/notifications-api';
import { isAgentWriterId } from '@inkeep/openknowledge-core/utils/identity';
import { agentCommentAuthorId, isAgentCommentWriter } from './providers.ts';

export type CommentEventActor =
  | {
      readonly kind: 'person';
      readonly principalId: string;
      readonly attribution?: CommentWriter;
    }
  | {
      readonly kind: 'agent';
      readonly principalId: string;
      readonly requesterId: string;
      readonly attribution?: CommentWriter;
    };

export interface CommentEventThread {
  readonly threadId: string;
  readonly docId: string;
  readonly docName: string | null;
  readonly visibility: CommentVisibility;
}

type CommentMessageNotificationType = (typeof COMMENT_MESSAGE_NOTIFICATION_TYPES)[number];
type CommentStatusNotificationType = 'thread.resolved' | 'thread.reopened';

export interface CommentEventRecipient<Type extends string> {
  readonly principalId: string;
  readonly type: Type;
}

export type CommentEvent =
  | {
      readonly action: 'created' | 'replied';
      readonly thread: CommentEventThread;
      readonly messageId: string;
      readonly actor: CommentEventActor;
      readonly recipients: readonly CommentEventRecipient<CommentMessageNotificationType>[];
      readonly removedMentionPrincipalIds?: never;
    }
  | {
      readonly action: 'edited';
      readonly thread: CommentEventThread;
      readonly messageId: string;
      readonly actor: CommentEventActor;
      readonly recipients: readonly CommentEventRecipient<CommentMessageNotificationType>[];
      readonly removedMentionPrincipalIds?: readonly string[];
    }
  | {
      readonly action: 'resolved' | 'reopened';
      readonly thread: CommentEventThread;
      readonly actor: CommentEventActor;
      readonly recipients: readonly CommentEventRecipient<CommentStatusNotificationType>[];
    }
  | {
      readonly action: 'message-deleted';
      readonly thread: CommentEventThread;
      readonly messageId: string;
      readonly actor: CommentEventActor;
    }
  | {
      readonly action: 'thread-deleted';
      readonly thread: CommentEventThread;
      readonly actor: CommentEventActor;
    };

function threadOf(thread: StoredCommentThread): CommentEventThread {
  return {
    threadId: thread.id,
    docId: thread.documentId,
    docName: commentDocName(thread),
    visibility: thread.visibility,
  };
}

export function writerActor(
  personId: string,
  writer: CommentWriter | undefined,
): CommentEventActor {
  const attribution = writer === undefined ? {} : { attribution: writer };
  if (writer === undefined || !isAgentCommentWriter(writer))
    return { kind: 'person', principalId: personId, ...attribution };
  return {
    kind: 'agent',
    principalId: agentCommentAuthorId(personId, writer.clientId),
    requesterId: personId,
    ...attribution,
  };
}

function authorOf(
  message: StoredCommentMessage,
  requesterId: string,
  committedBy: CommentWriter | undefined,
): CommentEventActor {
  if (message.credit.actor !== null && isAgentWriterId(message.createdBy))
    return { kind: 'agent', principalId: message.createdBy, requesterId };
  return writerActor(message.createdBy, committedBy);
}

function mentionsIn(message: StoredCommentMessage): readonly string[] {
  return message.resolvedMentions?.map((mention) => mention.userId) ?? [];
}

function peopleIn(messages: readonly StoredCommentMessage[]): Set<string> {
  const people = new Set<string>();
  for (const message of messages) {
    people.add(message.createdBy);
    for (const mentioned of mentionsIn(message)) people.add(mentioned);
  }
  return people;
}

function recipientsAmong(
  thread: StoredCommentThread,
  actor: CommentEventActor,
  candidates: Iterable<string>,
): string[] {
  return [...new Set(candidates)].filter(
    (principalId) =>
      principalId !== actor.principalId &&
      !isAgentWriterId(principalId) &&
      (thread.visibility === 'shared' || principalId === thread.createdBy),
  );
}

function messageRecipients(
  thread: StoredCommentThread,
  message: StoredCommentMessage,
  messageIndex: number,
  actor: CommentEventActor,
): CommentEventRecipient<CommentMessageNotificationType>[] {
  const audience = peopleIn(thread.messages.slice(0, messageIndex + 1));
  if (actor.kind === 'agent') audience.add(actor.requesterId);
  const mentioned = new Set(mentionsIn(message));
  return recipientsAmong(thread, actor, audience).map((principalId) => ({
    principalId,
    type: mentioned.has(principalId) ? 'comment.mention' : 'comment.reply',
  }));
}

export function messageEvents(
  action: 'created' | 'replied',
  thread: StoredCommentThread,
  committed: (message: StoredCommentMessage) => boolean,
  requesterId: string,
  committedBy?: CommentWriter,
): CommentEvent[] {
  return thread.messages.flatMap((message, index) => {
    if (!committed(message)) return [];
    const actor = authorOf(message, requesterId, committedBy);
    return [
      {
        action,
        thread: threadOf(thread),
        messageId: message.id,
        actor,
        recipients:
          message.updatedAt === null
            ? messageRecipients(thread, message, index, actor)
            : earlierAudience(thread, index, actor),
      },
    ];
  });
}

function earlierAudience(
  thread: StoredCommentThread,
  messageIndex: number,
  actor: CommentEventActor,
): CommentEventRecipient<CommentMessageNotificationType>[] {
  const audience = peopleIn(thread.messages.slice(0, messageIndex));
  const message = thread.messages[messageIndex];
  if (message !== undefined) for (const mentioned of mentionsIn(message)) audience.add(mentioned);
  if (actor.kind === 'agent') audience.add(actor.requesterId);
  return recipientsAmong(thread, actor, audience).map((principalId) => ({
    principalId,
    type: 'comment.reply',
  }));
}

export function editEvents(
  before: StoredCommentThread,
  after: StoredCommentThread,
  messageId: string,
  editor: CommentEventActor,
): CommentEvent[] {
  const previous = new Set(
    before.messages.filter((message) => message.id === messageId).flatMap(mentionsIn),
  );
  return after.messages.flatMap((message, index) => {
    if (message.id !== messageId) return [];
    const current = new Set(mentionsIn(message));
    const added = [...current].filter((mentioned) => !previous.has(mentioned));
    const removed = [...previous].filter((mentioned) => !current.has(mentioned));
    const replyAudience = new Set(
      messageRecipients(after, message, index, editor)
        .filter(({ type }) => type === 'comment.reply')
        .map(({ principalId }) => principalId),
    );
    return [
      {
        action: 'edited',
        ...(removed.length ? { removedMentionPrincipalIds: removed } : {}),
        thread: threadOf(after),
        messageId,
        actor: editor,
        recipients: [
          ...recipientsAmong(after, editor, added).map((principalId) => ({
            principalId,
            type: 'comment.mention' as const,
          })),
          ...removed
            .filter((principalId) => replyAudience.has(principalId))
            .map((principalId) => ({ principalId, type: 'comment.reply' as const })),
        ],
      },
    ];
  });
}

export function statusEvent(
  before: StoredCommentThread,
  after: StoredCommentThread,
  actor: CommentEventActor,
): CommentEvent {
  const type = after.status === 'resolved' ? 'thread.resolved' : 'thread.reopened';
  const notifies =
    before.status !== after.status &&
    isNotificationEventDelivered(notificationEventNameOfType(type));
  return {
    action: after.status === 'resolved' ? 'resolved' : 'reopened',
    thread: threadOf(after),
    actor,
    recipients: notifies
      ? recipientsAmong(after, actor, peopleIn(after.messages)).map((principalId) => ({
          principalId,
          type,
        }))
      : [],
  };
}

export function messageDeletedEvent(
  thread: StoredCommentThread,
  messageId: string,
  actor: CommentEventActor,
): CommentEvent {
  return { action: 'message-deleted', thread: threadOf(thread), messageId, actor };
}

export function threadDeletedEvent(
  thread: StoredCommentThread,
  actor: CommentEventActor,
): CommentEvent {
  return { action: 'thread-deleted', thread: threadOf(thread), actor };
}
