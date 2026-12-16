import { describe, expect, test } from 'vitest';
import type { InvitationForYou } from '@/lib/invitations-for-you';
import {
  answeringInvitation,
  IDLE_INBOX_ANSWER,
  type InboxAnswer,
  type InboxAnswerEvent,
  inboxAnswerFailure,
  shownInvitations,
  transitionInboxAnswer,
} from './inbox-answer-state';

const NORTHWIND: InvitationForYou = {
  kind: 'workspace',
  workspaceAlias: 'northwind',
  id: 'inv-1',
  workspaceId: 'ws_northwind',
  workspaceName: 'Northwind',
  invitedBy: {
    userId: 'user-inviter',
    name: 'Ada Park',
    image: null,
    email: 'inviter@example.test',
  },
  email: 'sam@example.com',
  role: 'member',
  status: 'pending',
  acceptedByYou: false,
  workspaceRole: 'member',
  brains: [],
  member: false,
  createdAt: '2026-12-01T12:00:00.000Z',
  expiresAt: '2027-01-01T12:00:00.000Z',
};
const JOINING: InboxAnswer = {
  kind: 'answering',
  invitationId: 'inv-1',
  action: 'join',
  shown: [NORTHWIND],
};
const FAILED: InboxAnswer = { kind: 'failed', message: 'Northwind no longer has room.' };

describe('transitionInboxAnswer', () => {
  const rows: readonly [string, InboxAnswer, InboxAnswerEvent, InboxAnswer][] = [
    [
      'Join starts answering that invitation',
      IDLE_INBOX_ANSWER,
      { kind: 'started', invitationId: 'inv-1', action: 'join', shown: [NORTHWIND] },
      JOINING,
    ],
    [
      'answering again after a failure clears the failure',
      FAILED,
      { kind: 'started', invitationId: 'inv-2', action: 'decline', shown: [] },
      { kind: 'answering', invitationId: 'inv-2', action: 'decline', shown: [] },
    ],
    ['an answer that lands goes back to idle', JOINING, { kind: 'answered' }, IDLE_INBOX_ANSWER],
    [
      'an answer that fails keeps its message',
      JOINING,
      { kind: 'failed', message: 'Northwind no longer has room.' },
      FAILED,
    ],
    [
      'a failure with nothing to say, such as a session that ended, goes back to idle',
      JOINING,
      { kind: 'failed', message: null },
      IDLE_INBOX_ANSWER,
    ],
    ['a result with nothing in flight changes nothing', FAILED, { kind: 'answered' }, FAILED],
    [
      'a failure with nothing in flight changes nothing',
      IDLE_INBOX_ANSWER,
      { kind: 'failed', message: 'x' },
      IDLE_INBOX_ANSWER,
    ],
  ];
  test.each(rows)('%s', (_name, answer, event, next) => {
    expect(transitionInboxAnswer(answer, event)).toEqual(next);
  });
});

describe('what each answer shows', () => {
  const rows: readonly [InboxAnswer, string | null, ReturnType<typeof answeringInvitation>][] = [
    [IDLE_INBOX_ANSWER, null, null],
    [JOINING, null, { invitationId: 'inv-1', action: 'join' }],
    [FAILED, 'Northwind no longer has room.', null],
  ];
  test.each(rows)('%o shows failure %s', (answer, failure, answering) => {
    expect({
      failure: inboxAnswerFailure(answer),
      answering: answeringInvitation(answer),
    }).toEqual({
      failure,
      answering: answering === null ? null : expect.objectContaining(answering),
    });
  });
});

describe('the invitations an answer shows', () => {
  test('an answer in flight shows the invitations listed when it started, whatever the list holds since', () => {
    expect(shownInvitations(JOINING, [])).toEqual([NORTHWIND]);
  });

  test('an answer that ends, landed or failed, shows the list again', () => {
    expect(shownInvitations(transitionInboxAnswer(JOINING, { kind: 'answered' }), [])).toEqual([]);
    expect(
      shownInvitations(transitionInboxAnswer(JOINING, { kind: 'failed', message: 'x' }), []),
    ).toEqual([]);
    expect(
      shownInvitations(transitionInboxAnswer(JOINING, { kind: 'failed', message: null }), []),
    ).toEqual([]);
  });
});
