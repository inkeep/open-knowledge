import * as z from 'zod';
import { CLIENT_CONNECTION_TYPES, SERVER_CONNECTION_TYPES } from '../client-version.ts';
import { fileNameTitle } from '../constants/doc-extensions.ts';
import {
  NotificationEventIdSchema,
  NotificationSubjectIdSchema,
  NotificationUserIdSchema,
} from './ids.ts';
import type { NotificationType } from './registry.ts';

export const NOTIFICATION_SUBJECT_TITLE_MAX_LENGTH = 512;

export function documentNotificationTitle(documentPath: string | null): string | null {
  const title = fileNameTitle(documentPath?.split('/').at(-1) || documentPath || '');
  return title ? title.slice(0, NOTIFICATION_SUBJECT_TITLE_MAX_LENGTH) : null;
}
export const NOTIFICATION_EVENT_RECIPIENTS_MAX = 500;
export const NOTIFICATION_EVENT_THREAD_IDS_MAX = 250;

export const COMMENT_MESSAGE_NOTIFICATION_TYPES = [
  'comment.mention',
  'comment.reply',
] as const satisfies readonly NotificationType[];

export const NotificationActorSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('person'), userId: NotificationUserIdSchema }),
  z.strictObject({
    kind: z.literal('agent'),
    agentId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
    requesterId: NotificationUserIdSchema.nullable(),
  }),
]);

export type NotificationActor = z.infer<typeof NotificationActorSchema>;

const NOTIFICATION_ACTOR_CONNECTION_TYPES = [
  ...CLIENT_CONNECTION_TYPES,
  ...SERVER_CONNECTION_TYPES,
] as const;

export type NotificationActorConnectionType = (typeof NOTIFICATION_ACTOR_CONNECTION_TYPES)[number];

const NOTIFICATION_ACTOR_ID_MAX_LENGTH = 256;
const NOTIFICATION_ACTOR_SESSION_NAME_MAX_LENGTH = 512;

const actorText = (maxLength: number) =>
  z
    .string()
    .min(1)
    .max(maxLength)
    .refine((value) => !value.includes('\u0000'), 'Storage cannot hold a NUL character.')
    .nullable();

export const NotificationAttributionSchema = z.strictObject({
  principalId: NotificationUserIdSchema,
  clientId: actorText(NOTIFICATION_ACTOR_ID_MAX_LENGTH),
  connectionType: z.enum(NOTIFICATION_ACTOR_CONNECTION_TYPES).nullable(),
  sessionId: actorText(NOTIFICATION_ACTOR_ID_MAX_LENGTH),
  sessionName: actorText(NOTIFICATION_ACTOR_SESSION_NAME_MAX_LENGTH),
});

export type NotificationAttribution = z.infer<typeof NotificationAttributionSchema>;

const CommentMessageRecipientSchema = z.strictObject({
  userId: NotificationUserIdSchema,
  type: z.enum(COMMENT_MESSAGE_NOTIFICATION_TYPES),
});

const CommentMessageEventSchema = z
  .strictObject({
    type: z.literal('comment.message'),
    eventId: NotificationEventIdSchema,
    actor: NotificationActorSchema,
    attribution: NotificationAttributionSchema.optional(),
    threadId: NotificationSubjectIdSchema,
    subjectTitle: z.string().min(1).max(NOTIFICATION_SUBJECT_TITLE_MAX_LENGTH).nullable(),
    recipients: z.array(CommentMessageRecipientSchema).max(NOTIFICATION_EVENT_RECIPIENTS_MAX),
    removedMentionUserIds: z
      .array(NotificationUserIdSchema)
      .max(NOTIFICATION_EVENT_RECIPIENTS_MAX)
      .optional(),
  })
  .superRefine((event, context) => {
    const actorPerson =
      event.actor.kind === 'person' ? event.actor.userId : event.actor.requesterId;
    if (event.attribution && event.attribution.principalId !== actorPerson)
      context.addIssue({
        code: 'custom',
        message: 'The attribution names the person the actor names.',
        path: ['attribution', 'principalId'],
      });
    const removed = new Set<string>();
    event.removedMentionUserIds?.forEach((userId, index) => {
      if (removed.has(userId))
        context.addIssue({
          code: 'custom',
          message: 'A removed mention appears once per event.',
          path: ['removedMentionUserIds', index],
        });
      removed.add(userId);
    });
    const seen = new Set<string>();
    event.recipients.forEach((recipient, index) => {
      if (seen.has(recipient.userId)) {
        context.addIssue({
          code: 'custom',
          message: 'A recipient appears once per event.',
          path: ['recipients', index, 'userId'],
        });
      }
      seen.add(recipient.userId);
      if (recipient.type === 'comment.mention' && removed.has(recipient.userId))
        context.addIssue({
          code: 'custom',
          message: 'A mention cannot be added and removed by the same event.',
          path: ['recipients', index, 'userId'],
        });
      if (event.actor.kind === 'person' && recipient.userId === event.actor.userId) {
        context.addIssue({
          code: 'custom',
          message: 'A person is never notified of their own action.',
          path: ['recipients', index, 'userId'],
        });
      }
    });
  });

const CommentMessageDeletedEventSchema = z.strictObject({
  type: z.literal('comment.message_deleted'),
  eventId: NotificationEventIdSchema,
  threadId: NotificationSubjectIdSchema,
  messageEventId: NotificationEventIdSchema,
});

const CommentThreadDeletedEventSchema = z.strictObject({
  type: z.literal('comment.thread_deleted'),
  eventId: NotificationEventIdSchema,
  threadId: NotificationSubjectIdSchema,
});

const CommentDocumentDeletedEventSchema = z.strictObject({
  type: z.literal('comment.document_deleted'),
  eventId: NotificationEventIdSchema,
  threadIds: z.array(NotificationSubjectIdSchema).min(1).max(NOTIFICATION_EVENT_THREAD_IDS_MAX),
});

export const BrainNotificationEventSchema = z.discriminatedUnion('type', [
  CommentMessageEventSchema,
  CommentMessageDeletedEventSchema,
  CommentThreadDeletedEventSchema,
  CommentDocumentDeletedEventSchema,
]);

export type BrainNotificationEvent = z.infer<typeof BrainNotificationEventSchema>;

export const BrainNotificationAcknowledgementSchema = z.strictObject({
  received: z.array(NotificationEventIdSchema),
});

export type BrainNotificationAcknowledgement = z.infer<
  typeof BrainNotificationAcknowledgementSchema
>;
