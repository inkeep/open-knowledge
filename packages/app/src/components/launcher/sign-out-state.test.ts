import { describe, expect, it } from 'vitest';
import {
  NOT_SIGNING_OUT,
  type SignOutEvent,
  type SignOutState,
  signOutBusy,
  transitionSignOut,
} from './sign-out-state';

const requesting: SignOutState = { kind: 'requesting' };
const failed: SignOutState = { kind: 'failed' };
const leaving: SignOutState = { kind: 'leaving' };

describe('transitionSignOut', () => {
  it.each<{
    readonly from: SignOutState;
    readonly event: SignOutEvent;
    readonly to: SignOutState;
  }>([
    { from: NOT_SIGNING_OUT, event: { kind: 'requested' }, to: requesting },
    { from: failed, event: { kind: 'requested' }, to: requesting },
    { from: requesting, event: { kind: 'requested' }, to: requesting },
    { from: leaving, event: { kind: 'requested' }, to: leaving },
    { from: requesting, event: { kind: 'refused' }, to: failed },
    { from: requesting, event: { kind: 'answered' }, to: leaving },
    { from: NOT_SIGNING_OUT, event: { kind: 'refused' }, to: NOT_SIGNING_OUT },
    { from: NOT_SIGNING_OUT, event: { kind: 'answered' }, to: NOT_SIGNING_OUT },
    { from: failed, event: { kind: 'answered' }, to: failed },
    { from: leaving, event: { kind: 'refused' }, to: leaving },
  ])('$from.kind --$event.kind--> $to.kind', ({ from, event, to }) => {
    expect(transitionSignOut(from, event)).toEqual(to);
  });

  it('keeps the same state when an event changes nothing, so the page does not re-render', () => {
    expect(transitionSignOut(requesting, { kind: 'requested' })).toBe(requesting);
    expect(transitionSignOut(leaving, { kind: 'answered' })).toBe(leaving);
  });
});

describe('signOutBusy', () => {
  it('holds the controls while the request is out and after it is answered, until the page leaves', () => {
    expect([NOT_SIGNING_OUT, requesting, failed, leaving].map(signOutBusy)).toEqual([
      false,
      true,
      false,
      true,
    ]);
  });
});
