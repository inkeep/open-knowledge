import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { ControlError } from '../background-host/control/control-error.ts';
import { AccountTokenResultSchema } from './account-token.ts';
import { CloudAuthError, CloudAuthErrorCodeSchema } from './errors.ts';
import type { AccountAuthOptions, NativeAccountAuth } from './native-account-auth.ts';

const RelayedApiTokenResultSchema = z.union([
  AccountTokenResultSchema,
  z.object({
    kind: z.literal('auth-error'),
    code: CloudAuthErrorCodeSchema,
    message: z.string(),
    unreachable: z.boolean(),
  }),
]);

type RelayedApiTokenResult = z.infer<typeof RelayedApiTokenResultSchema>;

interface RelayedAccountAuthOptions {
  readonly interactive: boolean;
  readonly cancelId?: string;
}

const AccountSignInSchema = z.object({
  signedIn: z.boolean(),
  replacedOtherTerminalAccount: z.boolean(),
});

export type AccountSignIn = z.infer<typeof AccountSignInSchema>;

export type AccountSignInStep = (
  origin: string,
  options: AccountAuthOptions,
) => Promise<AccountSignIn>;

export interface RelayedAccountAuth
  extends Pick<
    NativeAccountAuth,
    'accountTokenResult' | 'accountStatus' | 'rejectToken' | 'signOut'
  > {
  ensure(origin: string, options: RelayedAccountAuthOptions): Promise<AccountSignIn>;
  apiToken(origin: string, options: RelayedAccountAuthOptions): Promise<RelayedApiTokenResult>;
  cancel(cancelId: string): void;
}

export const RELAYED_ACCOUNT_AUTH_METHODS = [
  'accountTokenResult',
  'ensure',
  'accountStatus',
  'apiToken',
  'rejectToken',
  'signOut',
  'cancel',
] as const satisfies readonly (keyof RelayedAccountAuth)[];

export interface RelayedAccountAuthHost {
  forConnection(connectionId: number): RelayedAccountAuth;
  connectionClosed(connectionId: number): void;
}

export function serveRelayedAccountAuth(
  auth: NativeAccountAuth,
  signIn: AccountSignInStep,
): RelayedAccountAuthHost {
  const pending = new Map<
    string,
    { readonly controller: AbortController; readonly connectionId: number }
  >();
  const forConnection = (connectionId: number): RelayedAccountAuth => {
    const cancellable = <T>(
      { interactive, cancelId }: RelayedAccountAuthOptions,
      call: (options: AccountAuthOptions) => Promise<T>,
    ): Promise<T> => {
      if (cancelId === undefined) return call({ interactive });
      const controller = new AbortController();
      pending.set(cancelId, { controller, connectionId });
      return call({ interactive, signal: controller.signal }).finally(() => {
        if (pending.get(cancelId)?.controller === controller) pending.delete(cancelId);
      });
    };
    return {
      accountTokenResult: (origin, options) => auth.accountTokenResult(origin, options),
      ensure: (origin, options) => cancellable(options, (plain) => signIn(origin, plain)),
      accountStatus: (origin) => auth.accountStatus(origin),
      apiToken: (origin, options) =>
        cancellable(options, async (plain): Promise<RelayedApiTokenResult> => {
          try {
            return await auth.apiToken(origin, plain);
          } catch (error) {
            if (!(error instanceof CloudAuthError)) throw error;
            return {
              kind: 'auth-error',
              code: error.code,
              message: error.message,
              unreachable: error.unreachable,
            };
          }
        }),
      rejectToken: (origin, rejectedAccessToken) => auth.rejectToken(origin, rejectedAccessToken),
      signOut: (origin) => auth.signOut(origin),
      cancel: (cancelId) => pending.get(cancelId)?.controller.abort(),
    };
  };
  return {
    forConnection,
    connectionClosed: (connectionId) => {
      for (const call of pending.values())
        if (call.connectionId === connectionId) call.controller.abort();
    },
  };
}

type RelayCall = (method: string, ...args: unknown[]) => Promise<unknown>;

export interface RemoteAccountAuth extends NativeAccountAuth {
  signIn: AccountSignInStep;
}

export function createRemoteAccountAuth(
  call: RelayCall,
  onError: (method: string, error: unknown) => void = () => undefined,
): RemoteAccountAuth {
  const relay = call as <T>(method: string, ...args: unknown[]) => Promise<T>;
  const cancellable = <T>(
    method: 'ensure' | 'apiToken',
    origin: string,
    { interactive, signal }: AccountAuthOptions,
  ): Promise<T> => {
    if (signal === undefined) return relay<T>(method, origin, { interactive });
    const cancelled = () => new CloudAuthError('sign-in-cancelled', 'Sign-in was cancelled.');
    if (signal.aborted) return Promise.reject(cancelled());
    const cancelId = randomUUID();
    return new Promise<T>((resolve, reject) => {
      const abort = () => {
        reject(cancelled());
        void relay('cancel', cancelId).catch((error: unknown) => onError('cancel', error));
      };
      signal.addEventListener('abort', abort, { once: true });
      relay<T>(method, origin, { interactive, cancelId })
        .then(resolve, reject)
        .finally(() => signal.removeEventListener('abort', abort));
    });
  };
  const signIn: AccountSignInStep = async (origin, options) => {
    let answer: unknown;
    try {
      answer = await cancellable('ensure', origin, options);
    } catch (error) {
      if (!(error instanceof ControlError) || error.reason === undefined) throw error;
      throw new CloudAuthError(error.reason, error.message);
    }
    const parsed = AccountSignInSchema.safeParse(answer);
    if (!parsed.success) throw new Error('The sign-in answer is invalid.');
    return parsed.data;
  };
  return {
    accountTokenResult: (origin, options) => relay('accountTokenResult', origin, options ?? {}),
    ensure: async (origin, options) => (await signIn(origin, options)).signedIn,
    signIn,
    accountStatus: (origin) => relay('accountStatus', origin),
    apiToken: async (origin, options) => {
      let answer: unknown;
      try {
        answer = await cancellable('apiToken', origin, options);
      } catch (error) {
        if (error instanceof CloudAuthError && error.code === 'sign-in-cancelled') throw error;
        onError('apiToken', error);
        return { kind: 'unavailable' };
      }
      const result = RelayedApiTokenResultSchema.safeParse(answer);
      if (!result.success) {
        onError('apiToken', new Error('The account token response is invalid.'));
        return { kind: 'unavailable' };
      }
      if (result.data.kind === 'auth-error')
        throw new CloudAuthError(result.data.code, result.data.message, {
          unreachable: result.data.unreachable,
        });
      return result.data;
    },
    rejectToken: (origin, rejectedAccessToken) => {
      void relay('rejectToken', origin, rejectedAccessToken).catch((error: unknown) =>
        onError('rejectToken', error),
      );
    },
    signOut: (origin) => relay('signOut', origin),
    resumePendingRevocations: async () => undefined,
    close: async () => undefined,
  };
}
