import {
  describeNotification,
  type INBOX_NOTIFICATION_EVENT_NAMES,
  type InboxNotificationEventName,
  type NOTIFICATION_EVENTS,
  type NotificationEventDefinition,
  type NotificationEventName,
  type NotificationWordingInput,
} from './registry.ts';

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

const wording = (): string => 'Alex mentioned you in Roadmap';
const channels = { inbox: true, email: { kind: 'none' } } as const;

const _withoutCategory = {
  subjectKinds: ['comment_thread'],
  channels,
  wording,
  // @ts-expect-error -- a registry entry without a category is refused.
} satisfies NotificationEventDefinition;
void _withoutCategory;

const _withoutSubjectKinds = {
  category: 'mention',
  channels,
  wording,
  // @ts-expect-error -- a registry entry without subject kinds is refused.
} satisfies NotificationEventDefinition;
void _withoutSubjectKinds;

const _withEmptySubjectKinds = {
  category: 'mention',
  // @ts-expect-error -- a registry entry names at least one subject kind.
  subjectKinds: [],
  channels,
  wording,
} satisfies NotificationEventDefinition;
void _withEmptySubjectKinds;

const _withoutChannels = {
  category: 'mention',
  subjectKinds: ['comment_thread'],
  wording,
  // @ts-expect-error -- a registry entry without channels is refused.
} satisfies NotificationEventDefinition;
void _withoutChannels;

const _withoutWording = {
  category: 'mention',
  subjectKinds: ['comment_thread'],
  channels,
  // @ts-expect-error -- a registry entry without wording is refused.
} satisfies NotificationEventDefinition;
void _withoutWording;

const _withCommentText = describeNotification('comment_mention', {
  actorName: 'Alex',
  subjectKind: 'comment_thread',
  subjectTitle: 'Roadmap',
  // @ts-expect-error -- wording never receives comment text.
  body: 'can you check this',
});
void _withCommentText;

const _wordingInputKeys: Expect<
  Equal<keyof NotificationWordingInput, 'actorName' | 'subjectKind' | 'subjectTitle'>
> = true;
void _wordingInputKeys;

const _registryCoversEveryEventName: Expect<
  Equal<keyof typeof NOTIFICATION_EVENTS, NotificationEventName>
> = true;
void _registryCoversEveryEventName;

const _inboxListCoversEveryInboxEventName: Expect<
  Equal<(typeof INBOX_NOTIFICATION_EVENT_NAMES)[number], InboxNotificationEventName>
> = true;
void _inboxListCoversEveryInboxEventName;
