import type { BackgroundProcessState, SessionAnswer } from '@/lib/data/clients/clients';
import { clients } from '@/lib/data/clients/installed-clients';
import {
  AccountSessionSignedOut,
  readShellQuery,
  signedInSessionQueryOptions,
} from '../shell-data';
import { backgroundProcessNeedsYou } from './background-process-status';

type SessionRead =
  | { readonly kind: 'answered'; readonly session: SessionAnswer }
  | { readonly kind: 'failed'; readonly error: unknown }
  | { readonly kind: 'background-process-needs-you' };

function readSessionUnlessBackgroundProcessNeedsYou(
  backgroundProcess: BackgroundProcessState,
): Promise<SessionRead> {
  if (backgroundProcessNeedsYou(backgroundProcess.current()))
    return Promise.resolve({ kind: 'background-process-needs-you' });
  return new Promise((resolve) => {
    const stopFollowing = backgroundProcess.subscribe(() => {
      if (!backgroundProcessNeedsYou(backgroundProcess.current())) return;
      stopFollowing();
      resolve({ kind: 'background-process-needs-you' });
    });
    readShellQuery({ ...signedInSessionQueryOptions(), retry: false }).then(
      (session) => {
        stopFollowing();
        resolve({ kind: 'answered', session });
      },
      (error: unknown) => {
        stopFollowing();
        resolve({ kind: 'failed', error });
      },
    );
  });
}

export type ThisComputerAnswer = SessionRead['kind'];

export function askThisComputerWhoIsSignedIn(): Promise<ThisComputerAnswer> {
  const backgroundProcess = clients().thisComputer?.backgroundProcess;
  if (backgroundProcess === undefined) return Promise.resolve('failed');
  return readSessionUnlessBackgroundProcessNeedsYou(backgroundProcess).then((read) => read.kind);
}

export type ThisComputerAccount =
  | { readonly kind: 'signed-in'; readonly accountId: string }
  | { readonly kind: 'signed-out' }
  | { readonly kind: 'background-process-needs-you' }
  | { readonly kind: 'cannot-say'; readonly cause: string; readonly errorName: string };

function failureCause(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
}

export async function readThisComputerAccount(
  backgroundProcess: BackgroundProcessState,
): Promise<ThisComputerAccount> {
  const read = await readSessionUnlessBackgroundProcessNeedsYou(backgroundProcess);
  switch (read.kind) {
    case 'answered':
      return read.session.status === 'signed-in'
        ? { kind: 'signed-in', accountId: read.session.account.accountId }
        : { kind: 'signed-out' };
    case 'failed':
      return read.error instanceof AccountSessionSignedOut
        ? { kind: 'signed-out' }
        : {
            kind: 'cannot-say',
            cause: failureCause(read.error),
            errorName: read.error instanceof Error ? read.error.name : typeof read.error,
          };
    case 'background-process-needs-you':
      return { kind: 'background-process-needs-you' };
  }
}
