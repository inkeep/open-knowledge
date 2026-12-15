import * as z from 'zod';
import { CONTROL_PLANE_PRINCIPAL_ID_PATTERN } from '../principal-id.ts';
import { NOTIFICATION_SUBJECT_KINDS } from './registry.ts';

export const NOTIFICATION_EVENT_ID_MAX_LENGTH = 155;

export const NotificationEventIdSchema = z
  .string()
  .regex(new RegExp(`^[A-Za-z0-9._:-]{1,${NOTIFICATION_EVENT_ID_MAX_LENGTH}}$`))
  .meta({
    description:
      'Identifier of what happened, derived from the activity rather than the request, so a repeated report names the same event.',
  });

export const NotificationUserIdSchema = z
  .string()
  .regex(CONTROL_PLANE_PRINCIPAL_ID_PATTERN)
  .meta({ description: 'Account identifier of the person notified.' });

const SUBJECT_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

export const NotificationSubjectIdSchema = z.string().regex(SUBJECT_ID_PATTERN);

export const NotificationSubjectSchema = z.strictObject({
  kind: z.enum(NOTIFICATION_SUBJECT_KINDS),
  id: NotificationSubjectIdSchema,
});

export type NotificationSubject = z.infer<typeof NotificationSubjectSchema>;

export function knownNotificationSubject(subject: {
  readonly kind: string;
  readonly id: string;
}): NotificationSubject | null {
  const parsed = NotificationSubjectSchema.safeParse({ kind: subject.kind, id: subject.id });
  return parsed.success ? parsed.data : null;
}

export function commentThreadSubject(threadId: string): NotificationSubject {
  return { kind: 'comment_thread', id: threadId };
}

export function commentMessageEventId(messageId: string): string {
  return messageId;
}
