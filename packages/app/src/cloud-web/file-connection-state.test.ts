import { describe, expect, test } from 'vitest';
import type { ReadOnlyRejection } from '@/editor/read-only-document';
import {
  FILE_REJECTION_OUTCOME,
  type FileCheckAnswer,
  type FileCheckTrigger,
  type FileConnectionEvent,
  type FileConnectionState,
  fileConnectionLabel,
  liveFileConnection,
  stepFileConnection,
} from './file-connection-state';

const LIVE = liveFileConnection(false);
type Answer = FileCheckAnswer<string>;
type Event = FileConnectionEvent<string>;

const ALLOWED: Answer = { kind: 'allowed', renamedTo: null };
const RENAMED: Answer = { kind: 'allowed', renamedTo: 'renamed' };
const REVOKED: Answer = { kind: 'refused', cause: 'file-refused' };
const OTHER_ACCOUNT: Answer = { kind: 'refused', cause: 'account-changed' };
const NO_ANSWER: Answer = { kind: 'could-not-connect' };

function run(state: FileConnectionState, ...events: Event[]): FileConnectionState {
  return events.reduce((current, event) => stepFileConnection(current, event).state, state);
}

function checked(state: FileConnectionState, trigger: FileCheckTrigger, answer: Answer): Event {
  return { kind: 'checked', trigger, generation: state.generation, answer };
}

const couldNotConnect = run(LIVE, { kind: 'rejected', rejection: 'resident-limit' });
const refused = run(LIVE, { kind: 'rejected', rejection: 'doc-deleted' });
const retrying = run(couldNotConnect, { kind: 'retry-requested', source: 'manual' });
const retryingQuietly = run(couldNotConnect, { kind: 'retry-requested', source: 'reconnect' });

describe('what a protocol rejection means for the page', () => {
  test.each<[ReadOnlyRejection, 'recheck' | 'refused' | 'could-not-connect']>([
    ['permission-denied', 'recheck'],
    ['resident-limit', 'could-not-connect'],
    ['document-open-too-large', 'could-not-connect'],
    ['project-open-failed', 'could-not-connect'],
    ['server-instance-mismatch', 'could-not-connect'],
    ['doc-lineage-mismatch', 'could-not-connect'],
    ['client-outdated', 'could-not-connect'],
    ['unknown-rejection', 'could-not-connect'],
    ['policy-close', 'could-not-connect'],
    ['principal_mismatch', 'refused'],
    ['doc-deleted', 'refused'],
    ['document-not-text', 'refused'],
    ['edit-access-required', 'refused'],
  ])('%s: %s', (rejection, outcome) => {
    expect(FILE_REJECTION_OUTCOME[rejection]).toBe(outcome);
    const step = stepFileConnection(LIVE, { kind: 'rejected', rejection });
    if (outcome === 'recheck') {
      expect(step.state).toBe(LIVE);
      expect(step.effect).toEqual({ kind: 'check', trigger: 'admission-denied', generation: 0 });
    } else {
      expect(step.state).toEqual({
        kind: 'unavailable',
        generation: 1,
        failure: outcome,
        cause: rejection,
        retry: null,
      });
      expect(step.effect).toEqual({ kind: 'none' });
    }
  });

  test('a refusal stays a refusal when a connection failure follows it', () => {
    expect(run(refused, { kind: 'rejected', rejection: 'policy-close' })).toEqual({
      ...refused,
      generation: 2,
    });
  });

  test('a refusal replaces a connection failure', () => {
    expect(run(couldNotConnect, { kind: 'rejected', rejection: 'principal_mismatch' })).toEqual({
      kind: 'unavailable',
      generation: 2,
      failure: 'refused',
      cause: 'principal_mismatch',
      retry: null,
    });
  });

  test('a rejection during a retry ends the retry and makes its answer stale', () => {
    const rejected = run(retrying, { kind: 'rejected', rejection: 'doc-deleted' });
    expect(rejected).toMatchObject({ kind: 'unavailable', failure: 'refused', retry: null });
    expect(stepFileConnection(rejected, checked(retrying, 'retry', ALLOWED))).toEqual({
      state: rejected,
      effect: { kind: 'none' },
    });
  });
});

describe('a dropped connection', () => {
  test('always asks for a check under the current generation', () => {
    for (const state of [LIVE, couldNotConnect, refused])
      expect(stepFileConnection(state, { kind: 'disconnected' })).toEqual({
        state,
        effect: { kind: 'check', trigger: 'disconnected', generation: state.generation },
      });
  });

  test.each<[string, Answer, FileConnectionState, string]>([
    ['still allowed keeps the page live', ALLOWED, LIVE, 'none'],
    ['no answer keeps the page live while the socket reconnects', NO_ANSWER, LIVE, 'none'],
    ['a rename follows the file', RENAMED, LIVE, 'follow-rename'],
    [
      'a revoked file refuses the page',
      REVOKED,
      {
        kind: 'unavailable',
        generation: 1,
        failure: 'refused',
        cause: 'file-refused',
        retry: null,
      },
      'none',
    ],
    [
      'another account refuses the page',
      OTHER_ACCOUNT,
      {
        kind: 'unavailable',
        generation: 1,
        failure: 'refused',
        cause: 'account-changed',
        retry: null,
      },
      'none',
    ],
  ])('answered while live: %s', (_case, answer, next, effect) => {
    const step = stepFileConnection(LIVE, checked(LIVE, 'disconnected', answer));
    expect(step.state).toEqual(next);
    expect(step.effect.kind).toBe(effect);
  });

  test('a refused page never follows a rename it learns of later', () => {
    expect(stepFileConnection(refused, checked(refused, 'disconnected', RENAMED))).toEqual({
      state: refused,
      effect: { kind: 'none' },
    });
  });
});

describe('a denied subscription', () => {
  test.each<[string, Answer, Partial<FileConnectionState> | null]>([
    [
      'access that still checks out offers a retry',
      ALLOWED,
      { failure: 'could-not-connect', cause: 'still-denied' },
    ],
    [
      'no answer offers a retry',
      NO_ANSWER,
      { failure: 'could-not-connect', cause: 'check-failed' },
    ],
    ['a revoked file refuses the page', REVOKED, { failure: 'refused', cause: 'file-refused' }],
    ['a rename follows the file', RENAMED, null],
  ])('%s', (_case, answer, failure) => {
    const step = stepFileConnection(LIVE, checked(LIVE, 'admission-denied', answer));
    if (failure === null) {
      expect(step).toEqual({
        state: LIVE,
        effect: { kind: 'follow-rename', target: 'renamed', announce: false },
      });
      return;
    }
    expect(step.state).toEqual({ kind: 'unavailable', generation: 1, retry: null, ...failure });
    expect(step.effect).toEqual({ kind: 'none' });
  });

  test('a refused page that learns of a rename stays refused', () => {
    expect(run(refused, checked(refused, 'admission-denied', RENAMED))).toEqual({
      ...refused,
      generation: 2,
    });
  });
});

describe('retrying from the unavailable page', () => {
  test('a manual retry checks again and announces the arrival', () => {
    const step = stepFileConnection(couldNotConnect, { kind: 'retry-requested', source: 'manual' });
    expect(step.state).toEqual({ ...couldNotConnect, retry: { announce: true } });
    expect(step.effect).toEqual({ kind: 'check', trigger: 'retry', generation: 1 });
  });

  test('a reconnect retry checks again quietly', () => {
    expect(retryingQuietly).toEqual({ ...couldNotConnect, retry: { announce: false } });
  });

  test('a reconnect during a retry starts nothing more', () => {
    expect(stepFileConnection(retrying, { kind: 'retry-requested', source: 'reconnect' })).toEqual({
      state: retrying,
      effect: { kind: 'none' },
    });
  });

  test('a manual retry during a quiet one joins it and makes it announce', () => {
    expect(
      stepFileConnection(retryingQuietly, { kind: 'retry-requested', source: 'manual' }),
    ).toEqual({ state: retrying, effect: { kind: 'none' } });
  });

  test('a refused page has no retry to start, by hand or on reconnect', () => {
    for (const source of ['manual', 'reconnect'] as const)
      expect(stepFileConnection(refused, { kind: 'retry-requested', source })).toEqual({
        state: refused,
        effect: { kind: 'none' },
      });
  });

  test('a live page has no retry to start', () => {
    expect(stepFileConnection(LIVE, { kind: 'retry-requested', source: 'manual' })).toEqual({
      state: LIVE,
      effect: { kind: 'none' },
    });
  });

  test.each<[string, FileConnectionState, Answer, FileConnectionState]>([
    [
      'allowed goes live and announces',
      retrying,
      ALLOWED,
      { kind: 'live', generation: 1, announceArrival: true },
    ],
    [
      'allowed after a reconnect goes live quietly',
      retryingQuietly,
      ALLOWED,
      { kind: 'live', generation: 1, announceArrival: false },
    ],
    [
      'refused shows the refusal',
      retrying,
      OTHER_ACCOUNT,
      {
        kind: 'unavailable',
        generation: 2,
        failure: 'refused',
        cause: 'account-changed',
        retry: null,
      },
    ],
    [
      'no answer offers the retry again',
      retrying,
      NO_ANSWER,
      {
        kind: 'unavailable',
        generation: 2,
        failure: 'could-not-connect',
        cause: 'check-failed',
        retry: null,
      },
    ],
  ])('answered: %s', (_case, state, answer, next) => {
    expect(stepFileConnection(state, checked(state, 'retry', answer))).toEqual({
      state: next,
      effect: { kind: 'none' },
    });
  });

  test('a retry that finds the file renamed follows it, carrying the announcement', () => {
    expect(stepFileConnection(retrying, checked(retrying, 'retry', RENAMED))).toEqual({
      state: couldNotConnect,
      effect: { kind: 'follow-rename', target: 'renamed', announce: true },
    });
  });

  test('a retry answer with no retry in flight changes nothing', () => {
    expect(stepFileConnection(couldNotConnect, checked(couldNotConnect, 'retry', ALLOWED))).toEqual(
      {
        state: couldNotConnect,
        effect: { kind: 'none' },
      },
    );
  });
});

describe('stale answers and renames', () => {
  test('an answer from an older generation changes nothing', () => {
    const stale: Event = { ...checked(LIVE, 'disconnected', REVOKED) };
    expect(stepFileConnection(couldNotConnect, stale)).toEqual({
      state: couldNotConnect,
      effect: { kind: 'none' },
    });
  });

  test('a socket rename follows the file unless the page is refused', () => {
    const rename: Event = {
      kind: 'rename-observed',
      answer: { kind: 'allowed', renamedTo: 'renamed' },
    };
    expect(stepFileConnection(LIVE, rename).effect).toEqual({
      kind: 'follow-rename',
      target: 'renamed',
      announce: false,
    });
    expect(stepFileConnection(couldNotConnect, rename).effect.kind).toBe('follow-rename');
    expect(stepFileConnection(refused, rename).effect.kind).toBe('none');
    expect(
      stepFileConnection(LIVE, {
        kind: 'rename-observed',
        answer: { kind: 'allowed', renamedTo: null },
      }).effect.kind,
    ).toBe('none');
  });

  test('a socket rename whose file check fails leaves the page unavailable rather than live', () => {
    expect(
      stepFileConnection(LIVE, { kind: 'rename-observed', answer: { kind: 'could-not-connect' } })
        .state,
    ).toEqual({
      kind: 'unavailable',
      generation: 1,
      failure: 'could-not-connect',
      cause: 'check-failed',
      retry: null,
    });
    expect(
      stepFileConnection(LIVE, {
        kind: 'rename-observed',
        answer: { kind: 'refused', cause: 'file-refused' },
      }).state,
    ).toMatchObject({ kind: 'unavailable', failure: 'refused', cause: 'file-refused' });
  });

  test('a socket rename whose file check shows no move leaves the page unavailable with a retry', () => {
    const unmoved = run(LIVE, { kind: 'rename-observed', answer: ALLOWED });
    expect(unmoved).toEqual({
      kind: 'unavailable',
      generation: 1,
      failure: 'could-not-connect',
      cause: 'check-failed',
      retry: null,
    });
    expect(fileConnectionLabel(unmoved)).toBe('could-not-connect');
    const retrying = run(unmoved, { kind: 'retry-requested', source: 'manual' });
    expect(run(retrying, checked(retrying, 'retry', ALLOWED))).toEqual({
      kind: 'live',
      generation: 1,
      announceArrival: true,
    });
  });
});

describe('the arrival announcement', () => {
  test('is made once', () => {
    const announcing = liveFileConnection(true);
    const announced = run(announcing, { kind: 'arrival-announced' });
    expect(announced).toEqual(LIVE);
    expect(run(announced, { kind: 'arrival-announced' })).toBe(announced);
    expect(run(couldNotConnect, { kind: 'arrival-announced' })).toBe(couldNotConnect);
  });
});

test('each state has one label', () => {
  expect([LIVE, couldNotConnect, refused, retrying].map(fileConnectionLabel)).toEqual([
    'live',
    'could-not-connect',
    'refused',
    'retrying',
  ]);
});
