export const NOTIFICATION_SUBJECT_KINDS = [
  'comment_thread',
  'project',
  'brain',
  'workspace',
  'invitation',
  'member',
  'document',
] as const;
export type NotificationSubjectKind = (typeof NOTIFICATION_SUBJECT_KINDS)[number];

export const BRAIN_SUBJECT_KINDS = [
  'project',
  'brain',
] as const satisfies readonly NotificationSubjectKind[];

export function isBrainSubjectKind(kind: string): kind is (typeof BRAIN_SUBJECT_KINDS)[number] {
  return (BRAIN_SUBJECT_KINDS as readonly string[]).includes(kind);
}

export const NOTIFICATION_CATEGORIES = [
  'mention',
  'reply',
  'thread_status',
  'membership',
  'sharing',
] as const;
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];

export type NotificationEmailPolicy =
  | { readonly kind: 'none' }
  | { readonly kind: 'immediately' }
  | { readonly kind: 'once_access_delivered' }
  | { readonly kind: 'if_unread_after'; readonly minutes: number };

export type NotificationChannels = {
  readonly inbox: boolean;
  readonly email: NotificationEmailPolicy;
};

export type NotificationWordingInput = {
  readonly actorName: string | null;
  readonly subjectKind: NotificationSubjectKind;
  readonly subjectTitle: string | null;
};

export type NotificationEventDefinition = {
  readonly category: NotificationCategory;
  readonly subjectKinds: readonly [NotificationSubjectKind, ...NotificationSubjectKind[]];
  readonly channels: NotificationChannels;
  readonly wording: (input: NotificationWordingInput) => string;
};

const GENERIC_SUBJECT_LABEL = {
  comment_thread: 'a document',
  project: 'a brain',
  brain: 'a brain',
  workspace: 'a workspace',
  invitation: 'an invitation',
  member: 'a member',
  document: 'a file',
} as const satisfies Record<NotificationSubjectKind, string>;

function actorLabel(input: NotificationWordingInput): string {
  return input.actorName?.trim() || 'Someone';
}

function subjectLabel(input: NotificationWordingInput): string {
  return input.subjectTitle?.trim() || GENERIC_SUBJECT_LABEL[input.subjectKind];
}

export const NOTIFICATION_EVENT_NAMES = [
  'comment_mention',
  'comment_reply',
  'thread_resolved',
  'thread_reopened',
  'membership_added',
  'invitation_sent',
  'invitation_accepted',
  'membership_joined',
  'seat_payment_declined',
  'seat_bank_approval_needed',
  'document_shared',
] as const;
export type NotificationEventName = (typeof NOTIFICATION_EVENT_NAMES)[number];

export const NOTIFICATION_EVENTS = {
  comment_mention: {
    category: 'mention',
    subjectKinds: ['comment_thread'],
    channels: { inbox: true, email: { kind: 'if_unread_after', minutes: 10 } },
    wording: (input) => `${actorLabel(input)} mentioned you in ${subjectLabel(input)}`,
  },
  comment_reply: {
    category: 'reply',
    subjectKinds: ['comment_thread'],
    channels: { inbox: true, email: { kind: 'none' } },
    wording: (input) => `${actorLabel(input)} replied in ${subjectLabel(input)}`,
  },
  thread_resolved: {
    category: 'thread_status',
    subjectKinds: ['comment_thread'],
    channels: { inbox: false, email: { kind: 'none' } },
    wording: (input) => `${actorLabel(input)} resolved a thread in ${subjectLabel(input)}`,
  },
  thread_reopened: {
    category: 'thread_status',
    subjectKinds: ['comment_thread'],
    channels: { inbox: false, email: { kind: 'none' } },
    wording: (input) => `${actorLabel(input)} reopened a thread in ${subjectLabel(input)}`,
  },
  membership_added: {
    category: 'membership',
    subjectKinds: ['project', 'brain', 'workspace'],
    channels: { inbox: true, email: { kind: 'once_access_delivered' } },
    wording: (input) => `${actorLabel(input)} added you to ${subjectLabel(input)}`,
  },
  invitation_sent: {
    category: 'membership',
    subjectKinds: ['invitation'],
    channels: { inbox: true, email: { kind: 'immediately' } },
    wording: (input) => `${actorLabel(input)} invited ${input.subjectTitle?.trim() || 'someone'}`,
  },
  invitation_accepted: {
    category: 'membership',
    subjectKinds: ['invitation'],
    channels: { inbox: true, email: { kind: 'none' } },
    wording: (input) => `${actorLabel(input)} accepted an invitation`,
  },
  membership_joined: {
    category: 'membership',
    subjectKinds: ['member'],
    channels: { inbox: true, email: { kind: 'immediately' } },
    wording: (input) => `${actorLabel(input)} joined through the company domain`,
  },
  seat_payment_declined: {
    category: 'membership',
    subjectKinds: ['member'],
    channels: { inbox: false, email: { kind: 'immediately' } },
    wording: (input) => `The payment for ${actorLabel(input)}'s seat was declined`,
  },
  seat_bank_approval_needed: {
    category: 'membership',
    subjectKinds: ['member'],
    channels: { inbox: false, email: { kind: 'immediately' } },
    wording: (input) => `Your bank needs your approval to charge for ${actorLabel(input)}'s seat`,
  },
  document_shared: {
    category: 'sharing',
    subjectKinds: ['document'],
    channels: { inbox: true, email: { kind: 'once_access_delivered' } },
    wording: (input) => `${actorLabel(input)} shared ${subjectLabel(input)} with you`,
  },
} as const satisfies Record<NotificationEventName, NotificationEventDefinition>;

export type InboxNotificationEventName = {
  [EventName in NotificationEventName]: (typeof NOTIFICATION_EVENTS)[EventName]['channels']['inbox'] extends true
    ? EventName
    : never;
}[NotificationEventName];

export const INBOX_NOTIFICATION_EVENT_NAMES = [
  'comment_mention',
  'comment_reply',
  'membership_added',
  'invitation_sent',
  'invitation_accepted',
  'membership_joined',
  'document_shared',
] as const satisfies readonly InboxNotificationEventName[];

export const INBOX_HIDDEN_NOTIFICATION_EVENT_NAMES = NOTIFICATION_EVENT_NAMES.filter(
  (eventName) => !NOTIFICATION_EVENTS[eventName].channels.inbox,
);

export function isNotificationEventDelivered(eventName: NotificationEventName): boolean {
  const { channels } = NOTIFICATION_EVENTS[eventName];
  return channels.inbox || channels.email.kind !== 'none';
}

export function describeNotification(
  eventName: NotificationEventName,
  input: NotificationWordingInput,
): string {
  return NOTIFICATION_EVENTS[eventName].wording(input);
}

export const NOTIFICATION_TYPE_OF_EVENT_NAME = {
  comment_mention: 'comment.mention',
  comment_reply: 'comment.reply',
  thread_resolved: 'thread.resolved',
  thread_reopened: 'thread.reopened',
  membership_added: 'membership.added',
  invitation_sent: 'invitation.sent',
  invitation_accepted: 'invitation.accepted',
  membership_joined: 'membership.joined',
  seat_payment_declined: 'seat.payment_declined',
  seat_bank_approval_needed: 'seat.bank_approval_needed',
  document_shared: 'file.shared',
} as const satisfies Record<NotificationEventName, string>;
export type NotificationType = (typeof NOTIFICATION_TYPE_OF_EVENT_NAME)[NotificationEventName];

const EVENT_NAME_OF_NOTIFICATION_TYPE = Object.fromEntries(
  NOTIFICATION_EVENT_NAMES.map((eventName) => [
    NOTIFICATION_TYPE_OF_EVENT_NAME[eventName],
    eventName,
  ]),
) as {
  readonly [EventName in NotificationEventName as (typeof NOTIFICATION_TYPE_OF_EVENT_NAME)[EventName]]: EventName;
};

export function notificationEventNameOfType<Type extends NotificationType>(
  type: Type,
): (typeof EVENT_NAME_OF_NOTIFICATION_TYPE)[Type] {
  return EVENT_NAME_OF_NOTIFICATION_TYPE[type];
}
