import { CLOUD_REQUEST_HEADER } from '@inkeep/openknowledge-core/cloud-request-headers';
import {
  type CloudAccountRef,
  type CloudBrainId,
  type CloudServer,
  type DeviceBrainId,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { brainCapabilities, type PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { publicApiErrorEnvelope } from '@inkeep/openknowledge-server/public-api-handler';
import type { QueryKey } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import type { CloudBrainRef, DeviceBrainRef } from './clients/clients';
import { createDesktopClients, type LocalEndpointFetch } from './clients/desktop-clients';
import { clients, installClients } from './clients/installed-clients';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
} from './clients/local-endpoint-stand-in.test-helper';
import { recordBrainOpened } from './opened-brains';
import { queryClient } from './query-client';
import { settingsKeys } from './settings-keys';
import { workspaceBrainsReadOptions } from './settings-reads';
import { thisComputerBrainsReadOptions } from './this-computer-brains';

const CLOUD_SERVER = 'https://cloud.example' as CloudServer;
const ACCOUNT: CloudAccountRef = { server: CLOUD_SERVER, accountId: 'usr_ada' };
const BRAIN_SERVER = 'http://127.0.0.1:47001';
const OPENED_AT = '2026-11-17T03:00:00.000Z';

function deviceBrainId(value: string): DeviceBrainId {
  const parsed = parseDeviceBrainId(value);
  if (parsed === undefined) throw new Error(`not a brain id: ${value}`);
  return parsed;
}

const ATLAS: CloudBrainRef = {
  host: 'cloud',
  account: ACCOUNT,
  workspaceId: 'wsp_north',
  brainId: 'brn_01hzx3k8m2n4p6q8r0s2t4v6w8' as CloudBrainId,
};
const BEACON: CloudBrainRef = {
  host: 'cloud',
  account: ACCOUNT,
  workspaceId: 'wsp_south',
  brainId: 'brn_01hzx3k8m2n4p6q8r0s2t4v6w9' as CloudBrainId,
};
const FIELD_NOTES: DeviceBrainRef = {
  host: 'device',
  brainId: deviceBrainId('5f3b2a1c-0d9e-4c8b-a7f6-1e2d3c4b5a69'),
};

const northBrainsKey = () => settingsKeys(ACCOUNT.accountId).brains(ATLAS.workspaceId);
const southBrainsKey = () => settingsKeys(ACCOUNT.accountId).brains(BEACON.workspaceId);
const THIS_COMPUTERS_BRAINS = thisComputerBrainsReadOptions().queryKey;

beforeEach(() => {
  vi.stubGlobal('window', { okDesktop: { config: { cloudServer: CLOUD_SERVER } } });
});

afterEach(() => {
  queryClient.clear();
  switchBrainScope({ brainPath: null });
  vi.unstubAllGlobals();
});

function openWindow(brainServer: LocalEndpointFetch = () => Promise.reject(new TypeError())) {
  const endpoint = createLocalEndpointStandIn();
  const fetch: LocalEndpointFetch = (url, init) =>
    new URL(url).origin === BRAIN_SERVER
      ? brainServer(url, init)
      : endpoint.inputs.fetch(url, init);
  installClients(createDesktopClients({ cloudServer: CLOUD_SERVER, ...endpoint.inputs, fetch }));
  for (const queryKey of [northBrainsKey(), southBrainsKey(), THIS_COMPUTERS_BRAINS])
    queryClient.setQueryData(queryKey, { items: [] });
  return endpoint;
}

function markedStale(queryKey: QueryKey): boolean | undefined {
  return queryClient.getQueryState(queryKey)?.isInvalidated;
}

function visitsSent(endpoint: LocalEndpointStandIn) {
  return endpoint.requests
    .filter(({ url }) => url.pathname.startsWith('/v1/me/brains/'))
    .map(({ method, url, headers }) => ({
      method,
      path: url.pathname,
      account: headers.get(CLOUD_REQUEST_HEADER.expectedPrincipalId),
    }));
}

type ListedBrain = Awaited<ReturnType<PublicApiClient['brains']['list']>>['items'][number];

function listedAtlas(lastOpenedAt: string | null): ListedBrain {
  return {
    id: ATLAS.brainId,
    kind: 'cloud',
    workspaceId: ATLAS.workspaceId,
    name: 'Atlas',
    alias: 'atlas',
    description: '',
    audience: 'team',
    status: 'ready',
    origin: null,
    url: null,
    collabUrl: null,
    owners: [],
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
    lastOpenedAt,
    createdAt: '2026-09-01T09:00:00.000Z',
    updatedAt: '2026-10-02T10:30:00.000Z',
  };
}

test("a Cloud brain's open goes to its account, and once recorded only that workspace's list of brains is stale", async () => {
  const endpoint = openWindow();
  endpoint.answerCloud('me.brains.markOpened', () => ({
    brainId: ATLAS.brainId,
    lastOpenedAt: OPENED_AT,
  }));

  recordBrainOpened(ATLAS);

  await vi.waitFor(() => expect(markedStale(northBrainsKey())).toBe(true));
  expect(visitsSent(endpoint)).toEqual([
    {
      method: 'POST',
      path: `/v1/me/brains/${ATLAS.brainId}/mark-opened`,
      account: ACCOUNT.accountId,
    },
  ]);
  expect(markedStale(southBrainsKey())).toBe(false);
  expect(markedStale(THIS_COMPUTERS_BRAINS)).toBe(false);
});

test("a local brain's open goes to that brain's own server under its own id, and once recorded This Mac's list of brains is stale", async () => {
  const sent: { readonly method: string | undefined; readonly url: string }[] = [];
  openWindow(async (url, init) => {
    sent.push({ method: init.method, url });
    return Response.json({ brainId: FIELD_NOTES.brainId, lastOpenedAt: OPENED_AT });
  });
  enterBrain({ brain: FIELD_NOTES, server: BRAIN_SERVER });

  recordBrainOpened(FIELD_NOTES);

  await vi.waitFor(() => expect(markedStale(THIS_COMPUTERS_BRAINS)).toBe(true));
  expect(sent).toEqual([
    { method: 'POST', url: `${BRAIN_SERVER}/v1/me/brains/${FIELD_NOTES.brainId}/mark-opened` },
  ]);
  expect(markedStale(northBrainsKey())).toBe(false);
});

test("a Cloud brain's open marks that workspace's ranked reads stale too, though none of them holds the brain", async () => {
  const endpoint = openWindow();
  endpoint.answerCloud('me.brains.markOpened', () => ({
    brainId: ATLAS.brainId,
    lastOpenedAt: OPENED_AT,
  }));
  const keys = settingsKeys(ACCOUNT.accountId);
  const ranked = [
    keys.lastOpenedReadyBrain(ATLAS.workspaceId),
    keys.largestBrains(ATLAS.workspaceId),
  ];
  const elsewhere = keys.lastOpenedReadyBrain(BEACON.workspaceId);
  for (const queryKey of [ranked[0], elsewhere])
    queryClient.setQueryData(queryKey, { items: [], nextCursor: null });
  queryClient.setQueryData(keys.largestBrains(ATLAS.workspaceId), {
    pages: [{ items: [], nextCursor: null }],
    pageParams: [undefined],
  });

  recordBrainOpened(ATLAS);

  await vi.waitFor(() => expect(ranked.map(markedStale)).toEqual([true, true]));
  expect(markedStale(elsewhere)).toBe(false);
});

test('an open the server refuses marks no list stale, raises nothing and is not sent again', async () => {
  const endpoint = openWindow();
  const refused = publicApiErrorEnvelope('NOT_FOUND', 'Brain not found');
  const answered: string[] = [];
  endpoint.answerCloud('me.brains.markOpened', (request) => {
    const brainId = new URL(request.url).pathname.split('/').at(-2) ?? '';
    answered.push(brainId);
    return brainId === ATLAS.brainId
      ? new Response(refused.body, { status: refused.status, headers: refused.headers })
      : { brainId, lastOpenedAt: OPENED_AT };
  });

  recordBrainOpened(ATLAS);
  await vi.waitFor(() => expect(answered).toEqual([ATLAS.brainId]));
  recordBrainOpened(BEACON);

  await vi.waitFor(() => expect(markedStale(southBrainsKey())).toBe(true));
  expect(markedStale(northBrainsKey())).toBe(false);
  expect(answered).toEqual([ATLAS.brainId, BEACON.brainId]);
});

test("a visit recorded while its workspace's list of brains is still being read for the first time leaves that read its answer, and the list is read again after it", async () => {
  const endpoint = createLocalEndpointStandIn();
  installClients(createDesktopClients({ cloudServer: CLOUD_SERVER, ...endpoint.inputs }));
  const firstAnswer = Promise.withResolvers<void>();
  let listings = 0;
  let recordedAt: string | null = null;
  endpoint.answerCloud('brains.list', async () => {
    listings += 1;
    const page = { items: [listedAtlas(recordedAt)], nextCursor: null };
    if (listings === 1) await firstAnswer.promise;
    return page;
  });
  endpoint.answerCloud('me.brains.markOpened', () => {
    recordedAt = OPENED_AT;
    return { brainId: ATLAS.brainId, lastOpenedAt: OPENED_AT };
  });
  const northBrains = workspaceBrainsReadOptions(
    { accountApi: clients().account(ACCOUNT).api },
    { accountId: ACCOUNT.accountId, workspaceId: ATLAS.workspaceId },
  );
  const firstRead = queryClient.query(northBrains);
  await vi.waitFor(() => expect(listings).toBe(1));

  recordBrainOpened(ATLAS);
  await vi.waitFor(() => expect(markedStale(northBrainsKey())).toBe(true));
  firstAnswer.resolve();

  await expect(firstRead).resolves.toEqual({
    items: [listedAtlas(null)],
    nextCursor: null,
    reopening: false,
  });
  await vi.waitFor(() => expect(markedStale(northBrainsKey())).toBe(true));
  await expect(queryClient.query(northBrains)).resolves.toEqual({
    items: [listedAtlas(OPENED_AT)],
    nextCursor: null,
    reopening: false,
  });
});
