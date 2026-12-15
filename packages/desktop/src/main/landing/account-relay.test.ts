import { type AccountSignIn, CloudAuthError } from '@inkeep/openknowledge-core/cloud-auth';
import { parseCloudServer } from '@inkeep/openknowledge-core/names';
import { ControlError } from '@inkeep/openknowledge-core/server';
import { describe, expect, test, vi } from 'vitest';
import {
  type AccountSignOutOutcome,
  type AccountStatus,
  type BackgroundProcessState,
  createAccountRelay,
} from './account-relay.ts';

const ORIGIN = 'https://app.example';

interface PendingSignIn {
  readonly signal: AbortSignal;
  resolve(answer: AccountSignIn): void;
  reject(error: unknown): void;
}

const SIGNED_IN: AccountSignIn = { signedIn: true, replacedOtherTerminalAccount: false };
const NOT_SIGNED_IN: AccountSignIn = { signedIn: false, replacedOtherTerminalAccount: false };

function rig(initial: BackgroundProcessState = 'running') {
  let state = initial;
  const listeners = new Set<() => void>();
  const signIns: PendingSignIn[] = [];
  const signOuts: string[] = [];
  const settled: string[] = [];
  const broughtToFront: number[] = [];
  const pendingUploads = { pending: 2, uploading: 1, online: true };
  let signOutOutcome: AccountSignOutOutcome = 'complete';
  let uploadsKept = false;
  let status: () => Promise<AccountStatus> = async () => 'signed-in';
  const relay = createAccountRelay<number>({
    cloudOrigin: () => ORIGIN,
    ensureSignedIn: (origin, signal) => {
      expect(origin).toBe(ORIGIN);
      return new Promise((resolve, reject) => {
        signIns.push({ signal, resolve, reject });
        signal.addEventListener('abort', () =>
          reject(new CloudAuthError('sign-in-cancelled', 'Sign-in was cancelled.')),
        );
      });
    },
    signOut: async (origin) => {
      signOuts.push(origin);
      settled.push(`signed out ${origin}`);
      return signOutOutcome;
    },
    accountStatus: () => status(),
    bringToFront: (window) => broughtToFront.push(window),
    backgroundProcess: {
      current: () => state,
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    uploads: {
      pending: async (origin) => {
        expect(origin).toBe(ORIGIN);
        return pendingUploads;
      },
      settle: async (origin, choice) => {
        settled.push(`settled ${origin} ${choice}`);
        return { uploadsKept };
      },
    },
    logger: { warn: () => undefined },
  });
  return {
    relay,
    signIns,
    signOuts,
    settled,
    broughtToFront,
    pendingUploads,
    setState(next: BackgroundProcessState) {
      state = next;
      for (const listener of listeners) listener();
    },
    setSignOutOutcome(outcome: AccountSignOutOutcome) {
      signOutOutcome = outcome;
    },
    keepUploadsAtSettle() {
      uploadsKept = true;
    },
    setStatus(next: () => Promise<AccountStatus>) {
      status = next;
    },
    listeners,
  };
}

describe('signing in from a window', () => {
  test('two windows each wait on the sign-in they asked for; one stopping ends only its own wait', async () => {
    const r = rig();
    const first = r.relay.signIn(1, 'sign-in-a');
    const second = r.relay.signIn(2, 'sign-in-b');
    await vi.waitFor(() => expect(r.signIns).toHaveLength(2));

    r.relay.stopWaiting(1, 'sign-in-a');
    expect(await first).toEqual({ kind: 'stopped-waiting' });
    expect(r.signIns[1]?.signal.aborted).toBe(false);

    r.signIns[1]?.resolve(SIGNED_IN);
    expect(await second).toEqual({ kind: 'signed-in', replacedOtherTerminalAccount: false });
  });

  test("a sign-in that replaced the terminal's sign-in of another account says so to the window", async () => {
    const r = rig();
    const answer = r.relay.signIn(1, 'sign-in');
    await vi.waitFor(() => expect(r.signIns).toHaveLength(1));
    r.signIns[0]?.resolve({ signedIn: true, replacedOtherTerminalAccount: true });
    expect(await answer).toEqual({ kind: 'signed-in', replacedOtherTerminalAccount: true });
  });

  test('a finished sign-in brings the window that asked for it to the front', async () => {
    const r = rig();
    const other = r.relay.signIn(1, 'sign-in-a');
    const answer = r.relay.signIn(2, 'sign-in-b');
    await vi.waitFor(() => expect(r.signIns).toHaveLength(2));
    expect(r.broughtToFront).toEqual([]);

    r.signIns[1]?.resolve(SIGNED_IN);
    await answer;
    expect(r.broughtToFront).toEqual([2]);

    r.relay.stopWaiting(1, 'sign-in-a');
    await other;
    expect(r.broughtToFront).toEqual([2]);
  });

  test('a deleted account brings its window to the front, and a sign-in that fails leaves the browser there', async () => {
    const r = rig();
    const deleted = r.relay.signIn(1, 'deleted');
    const failed = r.relay.signIn(2, 'failed');
    const without = r.relay.signIn(3, 'without');
    await vi.waitFor(() => expect(r.signIns).toHaveLength(3));
    r.signIns[0]?.reject(new CloudAuthError('account-deactivated', 'This account was deleted.'));
    r.signIns[1]?.reject(new CloudAuthError('sign-in-failed', 'nope'));
    r.signIns[2]?.resolve(NOT_SIGNED_IN);
    await Promise.all([deleted, failed, without]);
    expect(r.broughtToFront).toEqual([1]);
  });

  test('stopping is per window: the same sign-in id from another window does not end this wait', async () => {
    const r = rig();
    const waiting = r.relay.signIn(1, 'same-id');
    await vi.waitFor(() => expect(r.signIns).toHaveLength(1));
    r.relay.stopWaiting(2, 'same-id');
    expect(r.signIns[0]?.signal.aborted).toBe(false);
    r.signIns[0]?.resolve(SIGNED_IN);
    expect(await waiting).toEqual({ kind: 'signed-in', replacedOtherTerminalAccount: false });
  });

  test('while the background process is starting the sign-in waits, and goes on once it runs', async () => {
    const r = rig('starting');
    const answer = r.relay.signIn(1, 'sign-in');
    await vi.waitFor(() => expect(r.listeners.size).toBe(1));
    expect(r.signIns).toHaveLength(0);
    r.setState('running');
    await vi.waitFor(() => expect(r.signIns).toHaveLength(1));
    r.signIns[0]?.resolve(SIGNED_IN);
    expect(await answer).toEqual({ kind: 'signed-in', replacedOtherTerminalAccount: false });
    expect(r.listeners.size).toBe(0);
  });

  test('a person can stop waiting while the background process is still starting', async () => {
    const r = rig('starting');
    const answer = r.relay.signIn(1, 'sign-in');
    r.relay.stopWaiting(1, 'sign-in');
    expect(await answer).toEqual({ kind: 'stopped-waiting' });
    expect(r.signIns).toHaveLength(0);
  });

  test('when the background process needs the person, the sign-in answers at once and asks nothing', async () => {
    const r = rig('needs-you');
    expect(await r.relay.signIn(1, 'sign-in')).toEqual({ kind: 'background-process-needs-you' });
    const starting = rig('starting');
    const answer = starting.relay.signIn(1, 'sign-in');
    starting.setState('needs-you');
    expect(await answer).toEqual({ kind: 'background-process-needs-you' });
    expect(starting.signIns).toHaveLength(0);
  });

  test('a sign-in that ends without an account answers not signed in', async () => {
    const r = rig();
    const answer = r.relay.signIn(1, 'sign-in');
    await vi.waitFor(() => expect(r.signIns).toHaveLength(1));
    r.signIns[0]?.resolve(NOT_SIGNED_IN);
    expect(await answer).toEqual({ kind: 'not-signed-in' });
  });

  test.each([
    ['cancels', 'Sign-in was cancelled.'],
    ['supersedes with a newer attempt', 'This sign-in was superseded.'],
  ])(
    'a sign-in the account %s answers not signed in, with nothing to show',
    async (_how, message) => {
      const r = rig();
      const answer = r.relay.signIn(1, 'sign-in');
      await vi.waitFor(() => expect(r.signIns).toHaveLength(1));
      r.signIns[0]?.reject(new CloudAuthError('sign-in-cancelled', message));
      expect(await answer).toEqual({ kind: 'not-signed-in' });
    },
  );

  test.each([
    [
      'the browser sign-in failing',
      new CloudAuthError('sign-in-failed', 'The browser sign-in failed.'),
    ],
    ['the sign-in timing out', new CloudAuthError('sign-in-timeout', 'The sign-in took too long.')],
    [
      'the Cloud being unreachable',
      new CloudAuthError('cloud-unreachable', 'The Cloud cannot be reached.'),
    ],
    ['an error with no code', new Error('socket hang up')],
  ])('a sign-in that ends by %s answers failed', async (_what, error) => {
    const r = rig();
    const answer = r.relay.signIn(1, 'sign-in');
    await vi.waitFor(() => expect(r.signIns).toHaveLength(1));
    r.signIns[0]?.reject(error);
    expect(await answer).toEqual({ kind: 'failed' });
  });

  test('a deactivated account is refused by name', async () => {
    const r = rig();
    const answer = r.relay.signIn(1, 'sign-in');
    await vi.waitFor(() => expect(r.signIns).toHaveLength(1));
    r.signIns[0]?.reject(
      new CloudAuthError('account-deactivated', 'This account was deactivated.'),
    );
    expect(await answer).toEqual({ kind: 'refused', refusal: 'account-deactivated' });
  });

  test('a background process that cannot be reached mid-sign-in needs the person', async () => {
    const r = rig();
    const answer = r.relay.signIn(1, 'sign-in');
    await vi.waitFor(() => expect(r.signIns).toHaveLength(1));
    r.signIns[0]?.reject(new ControlError('failed', 'The background process is not running.'));
    expect(await answer).toEqual({ kind: 'background-process-needs-you' });
  });

  test("a window that closes stops its own waits and nobody else's", async () => {
    const r = rig();
    const closing = r.relay.signIn(1, 'sign-in-a');
    const staying = r.relay.signIn(2, 'sign-in-b');
    await vi.waitFor(() => expect(r.signIns).toHaveLength(2));
    r.relay.windowClosed(1);
    expect(await closing).toEqual({ kind: 'stopped-waiting' });
    expect(r.signIns[1]?.signal.aborted).toBe(false);
    r.signIns[1]?.resolve(SIGNED_IN);
    expect(await staying).toEqual({ kind: 'signed-in', replacedOtherTerminalAccount: false });
  });
});

describe('signing out from a window', () => {
  test.each([
    ['complete', { kind: 'signed-out', serverConfirmed: true, uploadsKept: false }],
    ['server-unconfirmed', { kind: 'signed-out', serverConfirmed: false, uploadsKept: false }],
    ['kept-on-device', { kind: 'background-process-needs-you', uploadsKept: false }],
  ] as const)('a sign-out that ends %s answers %j', async (outcome, answer) => {
    const r = rig();
    r.setSignOutOutcome(outcome);
    expect(await r.relay.signOut('keep')).toEqual(answer);
    expect(r.signOuts).toEqual([ORIGIN]);
  });

  test.each([
    ['complete', 'signed-out'],
    ['kept-on-device', 'background-process-needs-you'],
  ] as const)(
    'a Discard whose files are kept after all says so in the answer of a sign-out that ends %s',
    async (outcome, kind) => {
      const r = rig();
      r.setSignOutOutcome(outcome);
      r.keepUploadsAtSettle();
      expect(await r.relay.signOut('discard')).toMatchObject({ kind, uploadsKept: true });
    },
  );

  test.each(['keep', 'discard'] as const)(
    'the files still uploading are settled as the person chose (%s) before the account is signed out',
    async (choice) => {
      const r = rig();
      await r.relay.signOut(choice);
      expect(r.settled).toEqual([`settled ${ORIGIN} ${choice}`, `signed out ${ORIGIN}`]);
    },
  );

  test("the count of files still uploading is the uploads' count for this build's Cloud", async () => {
    const r = rig();
    expect(await r.relay.signOutPending()).toEqual(r.pendingUploads);
  });

  test('when the background process needs the person, the sign-out answers at once and sends nothing', async () => {
    const r = rig('needs-you');
    expect(await r.relay.signOut('discard')).toEqual({
      kind: 'background-process-needs-you',
      uploadsKept: false,
    });
    expect(r.signOuts).toEqual([]);
    expect(r.settled).toEqual([]);
  });
});

describe('whether someone is signed in to a Cloud server', () => {
  const server = parseCloudServer(ORIGIN);
  const other = parseCloudServer('https://other.example');
  if (server === undefined || other === undefined) throw new Error('fixture server refused');

  test('answers from the account read for this build’s Cloud server only', async () => {
    const r = rig();
    expect(await r.relay.signedIn(server)).toBe('signed-in');
    expect(await r.relay.signedIn(other)).toBe('signed-out');
    r.setStatus(async () => 'signed-out');
    expect(await r.relay.signedIn(server)).toBe('signed-out');
  });

  test('a background process that cannot be reached leaves the account unknown', async () => {
    const r = rig();
    r.setStatus(async () => {
      throw new ControlError('failed', 'The background process is not running.');
    });
    expect(await r.relay.signedIn(server)).toBe('unknown');
  });

  test('an account read that answers unknown leaves the account unknown', async () => {
    const r = rig();
    r.setStatus(async () => 'unknown');
    expect(await r.relay.signedIn(server)).toBe('unknown');
  });

  test('an account read that rejects leaves the account unknown', async () => {
    const r = rig();
    r.setStatus(async () => {
      throw new Error('the account read failed');
    });
    expect(await r.relay.signedIn(server)).toBe('unknown');
  });
});
