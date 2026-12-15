import { existsSync } from 'node:fs';
import type {
  CloudAuthLogger,
  NativeRevocationOutcome,
  SignedInAccount,
} from '@inkeep/openknowledge-core/cloud-auth';
import type { CliSignedInAccount } from '../../commands/cli-auth.ts';
import { cliCloudStateDirectory } from '../../commands/pointer.ts';

export type TerminalSignInEnd = 'none' | 'same-account' | 'other-account';

export interface TerminalSignIn {
  signedInAccount(): Promise<CliSignedInAccount | undefined>;
  logoutIf(replaced: () => boolean, signal: AbortSignal): Promise<NativeRevocationOutcome | 'kept'>;
}

export interface AppSignIn {
  readonly origin: string;
  readonly account: () => Promise<SignedInAccount>;
  readonly saved: () => boolean;
}

export interface TerminalSignInEnding {
  end(app: AppSignIn): Promise<TerminalSignInEnd>;
  close(): Promise<void>;
}

function replacedAccount(
  terminal: CliSignedInAccount,
  origin: string,
  app: SignedInAccount,
): TerminalSignInEnd {
  if (terminal.account.status !== 'signed-in' || app.status !== 'signed-in') return 'none';
  return terminal.origin === origin && terminal.account.accountId === app.accountId
    ? 'same-account'
    : 'other-account';
}

function failureName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

export function terminalSignInEnding(options: {
  readonly home: string;
  readonly logger: CloudAuthLogger;
}): TerminalSignInEnding {
  const cliAuth = () => import('../../commands/cli-auth.ts');
  const loggingOut = new Set<Promise<void>>();
  const closing = new AbortController();
  const logOut = (auth: TerminalSignIn, app: AppSignIn, ended: TerminalSignInEnd) => {
    const loggedOut = auth.logoutIf(app.saved, closing.signal).then(
      (outcome) =>
        options.logger.info(
          { outcome, ended },
          outcome === 'kept' ? 'cloud.terminal-sign-in.kept' : 'cloud.terminal-sign-in.ended',
        ),
      (error: unknown) =>
        error === closing.signal.reason
          ? options.logger.info({ ended }, 'cloud.terminal-sign-in.deferred')
          : options.logger.warn(
              { failure: failureName(error) },
              'cloud.terminal-sign-in.end-failed',
            ),
    );
    loggingOut.add(loggedOut);
    void loggedOut.finally(() => loggingOut.delete(loggedOut));
  };
  return {
    async end(app) {
      if (!existsSync(cliCloudStateDirectory(options.home))) return 'none';
      let cli: Awaited<ReturnType<typeof cliAuth>> | undefined;
      let auth: TerminalSignIn | undefined;
      let held: CliSignedInAccount | undefined;
      let appAccount: SignedInAccount;
      try {
        cli = await cliAuth();
        auth = cli.createCliCloudAuth(options.home);
        held = await auth.signedInAccount();
        if (held === undefined) return 'none';
        appAccount = await app.account();
      } catch (error) {
        if (auth && cli && error instanceof cli.CliAuthBusyError) {
          logOut(auth, app, 'none');
          return 'none';
        }
        options.logger.warn({ failure: failureName(error) }, 'cloud.terminal-sign-in.unread');
        return 'none';
      }
      const ended = replacedAccount(held, app.origin, appAccount);
      logOut(auth, app, ended);
      return ended;
    },
    async close() {
      closing.abort();
      await Promise.allSettled(loggingOut);
    },
  };
}
