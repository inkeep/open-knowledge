import {
  type createRemoteAccountAuth,
  describeCloudError,
} from '@inkeep/openknowledge-core/cloud-auth';
import type { CloudSignOutPendingChoice } from '@inkeep/openknowledge-core/desktop-bridge';
import { type CloudServer, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { ControlError } from '@inkeep/openknowledge-core/server';
import type {
  SignInAnswer,
  SignOutAnswer,
  SignOutPending,
} from '@inkeep/openknowledge-core/shell-bridge';
import { NOTHING_PENDING, type SignOutUploads } from '../cloud/sign-out-uploads.ts';

type AccountSignIn = Awaited<ReturnType<ReturnType<typeof createRemoteAccountAuth>['signIn']>>;

export type BackgroundProcessState = 'running' | 'starting' | 'needs-you';

export interface BackgroundProcessStateSource {
  current(): BackgroundProcessState;
  subscribe(listener: () => void): () => void;
}

export type AccountSignOutOutcome = 'complete' | 'server-unconfirmed' | 'kept-on-device';
export type AccountStatus = 'signed-in' | 'signed-out' | 'unknown';

export interface AccountRelayDeps<Id> {
  readonly cloudOrigin: () => string | null;
  readonly ensureSignedIn: (origin: string, signal: AbortSignal) => Promise<AccountSignIn>;
  readonly signOut: (origin: string) => Promise<AccountSignOutOutcome>;
  readonly accountStatus: (origin: string) => Promise<AccountStatus>;
  readonly backgroundProcess: BackgroundProcessStateSource;
  readonly uploads: Pick<SignOutUploads, 'pending' | 'settle'>;
  readonly bringToFront: (window: Id) => void;
  readonly logger: { warn(record: Record<string, unknown>, message: string): void };
}

export interface AccountRelay<Id> {
  signIn(window: Id, signInId: string): Promise<SignInAnswer>;
  stopWaiting(window: Id, signInId: string): void;
  signOut(pending: CloudSignOutPendingChoice): Promise<SignOutAnswer>;
  signOutPending(): Promise<SignOutPending>;
  signedIn(server: CloudServer): Promise<AccountStatus>;
  windowClosed(window: Id): void;
}

const STOPPED_WAITING: SignInAnswer = { kind: 'stopped-waiting' };
const NOT_SIGNED_IN: SignInAnswer = { kind: 'not-signed-in' };
const FAILED: SignInAnswer = { kind: 'failed' };
const NEEDS_YOU = { kind: 'background-process-needs-you' } as const;

type Readiness = 'running' | 'needs-you' | 'stopped';

export function createAccountRelay<Id>(deps: AccountRelayDeps<Id>): AccountRelay<Id> {
  const waits = new Map<Id, Map<string, AbortController>>();

  const whenReady = (signal: AbortSignal): Promise<Readiness> =>
    new Promise((resolve) => {
      let settled = false;
      let unsubscribe = (): void => {};
      const settle = (readiness: Readiness) => {
        if (settled) return;
        settled = true;
        unsubscribe();
        signal.removeEventListener('abort', check);
        resolve(readiness);
      };
      function check(): void {
        if (signal.aborted) {
          settle('stopped');
          return;
        }
        const state = deps.backgroundProcess.current();
        if (state !== 'starting') settle(state);
      }
      unsubscribe = deps.backgroundProcess.subscribe(check);
      signal.addEventListener('abort', check, { once: true });
      check();
    });

  const holdWait = (window: Id, signInId: string): AbortController => {
    const controller = new AbortController();
    const held = waits.get(window) ?? new Map<string, AbortController>();
    held.set(signInId, controller);
    waits.set(window, held);
    return controller;
  };

  const releaseWait = (window: Id, signInId: string, controller: AbortController): void => {
    const held = waits.get(window);
    if (held?.get(signInId) !== controller) return;
    held.delete(signInId);
    if (held.size === 0) waits.delete(window);
  };

  return {
    async signIn(window, signInId) {
      const origin = deps.cloudOrigin();
      if (origin === null) return NOT_SIGNED_IN;
      const controller = holdWait(window, signInId);
      try {
        const readiness = await whenReady(controller.signal);
        if (readiness === 'stopped') return STOPPED_WAITING;
        if (readiness === 'needs-you') return NEEDS_YOU;
        const answer = await deps.ensureSignedIn(origin, controller.signal);
        if (!answer.signedIn) return NOT_SIGNED_IN;
        deps.bringToFront(window);
        return {
          kind: 'signed-in',
          replacedOtherTerminalAccount: answer.replacedOtherTerminalAccount,
        };
      } catch (error) {
        if (controller.signal.aborted) return STOPPED_WAITING;
        if (error instanceof ControlError) return NEEDS_YOU;
        const { code } = describeCloudError(error);
        if (code === 'account-deactivated') {
          deps.bringToFront(window);
          return { kind: 'refused', refusal: 'account-deactivated' };
        }
        if (code === 'sign-in-cancelled') return NOT_SIGNED_IN;
        deps.logger.warn({ code }, 'a sign-in from a window failed');
        return FAILED;
      } finally {
        releaseWait(window, signInId, controller);
      }
    },

    stopWaiting(window, signInId) {
      waits.get(window)?.get(signInId)?.abort();
    },

    async signOut(pending) {
      const origin = deps.cloudOrigin();
      if (origin === null) return { kind: 'signed-out', serverConfirmed: true, uploadsKept: false };
      if ((await whenReady(new AbortController().signal)) === 'needs-you') {
        return { ...NEEDS_YOU, uploadsKept: false };
      }
      const { uploadsKept } = await deps.uploads.settle(origin, pending);
      switch (await deps.signOut(origin)) {
        case 'complete':
          return { kind: 'signed-out', serverConfirmed: true, uploadsKept };
        case 'server-unconfirmed':
          return { kind: 'signed-out', serverConfirmed: false, uploadsKept };
        case 'kept-on-device':
          return { ...NEEDS_YOU, uploadsKept };
      }
    },

    async signOutPending() {
      const origin = deps.cloudOrigin();
      return origin === null ? NOTHING_PENDING : await deps.uploads.pending(origin);
    },

    async signedIn(server) {
      const origin = deps.cloudOrigin();
      if (origin === null || parseCloudServer(origin) !== server) return 'signed-out';
      try {
        return await deps.accountStatus(origin);
      } catch (error) {
        if (!(error instanceof ControlError))
          deps.logger.warn({ err: error }, 'the account status could not be read');
        return 'unknown';
      }
    },

    windowClosed(window) {
      for (const controller of waits.get(window)?.values() ?? []) controller.abort();
      waits.delete(window);
    },
  };
}
