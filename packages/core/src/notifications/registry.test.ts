import { describe, expect, test } from 'vitest';
import {
  describeNotification,
  isNotificationEventDelivered,
  NOTIFICATION_EVENTS,
  NOTIFICATION_TYPE_OF_EVENT_NAME,
  notificationEventNameOfType,
} from './registry.ts';

describe('notification wording', () => {
  test('a mention names who mentioned the reader and where', () => {
    expect(
      describeNotification('comment_mention', {
        actorName: 'Alex',
        subjectKind: 'comment_thread',
        subjectTitle: 'Roadmap',
      }),
    ).toBe('Alex mentioned you in Roadmap');
  });

  test.each([
    ['comment_reply', 'comment_thread', 'Priya replied in Roadmap'],
    ['thread_resolved', 'comment_thread', 'Priya resolved a thread in Roadmap'],
    ['thread_reopened', 'comment_thread', 'Priya reopened a thread in Roadmap'],
    ['membership_added', 'project', 'Priya added you to Roadmap'],
    ['document_shared', 'document', 'Priya shared Roadmap with you'],
  ] as const)(
    '%s reads as one sentence about the actor and the subject',
    (type, kind, expected) => {
      expect(
        describeNotification(type, {
          actorName: 'Priya',
          subjectKind: kind,
          subjectTitle: 'Roadmap',
        }),
      ).toBe(expected);
    },
  );

  test.each([
    ['comment_thread', 'Alex mentioned you in a document'],
    ['project', 'Alex mentioned you in a brain'],
    ['brain', 'Alex mentioned you in a brain'],
    ['workspace', 'Alex mentioned you in a workspace'],
  ] as const)('a missing %s title falls back to a generic label', (kind, expected) => {
    expect(
      describeNotification('comment_mention', {
        actorName: 'Alex',
        subjectKind: kind,
        subjectTitle: null,
      }),
    ).toBe(expected);
  });

  test('a shared file without a title reads as a file', () => {
    expect(
      describeNotification('document_shared', {
        actorName: 'Alex',
        subjectKind: 'document',
        subjectTitle: null,
      }),
    ).toBe('Alex shared a file with you');
  });

  test('a blank title falls back to the generic label', () => {
    expect(
      describeNotification('membership_added', {
        actorName: 'Alex',
        subjectKind: 'workspace',
        subjectTitle: '   ',
      }),
    ).toBe('Alex added you to a workspace');
  });

  test.each([
    ['invitation_sent', 'invitation', 'nora@acme.test', 'Priya invited nora@acme.test'],
    ['invitation_sent', 'invitation', null, 'Priya invited someone'],
    ['invitation_accepted', 'invitation', 'nora@acme.test', 'Priya accepted an invitation'],
    ['membership_joined', 'member', 'priya@acme.test', 'Priya joined through the company domain'],
    [
      'seat_payment_declined',
      'member',
      'priya@acme.test',
      "The payment for Priya's seat was declined",
    ],
    [
      'seat_bank_approval_needed',
      'member',
      'priya@acme.test',
      "Your bank needs your approval to charge for Priya's seat",
    ],
  ] as const)('%s about %s %s reads as one sentence', (type, kind, title, expected) => {
    expect(
      describeNotification(type, { actorName: 'Priya', subjectKind: kind, subjectTitle: title }),
    ).toBe(expected);
  });

  test('an unknown actor reads as someone', () => {
    expect(
      describeNotification('comment_reply', {
        actorName: null,
        subjectKind: 'comment_thread',
        subjectTitle: 'Roadmap',
      }),
    ).toBe('Someone replied in Roadmap');
  });
});

describe('first-release delivery defaults', () => {
  test('mentions reach the inbox and email only when still unread after ten minutes', () => {
    expect(NOTIFICATION_EVENTS.comment_mention.channels).toEqual({
      inbox: true,
      email: { kind: 'if_unread_after', minutes: 10 },
    });
  });

  test('replies reach the inbox and never email', () => {
    expect(NOTIFICATION_EVENTS.comment_reply.channels).toEqual({
      inbox: true,
      email: { kind: 'none' },
    });
  });

  test.each(['membership_added', 'document_shared'] as const)(
    '%s reaches the inbox and emails once access is in place',
    (type) => {
      expect(NOTIFICATION_EVENTS[type].channels).toEqual({
        inbox: true,
        email: { kind: 'once_access_delivered' },
      });
    },
  );

  test.each(['invitation_sent', 'membership_joined'] as const)(
    '%s reaches the inbox and emails at once, without waiting for access or reading',
    (type) => {
      expect(NOTIFICATION_EVENTS[type].channels).toEqual({
        inbox: true,
        email: { kind: 'immediately' },
      });
    },
  );

  test('an accepted invitation reaches the inbox and never emails', () => {
    expect(NOTIFICATION_EVENTS.invitation_accepted.channels).toEqual({
      inbox: true,
      email: { kind: 'none' },
    });
  });

  test.each(['seat_payment_declined', 'seat_bank_approval_needed'] as const)(
    '%s emails at once and stays out of the inbox',
    (type) => {
      expect(NOTIFICATION_EVENTS[type].channels).toEqual({
        inbox: false,
        email: { kind: 'immediately' },
      });
    },
  );

  test.each([
    ['comment_mention', true],
    ['comment_reply', true],
    ['thread_resolved', false],
    ['thread_reopened', false],
    ['membership_added', true],
    ['invitation_sent', true],
    ['invitation_accepted', true],
    ['membership_joined', true],
    ['seat_payment_declined', true],
    ['seat_bank_approval_needed', true],
    ['document_shared', true],
  ] as const)('%s delivered on some channel: %s', (type, delivered) => {
    expect(isNotificationEventDelivered(type)).toBe(delivered);
  });
});

describe('the dotted notification types older clients and the worker send', () => {
  test.each([
    ['comment.mention', 'comment_mention'],
    ['comment.reply', 'comment_reply'],
    ['thread.resolved', 'thread_resolved'],
    ['thread.reopened', 'thread_reopened'],
    ['membership.added', 'membership_added'],
    ['invitation.sent', 'invitation_sent'],
    ['invitation.accepted', 'invitation_accepted'],
    ['membership.joined', 'membership_joined'],
    ['seat.payment_declined', 'seat_payment_declined'],
    ['seat.bank_approval_needed', 'seat_bank_approval_needed'],
    ['file.shared', 'document_shared'],
  ] as const)('%s is stored as %s', (type, eventName) => {
    expect(notificationEventNameOfType(type)).toBe(eventName);
    expect(NOTIFICATION_TYPE_OF_EVENT_NAME[eventName]).toBe(type);
  });
});
