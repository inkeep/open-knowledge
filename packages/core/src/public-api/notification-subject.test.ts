import { describe, expect, it } from 'vitest';
import { notificationSubject } from './notification-subject.ts';
import type { NotificationItem } from './schemas.ts';

const WORKSPACE = '11111111-1111-4111-8111-111111111111';
const HANDBOOK = '33333333-3333-4333-8333-333333333333';
const THREAD = '55555555-5555-4555-8555-555555555555';

describe('notification subject', () => {
  const common = {
    id: 'n1',
    workspaceId: WORKSPACE,
    brainId: null,
    title: null,
    createdBy: { userId: 'usr_alex', name: 'Alex', image: null, email: 'alex@example.test' },
    actor: null,
    createdAt: '2026-12-04T09:00:00.000Z',
    updatedAt: '2026-12-04T09:00:00.000Z',
    readAt: null,
  } as const satisfies Partial<NotificationItem>;

  it('points at the subject the notification carries', () => {
    expect(
      notificationSubject({
        ...common,
        brainId: HANDBOOK,
        eventName: 'comment_reply',
        subject: { kind: 'comment_thread', threadId: THREAD },
      }),
    ).toEqual({ kind: 'comment_thread', id: THREAD });
    expect(
      notificationSubject({
        ...common,
        eventName: 'invitation_accepted',
        subject: { kind: 'invitation', invitationId: 'inv_abc' },
      }),
    ).toEqual({ kind: 'invitation', id: 'inv_abc' });
    expect(
      notificationSubject({
        ...common,
        eventName: 'document_shared',
        brainId: HANDBOOK,
        subject: { kind: 'document', documentId: 'doc_a' },
      }),
    ).toEqual({ kind: 'document', id: 'doc_a' });
    expect(
      notificationSubject({
        ...common,
        eventName: 'membership_added',
        brainId: HANDBOOK,
        subject: { kind: 'brain', brainId: HANDBOOK },
      }),
    ).toEqual({ kind: 'brain', id: HANDBOOK });
    expect(
      notificationSubject({
        ...common,
        eventName: 'membership_added',
        subject: { kind: 'workspace', workspaceId: WORKSPACE },
      }),
    ).toEqual({ kind: 'workspace', id: WORKSPACE });
  });

  it('names the member who joined from the subject, not from who is credited', () => {
    expect(
      notificationSubject({
        ...common,
        createdBy: null,
        eventName: 'membership_joined',
        subject: { kind: 'member', userId: 'usr_joiner' },
      }),
    ).toEqual({ kind: 'member', id: 'usr_joiner' });
  });

  it('has no subject for a subject kind a newer server added that this build does not know', () => {
    const fromNewerServer: NotificationItem = JSON.parse(
      JSON.stringify({
        ...common,
        eventName: 'survey_closed',
        subject: { kind: 'survey', surveyId: 's-1' },
      }),
    );
    expect(notificationSubject(fromNewerServer)).toBeNull();
  });
});
