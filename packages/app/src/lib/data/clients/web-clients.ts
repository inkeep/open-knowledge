import { canonicalCloudBrainPath } from '@inkeep/openknowledge-core/cloud-brain-url';
import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import {
  type AccountKey,
  accountKey,
  type BrainKey,
  brainKey,
  type CloudAccountRef,
  type CloudServer,
  identityOf,
  parseCloudServer,
} from '@inkeep/openknowledge-core/names';
import {
  classifyPublicApiError,
  createPublicApiClient,
  type PublicApiOutputs,
} from '@inkeep/openknowledge-core/public-api';
import { watchAccountSettingsPublications } from '@/lib/account-settings-publications';
import { subscribeAccountSignOut } from '@/lib/account-sign-out';
import { waitUntilAccountSignOutSettles } from '@/lib/brain-session-ended';
import { APP_CONNECTION_TYPE } from '@/lib/client-version';
import { publicApiFetch } from '@/lib/public-api-client';
import type {
  CloudBrainRef,
  CloudClients,
  CloudFetch,
  CloudTransport,
  ConfiguredClients,
  ReadAgainSignals,
  SessionReader,
} from './clients';

export type SignedInProfile = PublicApiOutputs['me']['get'];

export interface WebClientsOptions {
  readonly cloudServer: CloudServer;
  readonly onSignedIn: (account: CloudAccountRef, profile: SignedInProfile) => void;
}

export function pageCloudServer(): CloudServer {
  const server = parseCloudServer(window.location.origin);
  if (server === undefined) throw new Error('The Cloud web shell is served over http or https.');
  return server;
}

function namingAccount(send: CloudFetch, accountId: string): CloudFetch {
  return (url, init) => {
    const headers = new Headers(init.headers);
    headers.set(CLOUD_REQUEST_HEADER.expectedPrincipalId, accountId);
    return send(url, { ...init, credentials: 'same-origin', headers });
  };
}

function noStore(send: CloudFetch): CloudFetch {
  return (url, init) => send(url, { ...init, cache: 'no-store' });
}

function outlivingThePage(send: CloudFetch): CloudFetch {
  return (url, init) => send(url, { ...init, keepalive: true });
}

function clientsOver(transport: CloudTransport): CloudClients {
  const fetch = noStore(transport.fetch);
  return {
    api: createPublicApiClient({
      connection: { connectionType: APP_CONNECTION_TYPE },
      validation: 'full',
      ...transport,
      fetch,
    }),
    closingPage: createPublicApiClient({
      connection: { connectionType: APP_CONNECTION_TYPE },
      validation: 'full',
      ...transport,
      fetch: outlivingThePage(fetch),
    }),
    transport,
  };
}

function accountTransport(account: CloudAccountRef): CloudTransport {
  return {
    origin: account.server,
    fetch: namingAccount(publicApiFetch('account'), account.accountId),
  };
}

function brainTransport(brain: CloudBrainRef): CloudTransport {
  return {
    origin: brain.account.server,
    basePath: canonicalCloudBrainPath(brain.brainId),
    fetch: namingAccount(publicApiFetch('project'), brain.account.accountId),
  };
}

function answersSignedOut(error: unknown): boolean {
  const { source, code } = classifyPublicApiError(error);
  return source === 'api' && code === 'UNAUTHORIZED';
}

function webSession({ cloudServer, onSignedIn }: WebClientsOptions): SessionReader {
  const api = createPublicApiClient({
    connection: { connectionType: APP_CONNECTION_TYPE },
    validation: 'full',
    origin: cloudServer,
    credentials: 'same-origin',
    fetch: publicApiFetch('account', 'no-store'),
  });
  return {
    async read(signal) {
      try {
        const profile = await api.me.get(undefined, { signal });
        const account = { server: cloudServer, accountId: profile.id };
        onSignedIn(account, profile);
        return { status: 'signed-in', account };
      } catch (error) {
        if (answersSignedOut(error)) return { status: 'signed-out' };
        throw error;
      }
    },
  };
}

function webSignals(): ReadAgainSignals {
  return {
    subscribe(listener) {
      const stopAccount = subscribeAccountSignOut((waitUntilSettled) => {
        void waitUntilAccountSignOutSettles(waitUntilSettled).then(() => listener('account'));
      });
      const stopSettings = watchAccountSettingsPublications(() => listener('settings'));
      return () => {
        stopAccount();
        stopSettings();
      };
    },
  };
}

export function createWebClients(options: WebClientsOptions): ConfiguredClients {
  const accounts = new Map<AccountKey, CloudClients>();
  const brains = new Map<AccountKey, Map<BrainKey, CloudClients>>();
  return {
    kind: 'configured',
    cloudServer: options.cloudServer,
    account(account) {
      const key = accountKey(account);
      const known = accounts.get(key);
      if (known !== undefined) return known;
      const made = clientsOver(accountTransport(account));
      accounts.set(key, made);
      return made;
    },
    cloudBrain(brain) {
      const shownUnder = accountKey(brain.account);
      const ofAccount = brains.get(shownUnder) ?? new Map<BrainKey, CloudClients>();
      brains.set(shownUnder, ofAccount);
      const key = brainKey(identityOf(brain));
      const known = ofAccount.get(key);
      if (known !== undefined) return known;
      const made = clientsOver(brainTransport(brain));
      ofAccount.set(key, made);
      return made;
    },
    thisComputer: null,
    session: webSession(options),
    signals: webSignals(),
  };
}
