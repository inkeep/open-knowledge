import type { LocalEndpointClient } from '@inkeep/openknowledge-core/local-api';
import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { CLOUD_PROBE_DELAYS_MS } from '@inkeep/openknowledge-daemon/bindings';
import { getLogger } from '../desktop-logger.ts';
import type { MainEndpoint } from './main-endpoint-client.ts';

export type SignedInAccount =
  | { readonly status: 'unknown' }
  | { readonly status: 'signed-out' }
  | { readonly status: 'signed-in'; readonly cloudOrigin: string; readonly accountId: string };

export interface MainEndpointSource {
  current(): MainEndpoint | null;
  subscribe(listener: () => void): () => void;
}

export interface AccountReadDeps {
  readonly endpoint: MainEndpointSource;
  readonly client: { readonly account: Pick<LocalEndpointClient['account'], 'get'> };
}

export interface AccountRead {
  current(): SignedInAccount;
  readAgain(): void;
  accountChanged(): void;
  onChange(listener: () => void): () => void;
  dispose(): void;
}

const UNKNOWN: SignedInAccount = { status: 'unknown' };
const SIGNED_OUT: SignedInAccount = { status: 'signed-out' };

const log = getLogger('cloud');

export function accountIdFor(account: SignedInAccount, brainUrl: string): string | null {
  return account.status === 'signed-in' && URL.parse(brainUrl)?.origin === account.cloudOrigin
    ? account.accountId
    : null;
}

function sameAccount(a: SignedInAccount, b: SignedInAccount): boolean {
  if (a.status !== 'signed-in' || b.status !== 'signed-in') return a.status === b.status;
  return a.cloudOrigin === b.cloudOrigin && a.accountId === b.accountId;
}

export function createAccountRead(deps: AccountReadDeps): AccountRead {
  const lifetime = new AbortController();
  const listeners = new Set<() => void>();
  let account = UNKNOWN;
  let reads = 0;
  let failures = 0;
  let retry: ReturnType<typeof setTimeout> | undefined;

  const cancelRetry = () => {
    clearTimeout(retry);
    retry = undefined;
  };

  const settle = (next: SignedInAccount) => {
    if (sameAccount(account, next)) return;
    account = next;
    for (const listener of listeners) listener();
  };

  const read = async (): Promise<void> => {
    cancelRetry();
    const attempt = ++reads;
    let next: SignedInAccount;
    try {
      const result = await deps.client.account.get(undefined, { signal: lifetime.signal });
      next =
        result.kind === 'signed_in'
          ? { status: 'signed-in', cloudOrigin: result.cloudOrigin, accountId: result.accountId }
          : result.kind === 'signed_out'
            ? SIGNED_OUT
            : UNKNOWN;
    } catch (error) {
      if (attempt !== reads) return;
      const { kind, status } = classifyPublicApiError(error);
      log.warn({ kind, status }, 'cloud.account-read.failed');
      next = UNKNOWN;
      const delay = CLOUD_PROBE_DELAYS_MS[Math.min(failures, CLOUD_PROBE_DELAYS_MS.length - 1)];
      failures += 1;
      retry = setTimeout(() => {
        retry = undefined;
        follow();
      }, delay);
      retry.unref();
    }
    if (attempt !== reads) return;
    if (next.status !== 'unknown') failures = 0;
    settle(next);
  };

  const follow = (): void => {
    if (lifetime.signal.aborted) return;
    if (deps.endpoint.current() !== null) {
      void read().catch((err: unknown) => log.warn({ err }, 'cloud.account-read.publish-failed'));
      return;
    }
    cancelRetry();
    failures = 0;
    reads += 1;
    settle(UNKNOWN);
  };

  const stopFollowing = deps.endpoint.subscribe(follow);
  follow();

  return {
    current: () => account,
    readAgain: follow,
    accountChanged() {
      if (lifetime.signal.aborted) return;
      reads += 1;
      try {
        settle(UNKNOWN);
      } finally {
        follow();
      }
    },
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    dispose() {
      stopFollowing();
      cancelRetry();
      reads += 1;
      listeners.clear();
      lifetime.abort();
    },
  };
}
