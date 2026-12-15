import { afterEach, describe, expect, test, vi } from 'vitest';
import type { CommentOutboxRecord } from '../comment-draft-repository';
import {
  classifyOutboxRecord,
  OUTBOX_RECORD_TRANSITIONS,
  type OutboxRecordEvent,
  type OutboxRecordEventKind,
  type OutboxRecordStateKind,
  outboxRecordLabel,
  stepOutboxRecord,
  supersedesEdit,
} from './outbox-record-machine';
import { claim, EVENTS, NOW, STATES, stored } from './outbox-record-machine.test-helper';

type Expected = OutboxRecordStateKind | 'removed' | 'refused';

const onlyFrom = (
  from: OutboxRecordStateKind,
  to: Expected,
): Record<OutboxRecordStateKind, Expected> => ({
  queued: 'refused',
  sending: 'refused',
  waiting: 'refused',
  'signed-out': 'refused',
  stopped: 'refused',
  failed: 'refused',
  posted: 'refused',
  [from]: to,
});

const EXPECTED: Record<OutboxRecordEventKind, Record<OutboxRecordStateKind, Expected>> = {
  claimed: {
    queued: 'sending',
    sending: 'sending',
    waiting: 'sending',
    'signed-out': 'sending',
    stopped: 'refused',
    failed: 'refused',
    posted: 'refused',
  },
  applied: onlyFrom('sending', 'posted'),
  absent: onlyFrom('sending', 'stopped'),
  refused: onlyFrom('sending', 'failed'),
  paused: onlyFrom('sending', 'signed-out'),
  deferred: onlyFrom('sending', 'waiting'),
  'gave-up': onlyFrom('sending', 'stopped'),
  held: onlyFrom('sending', 'waiting'),
  'held-signed-out': onlyFrom('sending', 'signed-out'),
  disconnected: onlyFrom('sending', 'waiting'),
  'storage-full': onlyFrom('sending', 'stopped'),
  'check-claimed': onlyFrom('posted', 'posted'),
  'check-released': onlyFrom('posted', 'posted'),
  listed: onlyFrom('posted', 'removed'),
  gone: onlyFrom('posted', 'removed'),
  'list-failed': onlyFrom('posted', 'posted'),
  'anchor-settled': onlyFrom('posted', 'posted'),
  'user-retry': {
    queued: 'refused',
    sending: 'refused',
    waiting: 'waiting',
    'signed-out': 'waiting',
    stopped: 'waiting',
    failed: 'refused',
    posted: 'posted',
  },
  'user-discard': {
    queued: 'removed',
    sending: 'refused',
    waiting: 'removed',
    'signed-out': 'removed',
    stopped: 'removed',
    failed: 'removed',
    posted: 'removed',
  },
  replaced: {
    queued: 'removed',
    sending: 'refused',
    waiting: 'removed',
    'signed-out': 'removed',
    stopped: 'removed',
    failed: 'removed',
    posted: 'removed',
  },
};

const eventKinds = Object.keys(EVENTS) as OutboxRecordEventKind[];
const stateKinds = Object.keys(STATES) as OutboxRecordStateKind[];

afterEach(() => {
  vi.restoreAllMocks();
});

describe('the outbox record machine', () => {
  test('declares a step for every event in every state', () => {
    for (const event of eventKinds)
      expect(Object.keys(OUTBOX_RECORD_TRANSITIONS[event]).sort()).toEqual([...stateKinds].sort());
  });

  test('each fixture classifies as the state it stands for', () => {
    for (const state of stateKinds) expect(classifyOutboxRecord(STATES[state]).kind).toBe(state);
  });

  test.each(eventKinds.flatMap((event) => stateKinds.map((state) => [event, state] as const)))(
    '%s in %s writes the state its table names, or refuses and leaves the record as stored',
    (event, state) => {
      const { step, next } = stepOutboxRecord(STATES[state], EVENTS[event]);
      const expected = EXPECTED[event][state];
      if (expected === 'refused') {
        expect(step.kind).toBe('refuse');
        expect(next).toBe(STATES[state]);
        return;
      }
      expect(step).toEqual({ kind: 'move', to: expected });
      expect(next === null ? 'removed' : classifyOutboxRecord(next).kind).toBe(expected);
    },
  );
});

describe('stored writes', () => {
  test('a write that would not land in the state its table names is refused loudly', () => {
    expect(() =>
      stepOutboxRecord(STATES.sending, { ...EVENTS.held, lastStatus: 401 } as OutboxRecordEvent),
    ).toThrow('outbox held in sending wrote signed-out, not waiting');
  });

  test('a claim counts the attempt, marks it and holds the record for this tab', () => {
    const { next } = stepOutboxRecord(STATES.waiting, {
      ...EVENTS.claimed,
      kind: 'claimed',
      check: 'read-back',
    } as OutboxRecordEvent);
    expect(next).toMatchObject({
      status: 'attempting',
      attempts: 2,
      attemptMarkers: true,
      claim,
      unconfirmed: 'read-back',
    });
  });

  test('a posted comment is kept until listed, with its anchor handoff only when another tab holds the passage', () => {
    const anchored = {
      ...STATES.sending,
      anchorState: 'pending' as const,
      unconfirmed: 'resend' as const,
    };
    const here = stepOutboxRecord(anchored, EVENTS.applied).next;
    expect(here).toEqual({
      ...stored({ schemaVersion: 2, attempts: 0 }),
      status: 'confirmed',
      threadId: 'thread-1',
      lastStatus: 200,
      nextAttemptAt: NOW,
    });
    expect(classifyOutboxRecord(here as CommentOutboxRecord)).toMatchObject({
      kind: 'posted',
      awaiting: 'list',
    });
    const elsewhere = stepOutboxRecord(anchored, {
      kind: 'applied',
      threadId: 'thread-1',
      at: NOW + 10_000,
      handoff: true,
    }).next;
    expect(elsewhere).toMatchObject({ status: 'confirmed', anchorState: 'pending' });
    expect(classifyOutboxRecord(elsewhere as CommentOutboxRecord)).toMatchObject({
      kind: 'posted',
      awaiting: 'anchor-handoff',
      at: NOW + 10_000,
    });
  });

  test('giving up after the last try stops the comment and keeps its pending check', () => {
    expect(stepOutboxRecord({ ...STATES.sending, attempts: 8 }, EVENTS['gave-up']).next).toEqual({
      ...stored({ schemaVersion: 2, attempts: 8 }),
      status: 'unknown',
      parked: 'retries',
      unconfirmed: 'read-back',
      lastStatus: 503,
      nextAttemptAt: NOW + 2000,
    });
  });

  test('a sign-in pause is stored as blocked by 401, with no park marker', () => {
    const paused = stepOutboxRecord(STATES.sending, EVENTS.paused).next;
    expect(paused).toMatchObject({ status: 'blocked', lastStatus: 401, nextAttemptAt: NOW + 2000 });
    expect(paused).not.toHaveProperty('parked');
    expect(paused).not.toHaveProperty('claim');
  });

  test('a disconnected or held answer can give back the attempt it counted', () => {
    expect(stepOutboxRecord(STATES.sending, EVENTS.disconnected).next).toMatchObject({
      status: 'unknown',
      attempts: 0,
      lastStatus: null,
      nextAttemptAt: NOW + 4000,
    });
    expect(
      stepOutboxRecord(STATES.sending, { ...EVENTS.held, uncount: true } as OutboxRecordEvent).next,
    ).toMatchObject({ status: 'blocked', attempts: 0, lastStatus: 409 });
  });

  test('checking a posted comment after its eighth list read stops checking instead of claiming it', () => {
    const tired = { ...STATES.posted, attempts: 8 };
    expect(stepOutboxRecord(tired, EVENTS['check-claimed']).next).toEqual({
      ...tired,
      parked: 'retries',
    });
    expect(stepOutboxRecord(STATES.posted, EVENTS['check-claimed']).next).toEqual({
      ...STATES.posted,
      attempts: 1,
      claim,
    });
  });

  test('Try again on a posted comment whose list read stopped starts its list checks over', () => {
    const stopped = { ...STATES.posted, attempts: 8, parked: 'retries' as const, lastStatus: 401 };
    expect(stepOutboxRecord(stopped, EVENTS['user-retry']).next).toEqual({
      ...STATES.posted,
      attempts: 0,
      lastStatus: null,
      nextAttemptAt: NOW,
    });
  });
});

describe('records written by earlier builds', () => {
  test.each([
    ['a never-tried comment', stored(), 'queued'],
    [
      'a version 1 attempt from before markers',
      stored({ status: 'attempting', attempts: 1, attemptMarkers: undefined }),
      'sending:null',
    ],
    [
      'a version 2 attempt awaiting a read-back',
      stored({
        schemaVersion: 2,
        status: 'attempting',
        attempts: 2,
        unconfirmed: 'read-back',
        claim,
      }),
      'sending:read-back',
    ],
    ['an answer with no status', stored({ status: 'unknown', attempts: 1 }), 'waiting:unanswered'],
    [
      'a server error',
      stored({ status: 'unknown', attempts: 1, lastStatus: 502 }),
      'waiting:retryable',
    ],
    [
      'a paced answer',
      stored({ status: 'blocked', attempts: 1, lastStatus: 429 }),
      'waiting:paced',
    ],
    [
      'an account change during the send',
      stored({ status: 'blocked', attempts: 1, lastStatus: 409 }),
      'waiting:held',
    ],
    ['a sign-in pause', stored({ status: 'blocked', attempts: 1, lastStatus: 401 }), 'signed-out'],
    [
      'a comment gone from the server',
      stored({ schemaVersion: 2, status: 'unknown', parked: 'absent', lastStatus: 404 }),
      'stopped:absent',
    ],
    [
      'a full brain',
      stored({
        schemaVersion: 2,
        status: 'unknown',
        parked: 'retries',
        lastRefusal: 'project-storage-full',
      }),
      'stopped:storage-full',
    ],
    ['a final refusal', stored({ status: 'failed', lastStatus: 403 }), 'failed'],
    [
      'a confirmed reply',
      stored({
        status: 'confirmed',
        threadId: 't',
        lastStatus: 200,
        operation: { kind: 'reply', operationId: 'r', threadId: 't', payload: { body: 'x' } },
      }),
      'posted:list',
    ],
    [
      'a reply whose list reads stopped',
      stored({
        schemaVersion: 2,
        status: 'confirmed',
        threadId: 't',
        parked: 'retries',
        lastStatus: 503,
      }),
      'posted:stopped',
    ],
    [
      'a create handed to the tab holding its passage',
      stored({
        status: 'confirmed',
        threadId: 't',
        lastStatus: 200,
        anchor: { from: 1, to: 3, text: 'hi' },
        anchorState: 'pending',
      }),
      'posted:anchor-handoff',
    ],
  ] as const)('%s classifies without a migration', (_name, record, expected) => {
    const state = classifyOutboxRecord(record);
    const label = state.kind === 'sending' ? `sending:${state.check}` : outboxRecordLabel(record);
    expect(label).toBe(expected);
  });
});

describe('which edit of a message is the newer one', () => {
  const edit = (operationId: string, clientCreatedAt: number | undefined, messageId = 'm') => ({
    kind: 'edit' as const,
    operationId,
    clientCreatedAt,
    threadId: 't',
    messageId,
    payload: { body: operationId },
  });

  test('the edit queued later supersedes the earlier one, whatever their IDs', () => {
    const earlier = edit('b', 1_000);
    const later = edit('a', 2_000);
    expect(supersedesEdit(later, earlier)).toBe(true);
    expect(supersedesEdit(earlier, later)).toBe(false);
  });

  test.each([
    ['queued in the same millisecond', 1_000, 1_000],
    ['queued by a build that kept no time', undefined, undefined],
  ])('of two edits %s, exactly one supersedes the other', (_name, left, right) => {
    const one = edit('a', left);
    const other = edit('b', right);
    expect([supersedesEdit(one, other), supersedesEdit(other, one)].sort()).toEqual([false, true]);
  });

  test('an edit of another message never supersedes', () => {
    expect(supersedesEdit(edit('a', 2_000, 'other'), edit('b', 1_000))).toBe(false);
  });
});
