import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import {
  SUBSCRIPTION_QUICK_RETRIES,
  subscriptionRetryDelayMs,
} from '@inkeep/openknowledge-core/collaboration-reconnect';
import {
  LOCAL_ENDPOINT_CAPABILITY_HEADER,
  LOCAL_ENDPOINT_EVENT_TYPES,
  LOCAL_ENDPOINT_EVENTS_PATH,
  LOCAL_ENDPOINT_HOST,
  LOCAL_ENDPOINT_STATE_HEADER,
  LocalEndpointEventSchema,
  type LocalEndpointEventType,
  localEndpointContract,
  localEndpointSubprotocols,
} from '@inkeep/openknowledge-core/local-api';
import {
  type AccountKey,
  accountKey,
  type BrainKey,
  brainKey,
  type CloudAccountRef,
  type CloudServer,
  identityOf,
} from '@inkeep/openknowledge-core/names';
import {
  createPublicApiClient,
  PUBLIC_API_CLIENT_TIMEOUT_MS,
  publicApiCallNotSent,
} from '@inkeep/openknowledge-core/public-api';
import { createContractClient } from '@inkeep/openknowledge-core/public-api/contract-client';
import { shownLocalBrainServer } from '@/lib/brain-scope';
import { APP_CONNECTION_TYPE } from '@/lib/client-version';
import { nameLocalBrainRequest } from '@/lib/local-brain-request';
import { publicApiFetch } from '@/lib/public-api-client';
import {
  type BackgroundHostStatusMember,
  backgroundProcessState,
} from './background-process-state';
import type {
  Clients,
  CloudBrainRef,
  CloudClients,
  CloudFetch,
  CloudTransport,
  ConfiguredClients,
  DeviceBrainRef,
  DeviceClients,
  LocalBrainClients,
  ReadAgainSignal,
  ReadAgainSignals,
  SessionReader,
  ThisComputerClients,
} from './clients';
import { createDeviceBrainSettingsClient } from './device-brain-settings-client';
import { createDeviceSettingsClient } from './device-settings-client';
import { createDesktopPersonalSettingsClient } from './personal-settings-client';
import { type RelaySocketClass, relayedCollaborationSocket } from './relayed-collaboration-socket';

export interface LocalEndpointAddress {
  readonly origin: string;
  readonly capability: string;
  readonly offersStartAtLogin: boolean;
}

export type LocalEndpointRead =
  | { readonly state: 'none-yet' }
  | { readonly state: 'available'; readonly endpoint: LocalEndpointAddress }
  | { readonly state: 'unavailable' };

export interface LocalEndpointSource {
  current(): LocalEndpointRead;
  subscribe(listener: () => void): () => void;
}

export type LocalEndpointFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface LocalEndpointEventSocket {
  addEventListener(type: 'open' | 'close', listener: () => void): void;
  addEventListener(type: 'message', listener: (event: { readonly data: string }) => void): void;
}

export type LocalEndpointEventSocketClass = new (
  url: string,
  protocols: string[],
) => LocalEndpointEventSocket;

export interface DesktopClientsInputs {
  readonly cloudServer: CloudServer | null;
  readonly endpoint: LocalEndpointSource;
  readonly fetch: LocalEndpointFetch;
  readonly WebSocket: LocalEndpointEventSocketClass;
  readonly backgroundHost: BackgroundHostStatusMember;
  readonly relaySocket?: RelaySocketClass;
}

export type DesktopClients = Clients & { readonly thisComputer: ThisComputerClients };

const SIGNAL_OF_EVENT = {
  [LOCAL_ENDPOINT_EVENT_TYPES.accountChanged]: 'account',
  [LOCAL_ENDPOINT_EVENT_TYPES.thisComputersBrainListChanged]: 'brains',
  [LOCAL_ENDPOINT_EVENT_TYPES.settingsChanged]: 'settings',
} as const satisfies Record<LocalEndpointEventType, ReadAgainSignal>;

function isKnownEventType(type: string): type is LocalEndpointEventType {
  return Object.hasOwn(SIGNAL_OF_EVENT, type);
}

function localEndpointEventType(data: string): string | null {
  let payload: unknown;
  try {
    payload = JSON.parse(data);
  } catch {
    return null;
  }
  const event = LocalEndpointEventSchema.safeParse(payload);
  return event.success ? event.data.type : null;
}

function notSent(): Error {
  return publicApiCallNotSent(
    new Error(
      'The desktop app’s background process is not available, so the request was not sent.',
    ),
  );
}

function servingEndpoint(
  source: LocalEndpointSource,
  signal: AbortSignal | null | undefined,
): Promise<LocalEndpointAddress> {
  const read = source.current();
  if (read.state === 'available') return Promise.resolve(read.endpoint);
  if (read.state === 'unavailable') return Promise.reject(notSent());
  return new Promise((resolve, reject) => {
    const abandon = () => {
      stopWaiting();
      reject(publicApiCallNotSent(signal?.reason));
    };
    const stopWaiting = () => {
      stopReading();
      signal?.removeEventListener('abort', abandon);
    };
    const stopReading = source.subscribe(() => {
      const next = source.current();
      if (next.state === 'none-yet') return;
      stopWaiting();
      if (next.state === 'available') resolve(next.endpoint);
      else reject(notSent());
    });
    if (signal?.aborted) abandon();
    else signal?.addEventListener('abort', abandon, { once: true });
  });
}

function pageAnswer(response: Response): Response {
  const state = response.headers.get(LOCAL_ENDPOINT_STATE_HEADER);
  if (state !== 'cloud_unreachable' && state !== 'outcome_unknown') return response;
  response.body?.cancel().catch(() => undefined);
  throw new TypeError(`The local endpoint answered ${state}.`);
}

interface EndpointSending {
  readonly source: LocalEndpointSource;
  readonly send: LocalEndpointFetch;
}

function endpointFetch(
  { source, send }: EndpointSending,
  named: Readonly<Record<string, string>>,
  survivesPageClose: boolean,
): CloudFetch {
  return async (url, init) => {
    const endpoint = await servingEndpoint(source, init.signal);
    const requested = new URL(url);
    const target = new URL(endpoint.origin);
    target.pathname = requested.pathname;
    target.search = requested.search;
    const headers = new Headers(init.headers);
    for (const [name, value] of Object.entries(named)) headers.set(name, value);
    headers.set(LOCAL_ENDPOINT_CAPABILITY_HEADER, endpoint.capability);
    const response = await send(target.href, {
      ...init,
      headers,
      credentials: 'omit',
      ...(survivesPageClose ? { keepalive: true } : {}),
    });
    return pageAnswer(response);
  };
}

const LOCAL_BRAIN_CLIENT_ORIGIN = `http://${LOCAL_ENDPOINT_HOST}`;

function localBrainFetch(
  send: LocalEndpointFetch,
  brain: DeviceBrainRef,
  survivesPageClose: boolean,
): CloudFetch {
  return async (url, init) => {
    const server = shownLocalBrainServer(brain);
    if (server === null)
      throw publicApiCallNotSent(
        new Error('This brain’s server is not open in this window, so the request was not sent.'),
      );
    const requested = new URL(url);
    const target = new URL(server);
    target.pathname = requested.pathname.replace(
      /^\/v1\/(brains|me\/brains)\/local(?=\/|$)/,
      `/v1/$1/${brain.brainId}`,
    );
    target.search = requested.search;
    return send(target.href, {
      ...nameLocalBrainRequest(init, brain.brainId),
      credentials: 'omit',
      ...(survivesPageClose ? { keepalive: true } : {}),
    });
  };
}

function eventStream(
  source: LocalEndpointSource,
  Socket: LocalEndpointEventSocketClass,
): ReadAgainSignals {
  const listeners = new Set<(signal: ReadAgainSignal) => void>();
  let started = false;
  let failedAttempts = 0;
  const emit = (signal: ReadAgainSignal) => {
    for (const listener of listeners) listener(signal);
  };
  const connect = () => {
    const read = source.current();
    if (read.state !== 'available') {
      const stopReading = source.subscribe(() => {
        if (source.current().state !== 'available') return;
        stopReading();
        connect();
      });
      return;
    }
    const address = new URL(LOCAL_ENDPOINT_EVENTS_PATH, read.endpoint.origin);
    address.protocol = 'wss:';
    const socket = new Socket(address.href, [
      ...localEndpointSubprotocols(read.endpoint.capability),
    ]);
    socket.addEventListener('open', () => {
      failedAttempts = 0;
      emit('resync');
    });
    socket.addEventListener('message', ({ data }) => {
      const type = localEndpointEventType(data);
      if (type === null)
        console.warn('[desktop-clients] ignoring an event stream message it cannot read');
      else if (isKnownEventType(type)) emit(SIGNAL_OF_EVENT[type]);
    });
    socket.addEventListener('close', () => {
      if (failedAttempts === SUBSCRIPTION_QUICK_RETRIES)
        console.warn('[desktop-clients] event stream reconnect backoff reached slow cadence');
      setTimeout(connect, subscriptionRetryDelayMs(failedAttempts, Math.random()));
      failedAttempts += 1;
    });
  };
  return {
    subscribe(listener) {
      listeners.add(listener);
      if (!started) {
        started = true;
        connect();
      }
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

export function createDesktopClients(
  inputs: DesktopClientsInputs & { readonly cloudServer: CloudServer },
): ConfiguredClients & { readonly thisComputer: ThisComputerClients };
export function createDesktopClients(
  inputs: DesktopClientsInputs & { readonly cloudServer: null },
): DeviceClients;
export function createDesktopClients(inputs: DesktopClientsInputs): DesktopClients;
export function createDesktopClients({
  cloudServer,
  endpoint,
  fetch: send,
  WebSocket: Socket,
  backgroundHost,
  relaySocket = globalThis.WebSocket,
}: DesktopClientsInputs): DesktopClients {
  const sending: EndpointSending = { source: endpoint, send };
  const localBrains = new Map<BrainKey, LocalBrainClients>();
  const localBrainClients = (brain: DeviceBrainRef): LocalBrainClients => {
    const key = brainKey(identityOf(brain));
    const known = localBrains.get(key);
    if (known !== undefined) return known;
    const transport = {
      origin: LOCAL_BRAIN_CLIENT_ORIGIN,
      fetch: localBrainFetch(send, brain, false),
    };
    const options = {
      ...transport,
      connection: { connectionType: APP_CONNECTION_TYPE },
      validation: 'full',
      timeoutMs: PUBLIC_API_CLIENT_TIMEOUT_MS,
    } as const;
    const clients: LocalBrainClients = {
      api: createPublicApiClient(options),
      closingPage: createPublicApiClient({ ...options, fetch: localBrainFetch(send, brain, true) }),
      transport,
    };
    localBrains.set(key, clients);
    return clients;
  };
  const signals = eventStream(endpoint, Socket);
  const thisComputer: ThisComputerClients = {
    deviceBrainSettings: createDeviceBrainSettingsClient(
      endpointFetch(sending, {}, false),
      endpointFetch(sending, {}, true),
      endpoint,
      signals,
    ),
    api: createContractClient(localEndpointContract, {
      connection: { connectionType: APP_CONNECTION_TYPE },
      validation: 'full',
      origin: `https://${LOCAL_ENDPOINT_HOST}`,
      fetch: endpointFetch(sending, {}, false),
    }),
    deviceSettings: createDeviceSettingsClient(
      endpointFetch(sending, {}, false),
      endpointFetch(sending, {}, true),
      endpoint,
    ),
    personalSettings: createDesktopPersonalSettingsClient(
      endpointFetch(sending, {}, false),
      endpointFetch(sending, {}, true),
    ),
    brain: localBrainClients,
    backgroundProcess: backgroundProcessState(backgroundHost),
    startAtLoginOffered: {
      current() {
        const read = endpoint.current();
        return read.state === 'available' ? read.endpoint.offersStartAtLogin : undefined;
      },
      subscribe: (listener) => endpoint.subscribe(listener),
    },
    relayedCollaborationSocket: relayedCollaborationSocket(endpoint, relaySocket),
  };
  if (cloudServer === null) return { kind: 'device', cloudServer, thisComputer, signals };
  const cloudClients = (scope: 'account' | 'project', account: CloudAccountRef): CloudClients => {
    if (account.server !== cloudServer) throw new Error('This account belongs to another server.');
    const named = { [CLOUD_REQUEST_HEADER.expectedPrincipalId]: account.accountId };
    const transport: CloudTransport = {
      origin: account.server,
      fetch: publicApiFetch(scope, undefined, undefined, endpointFetch(sending, named, false)),
    };
    return {
      api: createPublicApiClient({
        connection: { connectionType: APP_CONNECTION_TYPE },
        validation: 'full',
        ...transport,
      }),
      closingPage: createPublicApiClient({
        connection: { connectionType: APP_CONNECTION_TYPE },
        validation: 'full',
        origin: account.server,
        fetch: publicApiFetch(scope, undefined, undefined, endpointFetch(sending, named, true)),
      }),
      transport,
    };
  };
  const accounts = new Map<AccountKey, CloudClients>();
  const accountClients = (account: CloudAccountRef): CloudClients => {
    const key = accountKey(account);
    const known = accounts.get(key);
    if (known !== undefined) return known;
    const clients = cloudClients('account', account);
    accounts.set(key, clients);
    return clients;
  };
  const cloudBrains = new Map<string, CloudClients>();
  const cloudBrainClients = (brain: CloudBrainRef): CloudClients => {
    const key = JSON.stringify([accountKey(brain.account), brain.brainId]);
    const known = cloudBrains.get(key);
    if (known !== undefined) return known;
    const clients = cloudClients('project', brain.account);
    cloudBrains.set(key, clients);
    return clients;
  };
  const session: SessionReader = {
    async read(signal) {
      const account = await thisComputer.api.account.get(undefined, { signal });
      if (account.kind === 'unknown') throw new Error('Unrecognized account state.');
      return account.kind === 'signed_in'
        ? { status: 'signed-in', account: { server: cloudServer, accountId: account.accountId } }
        : { status: 'signed-out' };
    },
  };
  return {
    kind: 'configured',
    cloudServer,
    account: accountClients,
    cloudBrain: cloudBrainClients,
    thisComputer,
    session,
    signals,
  };
}
