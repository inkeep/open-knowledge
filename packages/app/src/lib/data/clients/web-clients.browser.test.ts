import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import { parseCloudBrainId } from '@inkeep/openknowledge-core/names';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import type { CloudBrainRef, ReadAgainSignal } from './clients';
import { createWebClients, pageCloudServer, type SignedInProfile } from './web-clients';

const PROFILE: SignedInProfile = {
  userId: 'user_web_clients_reader_000000000000',
  name: 'Sam',
  email: 'sam@example.com',
  image: null,
  imageSource: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  companyDomain: null,
  deactivatedAt: null,
};

interface SentRequest {
  readonly path: string;
  readonly namedAccount: string | null;
  readonly keepalive: boolean;
}

function refusal(status: number, code: string): Response {
  return Response.json({ defined: false, code, message: 'Test refusal' }, { status });
}

function serverAnswering(answer: (path: string) => Response) {
  const sent: SentRequest[] = [];
  vi.stubGlobal('fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(url), location.origin).pathname;
    sent.push({
      path,
      namedAccount: new Headers(init?.headers).get(CLOUD_REQUEST_HEADER.expectedPrincipalId),
      keepalive: init?.keepalive === true,
    });
    return answer(path);
  });
  return sent;
}

function webClients() {
  const signedIn = vi.fn<(account: unknown, profile: SignedInProfile) => void>();
  const clients = createWebClients({
    cloudServer: pageCloudServer(),
    onSignedIn: signedIn,
  });
  return { clients, signedIn };
}

function settingsChannel(): BroadcastChannel {
  const channel = new BroadcastChannel('ok-account-settings-v2');
  onTestFinished(() => channel.close());
  return channel;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

test('every request the account and brain clients send names the account of their reference', async () => {
  const sent = serverAnswering(() => refusal(403, 'FORBIDDEN'));
  const { clients } = webClients();
  const account = { server: pageCloudServer(), accountId: 'account-b' };
  const brainId = parseCloudBrainId('11111111-2222-4333-8444-555555555555');
  if (brainId === undefined) throw new Error('not a brain id');
  const brain: CloudBrainRef = { host: 'cloud', account, workspaceId: 'team', brainId };
  const ofBrain = clients.cloudBrain(brain);
  const ownOptions = createPublicApiClient({
    connection: { connectionType: 'cli' },
    validation: 'except-outputs',
    ...ofBrain.transport,
  });
  const forbidden = { code: 'FORBIDDEN' };

  await expect(clients.account(account).api.me.get()).rejects.toMatchObject(forbidden);
  await expect(clients.account(account).closingPage.me.get()).rejects.toMatchObject(forbidden);
  await expect(ofBrain.api.brains.settings.get({ brainId })).rejects.toMatchObject(forbidden);
  await expect(ofBrain.closingPage.brains.settings.get({ brainId })).rejects.toMatchObject(
    forbidden,
  );
  await expect(ownOptions.brains.server.get({ brainId })).rejects.toMatchObject(forbidden);

  const brainBase = `/brains/${brainId}/v1/brains/${brainId}`;
  expect(sent).toEqual([
    { path: '/v1/me', namedAccount: 'account-b', keepalive: false },
    { path: '/v1/me', namedAccount: 'account-b', keepalive: true },
    { path: `${brainBase}/settings`, namedAccount: 'account-b', keepalive: false },
    { path: `${brainBase}/settings`, namedAccount: 'account-b', keepalive: true },
    { path: `${brainBase}/server`, namedAccount: 'account-b', keepalive: false },
  ]);
  expect(clients.account({ ...account })).toBe(clients.account(account));
  expect(clients.cloudBrain({ ...brain, account: { ...account } })).toBe(ofBrain);
});

test('one session read names the signed-in account and hands over its profile', async () => {
  const sent = serverAnswering((path) =>
    path === '/v1/me' ? Response.json(PROFILE) : refusal(404, 'NOT_FOUND'),
  );
  const { clients, signedIn } = webClients();
  const account = { server: pageCloudServer(), accountId: PROFILE.userId };

  await expect(clients.session.read(new AbortController().signal)).resolves.toEqual({
    status: 'signed-in',
    account,
  });

  expect(sent.map(({ path }) => path)).toEqual(['/v1/me']);
  expect(signedIn.mock.calls).toEqual([[account, PROFILE]]);
});

test('a session read the server refuses as unauthorized answers signed out', async () => {
  serverAnswering(() => refusal(401, 'UNAUTHORIZED'));
  const { clients, signedIn } = webClients();

  await expect(clients.session.read(new AbortController().signal)).resolves.toEqual({
    status: 'signed-out',
  });

  expect(signedIn).not.toHaveBeenCalled();
});

test.each([
  {
    failure: 'a request that could not be sent',
    answer: (): Response => {
      throw new TypeError('Failed to fetch');
    },
  },
  { failure: 'a server that failed', answer: () => refusal(503, 'SERVICE_UNAVAILABLE') },
])('$failure fails the session read instead of answering signed out', async ({ answer }) => {
  serverAnswering(answer);
  const { clients, signedIn } = webClients();

  await expect(clients.session.read(new AbortController().signal)).rejects.toThrow();

  expect(signedIn).not.toHaveBeenCalled();
});

test('each settings change published by another tab signals a fresh read', async () => {
  const { clients } = webClients();
  const signals: ReadAgainSignal[] = [];
  onTestFinished(clients.signals.subscribe((signal) => signals.push(signal)));
  const delivered: unknown[] = [];
  settingsChannel().onmessage = (event: MessageEvent<unknown>) => delivered.push(event.data);
  const otherTab = settingsChannel();

  otherTab.postMessage({ changed: true });
  otherTab.postMessage({ changed: true });
  await vi.waitFor(() => expect(delivered).toHaveLength(2));

  expect(signals).toEqual(['settings', 'settings']);
});
