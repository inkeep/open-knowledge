import { describe, expect, it } from 'vitest';
import {
  accessRecheckDelayMs,
  automaticRecheckDelayMs,
  type BrainAdmission,
  type BrainAdmissionEvent,
  INITIAL_BRAIN_ADMISSION,
  passiveRecheckIsQuiet,
  pausedForAccess,
  RETRY_WITH_BACKOFF,
  transitionBrainAdmission,
} from './brain-admission-state';

const admitted: BrainAdmission = {
  collaboration: 'admitted',
  confirmedBrain: '/acme/roadmap',
  failedBrain: null,
  failedChecks: 0,
  failedRetry: RETRY_WITH_BACKOFF,
};
const held: BrainAdmission = { ...admitted, collaboration: 'held' };
const heldAfterFailures: BrainAdmission = {
  collaboration: 'held',
  confirmedBrain: null,
  failedBrain: '/acme/roadmap',
  failedChecks: 2,
  failedRetry: { kind: 'after', ms: 2_000 },
};

describe('transitionBrainAdmission', () => {
  it.each([
    { from: admitted, event: { kind: 'hold' }, to: held },
    { from: held, event: { kind: 'release' }, to: admitted },
    { from: held, event: { kind: 'scope-reset' }, to: admitted },
    {
      from: heldAfterFailures,
      event: { kind: 'release' },
      to: {
        collaboration: 'admitted',
        confirmedBrain: null,
        failedBrain: null,
        failedChecks: 0,
        failedRetry: RETRY_WITH_BACKOFF,
      },
    },
    {
      from: heldAfterFailures,
      event: { kind: 'scope-reset' },
      to: { ...heldAfterFailures, collaboration: 'admitted' },
    },
    {
      from: heldAfterFailures,
      event: { kind: 'entry-checked', brainPath: '/acme/handbook', outcome: 'confirmed' },
      to: {
        collaboration: 'held',
        confirmedBrain: '/acme/handbook',
        failedBrain: null,
        failedChecks: 0,
        failedRetry: RETRY_WITH_BACKOFF,
      },
    },
    {
      from: heldAfterFailures,
      event: { kind: 'entry-checked', brainPath: '/acme/roadmap', outcome: 'awaiting' },
      to: {
        ...heldAfterFailures,
        failedBrain: null,
        failedChecks: 0,
        failedRetry: RETRY_WITH_BACKOFF,
      },
    },
    {
      from: held,
      event: {
        kind: 'entry-checked',
        brainPath: '/acme/roadmap',
        outcome: 'failed',
        retry: { kind: 'none' },
      },
      to: {
        ...held,
        confirmedBrain: null,
        failedBrain: '/acme/roadmap',
        failedChecks: 1,
        failedRetry: { kind: 'none' },
      },
    },
    {
      from: heldAfterFailures,
      event: { kind: 'entry-checked', brainPath: '/acme/roadmap', outcome: 'failed' },
      to: { ...heldAfterFailures, failedChecks: 3, failedRetry: { kind: 'none' } },
    },
    {
      from: admitted,
      event: { kind: 'entry-checked', brainPath: '/acme/roadmap', outcome: 'failed' },
      to: admitted,
    },
    {
      from: heldAfterFailures,
      event: { kind: 'entry-checked', brainPath: '/acme/handbook', outcome: 'failed' },
      to: {
        ...heldAfterFailures,
        failedBrain: '/acme/handbook',
        failedChecks: 1,
        failedRetry: { kind: 'none' },
      },
    },
  ] satisfies readonly {
    from: BrainAdmission;
    event: BrainAdmissionEvent;
    to: BrainAdmission;
  }[])('$event.kind moves $from.collaboration to $to.collaboration', ({ from, event, to }) => {
    expect(transitionBrainAdmission(from, event)).toEqual(to);
  });

  it.each([
    { from: held, event: { kind: 'hold' } },
    { from: heldAfterFailures, event: { kind: 'hold' } },
    { from: admitted, event: { kind: 'release' } },
    { from: admitted, event: { kind: 'scope-reset' } },
  ] satisfies readonly { from: BrainAdmission; event: BrainAdmissionEvent }[])(
    '$event.kind leaves $from.collaboration collaboration untouched',
    ({ from, event }) => {
      expect(transitionBrainAdmission(from, event)).toBe(from);
    },
  );

  it('starts admitted with no confirmed brain and no failed checks', () => {
    expect(INITIAL_BRAIN_ADMISSION).toEqual({
      collaboration: 'admitted',
      confirmedBrain: null,
      failedBrain: null,
      failedChecks: 0,
      failedRetry: RETRY_WITH_BACKOFF,
    });
  });
});

describe('pausedForAccess', () => {
  it.each([
    { name: 'admitted', admission: admitted, scope: '/acme/roadmap', paused: false },
    {
      name: 'held while the first check runs',
      admission: held,
      scope: '/acme/roadmap',
      paused: false,
    },
    {
      name: 'held after a failed check of this brain',
      admission: heldAfterFailures,
      scope: '/acme/roadmap',
      paused: true,
    },
    {
      name: 'held in another brain than the one whose check failed',
      admission: heldAfterFailures,
      scope: '/acme/handbook',
      paused: false,
    },
    {
      name: 'admitted after a failed check',
      admission: { ...heldAfterFailures, collaboration: 'admitted' },
      scope: '/acme/roadmap',
      paused: false,
    },
  ] satisfies readonly {
    name: string;
    admission: BrainAdmission;
    scope: string;
    paused: boolean;
  }[])('is $paused when $name', ({ admission, scope, paused }) => {
    expect(pausedForAccess(admission, scope)).toBe(paused);
  });
});

describe('accessRecheckDelayMs', () => {
  it('backs off from 2 seconds to at most 30 seconds and keeps retrying', () => {
    expect([1, 2, 3, 4, 5, 6, 50].map(accessRecheckDelayMs)).toEqual([
      2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000,
    ]);
  });
});

describe('automaticRecheckDelayMs', () => {
  it('waits as long as the server asked, up to the longest delay a timer can hold', () => {
    expect(automaticRecheckDelayMs({ kind: 'after', ms: 7_000 }, 1)).toBe(7_000);
    expect(automaticRecheckDelayMs({ kind: 'after', ms: 10_000_000_000 }, 1)).toBe(2_147_483_647);
    expect(automaticRecheckDelayMs({ kind: 'none' }, 1)).toBeNull();
  });
});

describe('passiveRecheckIsQuiet', () => {
  it.each([
    { scope: '/acme/roadmap', fresh: true, quiet: true },
    { scope: '/acme/roadmap', fresh: false, quiet: false },
    { scope: '/acme/handbook', fresh: true, quiet: false },
    { scope: null, fresh: true, quiet: false },
  ])('in $scope with a fresh answer $fresh is quiet: $quiet', ({ scope, fresh, quiet }) => {
    expect(passiveRecheckIsQuiet(admitted, scope, fresh)).toBe(quiet);
  });
});
