import { describe, expect, test } from 'vitest';
import {
  batchEndsSession,
  INITIAL_INVITE_STEP,
  type InviteStepEvent,
  type InviteStepState,
  inviteDone,
  inviteOffline,
  inviteProblems,
  inviteSending,
  readInviteSubmission,
  transitionInviteStep,
} from './invite-step-state';
import type { InviteBatch, InviteResult } from './setup-workspace';

const OWN = 'jane@example.com';

function run(state: InviteStepState, ...events: readonly InviteStepEvent[]): InviteStepState {
  return events.reduce(transitionInviteStep, state);
}

const SENT: InviteResult = { email: 'ada@example.com', outcome: { status: 'sent' } };
const BUSY: InviteResult = { email: 'bo@example.com', outcome: { status: 'busy' } };
const MEMBER: InviteResult = { email: 'cy@example.com', outcome: { status: 'already-member' } };
const SIGNED_OUT: InviteResult = {
  email: 'di@example.com',
  outcome: { status: 'failed', reason: 'signed-out' },
};

function answered(emails: readonly string[], batch: InviteBatch): InviteStepEvent {
  return { kind: 'batch-answered', emails, batch };
}

describe('the invite step', () => {
  test('starts empty, editing, online and not done', () => {
    expect(INITIAL_INVITE_STEP).toEqual({
      entries: [],
      results: [],
      unsent: [],
      phase: { kind: 'editing', offline: false },
    });
    expect(inviteSending(INITIAL_INVITE_STEP)).toBe(false);
    expect(inviteOffline(INITIAL_INVITE_STEP)).toBe(false);
    expect(inviteDone(INITIAL_INVITE_STEP)).toBe(false);
    expect(inviteProblems(INITIAL_INVITE_STEP, OWN)).toEqual([]);
  });

  test('sends each address once, in lower case, when every entry is an address', () => {
    expect(
      readInviteSubmission(['Ada@Example.com', ' ada@example.com ', 'bo@example.com'], OWN),
    ).toEqual({ kind: 'ready', emails: ['ada@example.com', 'bo@example.com'] });
  });

  test.each([
    ['nothing entered', [], 'empty'],
    ['an entry that is not an address', ['not an address'], 'entries'],
    ['your own address', ['Jane@Example.com'], 'entries'],
  ] as const)('refuses to send %s', (_name, entries, refusal) => {
    expect(readInviteSubmission(entries, OWN)).toEqual({ kind: 'refused', refusal });
  });

  test('names the problem a refused send found, for the entries as they are edited', () => {
    const empty = run(INITIAL_INVITE_STEP, { kind: 'send-refused', refusal: 'empty' });
    expect(inviteProblems(empty, OWN)).toBe('empty');
    expect(inviteProblems(run(empty, { kind: 'entries-edited', entries: ['x'] }), OWN)).toEqual([]);
    const bad = run(
      INITIAL_INVITE_STEP,
      { kind: 'entries-edited', entries: ['nope', OWN, 'ada@example.com'] },
      { kind: 'send-refused', refusal: 'entries' },
    );
    expect(inviteProblems(bad, OWN)).toEqual([
      { entry: 'nope', problem: 'invalid' },
      { entry: OWN, problem: 'own-email' },
    ]);
    expect(
      inviteProblems(
        run(bad, { kind: 'entries-edited', entries: ['nope', 'ada@example.com'] }),
        OWN,
      ),
    ).toEqual([{ entry: 'nope', problem: 'invalid' }]);
  });

  test('a send clears the problems and the offline notice, and a refused send clears the notice', () => {
    const offline = run(
      INITIAL_INVITE_STEP,
      { kind: 'send-started' },
      answered(['ada@example.com'], { results: [], offline: ['ada@example.com'] }),
    );
    expect(inviteOffline(offline)).toBe(true);
    expect(inviteOffline(run(offline, { kind: 'entries-edited', entries: [] }))).toBe(true);
    expect(inviteOffline(run(offline, { kind: 'send-refused', refusal: 'empty' }))).toBe(false);

    const sending = run(
      offline,
      { kind: 'send-refused', refusal: 'empty' },
      { kind: 'send-started' },
    );
    expect(inviteSending(sending)).toBe(true);
    expect(inviteOffline(sending)).toBe(false);
    expect(inviteProblems(sending, OWN)).toEqual([]);
    expect(sending.unsent).toEqual(['ada@example.com']);
  });

  test('keeps the addresses to try again in the field and finishes when none is left', () => {
    const first = run(
      INITIAL_INVITE_STEP,
      { kind: 'entries-edited', entries: [SENT.email, BUSY.email] },
      { kind: 'send-started' },
      answered([SENT.email, BUSY.email], { results: [SENT, BUSY], offline: [] }),
    );
    expect(first).toEqual({
      ...INITIAL_INVITE_STEP,
      entries: [BUSY.email],
      results: [SENT, BUSY],
    });
    expect(inviteDone(first)).toBe(false);

    const retried = run(
      first,
      { kind: 'send-started' },
      answered([BUSY.email], {
        results: [{ email: BUSY.email, outcome: { status: 'sent' } }],
        offline: [],
      }),
    );
    expect(retried.results).toEqual([SENT, { email: BUSY.email, outcome: { status: 'sent' } }]);
    expect(retried.entries).toEqual([]);
    expect(inviteDone(retried)).toBe(true);
    expect(
      inviteDone(
        run(
          INITIAL_INVITE_STEP,
          { kind: 'send-started' },
          answered([MEMBER.email], { results: [MEMBER], offline: [] }),
        ),
      ),
    ).toBe(true);
  });

  test('keeps the addresses not sent while offline, after the ones to try again', () => {
    const state = run(
      INITIAL_INVITE_STEP,
      { kind: 'send-started' },
      answered([SENT.email, BUSY.email, 'eve@example.com'], {
        results: [SENT, BUSY],
        offline: ['eve@example.com'],
      }),
    );
    expect(state.entries).toEqual([BUSY.email, 'eve@example.com']);
    expect(state.unsent).toEqual(['eve@example.com']);
    expect(inviteOffline(state)).toBe(true);
    expect(inviteDone(state)).toBe(false);

    const resent = run(
      state,
      { kind: 'send-started' },
      answered([BUSY.email, 'eve@example.com'], {
        results: [
          { email: BUSY.email, outcome: { status: 'sent' } },
          { email: 'eve@example.com', outcome: { status: 'sent' } },
        ],
        offline: [],
      }),
    );
    expect(resent.unsent).toEqual([]);
    expect(resent.entries).toEqual([]);
    expect(inviteOffline(resent)).toBe(false);
    expect(inviteDone(resent)).toBe(true);
  });

  test('keeps the entries the field changes while a send is in flight', () => {
    const sending = run(INITIAL_INVITE_STEP, { kind: 'send-started' });
    expect(run(sending, { kind: 'entries-edited', entries: ['eve@example.com'] })).toEqual({
      ...sending,
      entries: ['eve@example.com'],
    });
  });

  const sending = run(INITIAL_INVITE_STEP, { kind: 'send-started' });
  const refused = run(INITIAL_INVITE_STEP, { kind: 'send-refused', refusal: 'empty' });
  const batch = answered([SENT.email], { results: [SENT], offline: [] });
  test.each<[string, InviteStepState, InviteStepEvent]>([
    ['a second send while one is in flight', sending, { kind: 'send-started' }],
    ['a refused send while one is in flight', sending, { kind: 'send-refused', refusal: 'empty' }],
    ['an answer with nothing sending', INITIAL_INVITE_STEP, batch],
    ['an answer after a refused send', refused, batch],
    ['a session end with nothing sending', INITIAL_INVITE_STEP, { kind: 'session-ended' }],
  ])('ignores %s', (_case, state, event) => {
    expect(transitionInviteStep(state, event)).toBe(state);
  });

  test('stops sending when the session ends', () => {
    const batch: InviteBatch = { results: [SENT, SIGNED_OUT], offline: [] };
    expect(batchEndsSession(batch)).toBe(true);
    expect(batchEndsSession({ results: [SENT, BUSY], offline: [] })).toBe(false);
    const sending = run(INITIAL_INVITE_STEP, { kind: 'send-started' });
    const ended = run(sending, { kind: 'session-ended' });
    expect(inviteSending(ended)).toBe(false);
    expect(ended).toEqual(INITIAL_INVITE_STEP);
  });
});
