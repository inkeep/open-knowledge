import { describe, expect, it } from 'vitest';
import {
  accountChangeNoted,
  boundAccountId,
  PAGE_ACCOUNT_START,
  type PageAccountEvent,
  type PageAccountSession,
  type PageAccountState,
  transitionPageAccount,
} from './page-account-state';

const SAM = 'user_sam';
const KIM = 'user_kim';

const unbound: PageAccountSession = { kind: 'unbound' };
const boundToSam: PageAccountSession = { kind: 'bound', accountId: SAM };
const changedUnbound: PageAccountSession = { kind: 'account-changed', accountId: null };
const changedFromSam: PageAccountSession = { kind: 'account-changed', accountId: SAM };
const endedUnbound: PageAccountSession = { kind: 'ended', accountId: null, accountChanged: false };
const endedForSam: PageAccountSession = { kind: 'ended', accountId: SAM, accountChanged: false };
const endedThenChanged: PageAccountSession = {
  kind: 'ended',
  accountId: SAM,
  accountChanged: true,
};
const endedUnboundThenChanged: PageAccountSession = {
  kind: 'ended',
  accountId: null,
  accountChanged: true,
};

const idle = PAGE_ACCOUNT_START.signOut;
const signingOut: PageAccountState['signOut'] = { kind: 'signing-out' };

function at(session: PageAccountSession, signOut = idle): PageAccountState {
  return { session, signOut };
}

describe('transitionPageAccount: the account session', () => {
  it.each<{
    readonly from: PageAccountSession;
    readonly event: PageAccountEvent;
    readonly to: PageAccountSession;
  }>([
    { from: unbound, event: { kind: 'account-answered', accountId: SAM }, to: boundToSam },
    { from: boundToSam, event: { kind: 'account-answered', accountId: KIM }, to: boundToSam },
    {
      from: changedUnbound,
      event: { kind: 'account-answered', accountId: SAM },
      to: changedFromSam,
    },
    {
      from: changedFromSam,
      event: { kind: 'account-answered', accountId: KIM },
      to: changedFromSam,
    },
    { from: endedUnbound, event: { kind: 'account-answered', accountId: SAM }, to: endedForSam },
    { from: endedForSam, event: { kind: 'account-answered', accountId: KIM }, to: endedForSam },
    {
      from: endedUnboundThenChanged,
      event: { kind: 'account-answered', accountId: SAM },
      to: endedThenChanged,
    },
    {
      from: endedThenChanged,
      event: { kind: 'account-answered', accountId: KIM },
      to: endedThenChanged,
    },
    { from: unbound, event: { kind: 'another-account-answered' }, to: changedUnbound },
    { from: boundToSam, event: { kind: 'another-account-answered' }, to: changedFromSam },
    { from: changedFromSam, event: { kind: 'another-account-answered' }, to: changedFromSam },
    { from: endedForSam, event: { kind: 'another-account-answered' }, to: endedThenChanged },
    { from: endedThenChanged, event: { kind: 'another-account-answered' }, to: endedThenChanged },
    {
      from: endedUnbound,
      event: { kind: 'another-account-answered' },
      to: endedUnboundThenChanged,
    },
    {
      from: endedUnboundThenChanged,
      event: { kind: 'another-account-answered' },
      to: endedUnboundThenChanged,
    },
    { from: unbound, event: { kind: 'session-ended' }, to: endedUnbound },
    { from: boundToSam, event: { kind: 'session-ended' }, to: endedForSam },
    { from: changedUnbound, event: { kind: 'session-ended' }, to: endedUnbound },
    { from: changedFromSam, event: { kind: 'session-ended' }, to: endedForSam },
    { from: endedUnbound, event: { kind: 'session-ended' }, to: endedUnbound },
    { from: endedForSam, event: { kind: 'session-ended' }, to: endedForSam },
    { from: endedThenChanged, event: { kind: 'session-ended' }, to: endedThenChanged },
    {
      from: endedUnboundThenChanged,
      event: { kind: 'session-ended' },
      to: endedUnboundThenChanged,
    },
  ])('$from.kind --$event.kind--> $to.kind', ({ from, event, to }) => {
    expect(transitionPageAccount(at(from, signingOut), event)).toEqual(at(to, signingOut));
  });

  it('keeps the same state when an event changes nothing, so the store notifies no one', () => {
    const state = at(endedThenChanged);
    expect(transitionPageAccount(state, { kind: 'session-ended' })).toBe(state);
    expect(transitionPageAccount(state, { kind: 'account-answered', accountId: KIM })).toBe(state);
    expect(transitionPageAccount(state, { kind: 'another-account-answered' })).toBe(state);
  });

  it('reads the bound account and the noted change from every session kind', () => {
    expect(
      [
        unbound,
        boundToSam,
        changedUnbound,
        changedFromSam,
        endedUnbound,
        endedForSam,
        endedUnboundThenChanged,
        endedThenChanged,
      ].map((session) => [boundAccountId(session), accountChangeNoted(session)]),
    ).toEqual([
      [null, false],
      [SAM, false],
      [null, true],
      [SAM, true],
      [null, false],
      [SAM, false],
      [null, true],
      [SAM, true],
    ]);
  });
});

describe('transitionPageAccount: sign-out', () => {
  it.each<{
    readonly from: PageAccountState['signOut'];
    readonly event: PageAccountEvent;
    readonly to: PageAccountState['signOut'];
  }>([
    { from: idle, event: { kind: 'sign-out-began' }, to: signingOut },
    { from: signingOut, event: { kind: 'sign-out-began' }, to: signingOut },
    { from: signingOut, event: { kind: 'sign-out-cancelled' }, to: idle },
    { from: idle, event: { kind: 'sign-out-cancelled' }, to: idle },
  ])('$from.kind --$event.kind--> $to.kind, whatever the session', ({ from, event, to }) => {
    expect(transitionPageAccount(at(endedForSam, from), event)).toEqual(at(endedForSam, to));
  });

  it('a sign-out already under way, or none to cancel, keeps the same state', () => {
    const signing = at(boundToSam, signingOut);
    expect(transitionPageAccount(signing, { kind: 'sign-out-began' })).toBe(signing);
    const resting = at(boundToSam);
    expect(transitionPageAccount(resting, { kind: 'sign-out-cancelled' })).toBe(resting);
  });
});
