import type { WriterCredit } from '@inkeep/openknowledge-core/public-api/schemas';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import type { MessageDescriptor } from '@lingui/core';
import { msg, plural, t } from '@lingui/core/macro';
import { Fragment, type ReactNode } from 'react';
import { renderEntityName } from '@/components/entity-name';
import { i18n } from '@/lib/i18n';
import { messageContent, messageText } from '@/lib/named-message';
import { renderLocalizedMessage } from '@/lib/render-localized-message';
import { sameCalendarDay } from '@/lib/time';
import { timeAgo } from '@/lib/time-display';
import { writerCreditLabel } from '@/lib/writer-credit-label';
import type { InboxEntry } from './inbox-entries';

type NotificationName = { readonly plain: string; readonly rich: ReactNode };
type NotificationCopy = {
  readonly message: MessageDescriptor;
  readonly values: Readonly<Record<string, NotificationName>>;
};

function nameCopy(name: string): NotificationName {
  return { plain: escapeNameForDisplay(name), rich: renderEntityName(name) };
}

function plainCopy(text: string): NotificationName {
  return { plain: text, rich: text };
}

function actorCopy(credit: WriterCredit): NotificationName {
  const label = writerCreditLabel(credit, 'mention');
  return { plain: messageText(label), rich: messageContent(label) };
}

function notificationActors(entry: InboxEntry): NotificationName {
  const names = new Map<string, ReactNode>();
  for (const actor of entry.actors) {
    const { plain, rich } = actorCopy(actor);
    if (!names.has(plain)) names.set(plain, rich);
  }
  if (names.size === 0) return plainCopy(t`Someone`);
  const list = new Intl.ListFormat(i18n.locale, { style: 'long', type: 'conjunction' });
  const labels = [...names.keys()];
  return {
    plain: list.format(labels),
    rich: (
      <>
        {list
          .formatToParts(labels)
          .map(({ type, value }) =>
            type === 'element' ? <Fragment key={value}>{names.get(value)}</Fragment> : value,
          )}
      </>
    ),
  };
}

function notificationSubjectTitle(entry: InboxEntry): NotificationName | null {
  if (entry.title !== null) return nameCopy(entry.title);
  if (entry.subject === null) return null;
  switch (entry.subject.kind) {
    case 'comment_thread':
    case 'document':
      return plainCopy(t`a document`);
    case 'project':
    case 'brain':
      return plainCopy(t`a brain`);
    case 'workspace':
      return plainCopy(t`a workspace`);
    case 'invitation':
      return plainCopy(t`an invitation`);
    case 'member':
      return plainCopy(t`a member`);
  }
}

const TITLED_SENTENCES: Readonly<Record<string, MessageDescriptor>> = {
  comment_mention: msg({ message: '{actors} mentioned you in {title}' }),
  comment_reply: msg({ message: '{actors} replied in {title}' }),
  membership_added: msg({ message: '{actors} added you to {title}' }),
  document_shared: msg({ message: '{actors} shared {title} with you' }),
};

function notificationCopy(entry: InboxEntry): NotificationCopy {
  const actors = notificationActors(entry);
  if (entry.eventName === 'invitation_sent') {
    return entry.title === null
      ? { message: msg({ message: '{actors} sent an invitation' }), values: { actors } }
      : {
          message: msg({ message: '{actors} invited {invitee}' }),
          values: { actors, invitee: nameCopy(entry.title) },
        };
  }
  if (entry.eventName === 'invitation_accepted') {
    return { message: msg({ message: '{actors} accepted an invitation' }), values: { actors } };
  }
  if (entry.eventName === 'membership_joined') {
    return {
      message: msg({ message: '{actors} joined through the company domain' }),
      values: { actors },
    };
  }
  const title = notificationSubjectTitle(entry);
  if (title === null) return { message: msg`New activity`, values: {} };
  return {
    message: Object.hasOwn(TITLED_SENTENCES, entry.eventName)
      ? TITLED_SENTENCES[entry.eventName]
      : msg({ message: 'New activity in {title}' }),
    values: { actors, title },
  };
}

export function notificationSummary(entry: InboxEntry): string {
  const { message, values } = notificationCopy(entry);
  return i18n._({
    ...message,
    values: Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value.plain])),
  });
}

export function NotificationSentence({ entry }: { readonly entry: InboxEntry }) {
  const { message, values } = notificationCopy(entry);
  return renderLocalizedMessage(
    message,
    Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value.rich])),
  );
}

export type NotificationKind = 'mention' | 'reply' | 'added' | 'invite' | 'joined' | 'activity';

export function notificationKind(entry: InboxEntry): NotificationKind {
  switch (entry.eventName) {
    case 'comment_mention':
      return 'mention';
    case 'comment_reply':
      return 'reply';
    case 'membership_added':
      return 'added';
    case 'invitation_sent':
    case 'invitation_accepted':
      return 'invite';
    case 'membership_joined':
      return 'joined';
    default:
      return 'activity';
  }
}

export function notificationActorName(entry: InboxEntry): string {
  const first = entry.actors[0];
  return first === undefined ? t`Someone` : actorCopy(first).plain;
}

export type NotificationGroup = 'today' | 'earlier';

export function notificationGroup(entry: InboxEntry, now: number): NotificationGroup {
  return sameCalendarDay(entry.latestAt, now) ? 'today' : 'earlier';
}

export function notificationActivity(entry: InboxEntry, now: number): string {
  const when = timeAgo(entry.latestAt, i18n.locale, now) ?? '';
  if (entry.count <= 1) return when;
  const updates = plural(entry.count, { one: '# update', other: '# updates' });
  return t`${updates} · ${when}`;
}
