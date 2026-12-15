import { describe, expect, it } from 'vitest';
import {
  type BrainAdmission,
  type BrainAdmissionEvent,
  INITIAL_BRAIN_ADMISSION,
  passiveRecheckIsQuiet,
  transitionBrainAdmission,
} from './brain-admission-state';

const admitted: BrainAdmission = { collaboration: 'admitted', confirmedBrain: '/acme/roadmap' };
const held: BrainAdmission = { collaboration: 'held', confirmedBrain: '/acme/roadmap' };

describe('transitionBrainAdmission', () => {
  it.each([
    { from: admitted, event: { kind: 'hold' }, to: held },
    { from: held, event: { kind: 'release' }, to: admitted },
    { from: held, event: { kind: 'scope-reset' }, to: admitted },
    {
      from: held,
      event: { kind: 'entry-checked', brainPath: '/acme/handbook', definitive: true },
      to: { collaboration: 'held', confirmedBrain: '/acme/handbook' },
    },
    {
      from: admitted,
      event: { kind: 'entry-checked', brainPath: '/acme/roadmap', definitive: false },
      to: { collaboration: 'admitted', confirmedBrain: null },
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
    { from: admitted, event: { kind: 'release' } },
    { from: admitted, event: { kind: 'scope-reset' } },
  ] satisfies readonly { from: BrainAdmission; event: BrainAdmissionEvent }[])(
    '$event.kind leaves $from.collaboration collaboration untouched',
    ({ from, event }) => {
      expect(transitionBrainAdmission(from, event)).toBe(from);
    },
  );

  it('starts admitted with no confirmed brain', () => {
    expect(INITIAL_BRAIN_ADMISSION).toEqual({
      collaboration: 'admitted',
      confirmedBrain: null,
    });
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
