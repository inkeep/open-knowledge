import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import type { BrainServer } from '@inkeep/openknowledge-core/public-api';
import { brainUploadsUrl } from '@inkeep/openknowledge-core/uploads';
import {
  assetHref,
  assetVersionHref,
  mapSrcsetUrls,
  toDesktopAssetHref,
  versionedAssetHref,
} from '@inkeep/openknowledge-core/utils/asset-href';
import { cleanup, render, renderHook } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { AgentThreadClientBinder } from '@/components/acp/AgentThreadClientBinder';
import { getAgentThreadClient, threadUrlFromCollabUrl } from './acp/thread-client';
import { fetchApiConfig } from './api-config';
import { fileDownloadHref } from './asset-download';
import { callBrainFiles } from './brain-api-fetch';
import { connectBrainApi } from './brain-api-support';
import { setBrowserBrainId } from './brain-capabilities';
import { enterBrain, switchBrainScope } from './brain-scope';
import { installClientFetchWrapper } from './client-fetch';
import { createDesktopClients } from './data/clients/desktop-clients';
import { installClients } from './data/clients/installed-clients';
import { createLocalEndpointStandIn } from './data/clients/local-endpoint-stand-in.test-helper';
import { connectLocalApi } from './local-api-client';
import {
  connectPublicApi,
  shownBrainPublicApiEndpoint,
  takeBrainRequestScope,
} from './public-api-client';
import { pageBrain } from './storage-scope';
import { initialCollabUrlState } from './use-collab-url';
import { keepaliveBaseFromCollabUrl, useServerKeepalive } from './use-server-keepalive';

const a = '3f2504e0-4f89-41d3-9a0c-0305e82c3301';
const b = '3f2504e0-4f89-41d3-9a0c-0305e82c3302';
const first = 'http://127.0.0.1:4101';
const second = 'http://127.0.0.1:4102';
const cloudServer = parseCloudServer('https://cloud.example.test') ?? expect.unreachable();
const SERVED_BRAIN: BrainServer = {
  serverInstanceId: 'server-instance',
  runtimeVersion: '0.0.0-unknown',
  protocolVersion: 1,
  serves: {
    history: false,
    comments: false,
    search: false,
    uploads: false,
    trash: false,
    deleteUndo: false,
    linkGraph: false,
    agentThreads: false,
    skillMoves: false,
  },
  uploadLimits: null,
  trashRetentionDays: null,
  collaborationKeepAlive: null,
  editorOpenByteLimit: null,
};

function observeNetwork() {
  const sent: { path: string; origin: string; name: string | null }[] = [];
  const send = async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(
      input instanceof Request ? input : new URL(String(input), location.href),
      init,
    );
    const url = new URL(req.url);
    sent.push({
      path: url.pathname,
      origin: url.origin,
      name: req.headers.get('openknowledge-brain-id'),
    });
    return Response.json(
      url.pathname === '/v1/brains/local/bootstrap'
        ? {
            projectId: a,
            singleFile: false,
            collabUrl: `${location.origin.replace(/^http/, 'ws')}/collab`,
            localIdentity: {
              id: 'person',
              displayName: 'Person',
              displayEmail: 'person@example.test',
              source: 'synthesized',
            },
          }
        : url.pathname.endsWith('/server')
          ? SERVED_BRAIN
          : { accepted: 0 },
    );
  };
  vi.stubGlobal('fetch', send);
  installClientFetchWrapper();
  return { send, sent };
}

function show(brainId: string, server: string) {
  const brain = {
    host: 'device' as const,
    brainId: parseDeviceBrainId(brainId) ?? expect.unreachable(),
  };
  const entry = { brain, server };
  enterBrain(entry);
  return { ...entry, kind: 'local' as const };
}

function checkAssets(origin: string, name: string | null, shownBrain: string) {
  expect(new URL(assetVersionHref('id', 'rev'), location.href).href).toBe(
    `${origin}/v1/brains/${shownBrain}/assets/id/versions/rev/download`,
  );
  for (const href of [
    toDesktopAssetHref('/media.png'),
    fileDownloadHref('/media.pdf'),
    ...mapSrcsetUrls('/small.png 1x, /big.png 2x', toDesktopAssetHref)
      .split(', ')
      .map((part) => part.split(' ')[0]),
  ]) {
    const url = new URL(href, location.href);
    expect(url.origin).toBe(origin);
    expect(url.searchParams.getAll('openknowledge-brain-id')).toEqual(name === null ? [] : [name]);
  }
  for (const href of [assetHref('media.pdf'), versionedAssetHref(assetHref('media.png'), 'rev')]) {
    const url = new URL(href, location.href);
    expect({
      route: `${url.origin}${url.pathname}`,
      named: url.searchParams.getAll('openknowledge-brain-id'),
    }).toEqual({ route: `${origin}/v1/brains/${shownBrain}/assets/download`, named: [] });
  }
  const absolute = 'https://media.example.test/photo.png';
  expect(toDesktopAssetHref(absolute)).toBe(absolute);
  expect(fileDownloadHref(absolute)).toBe(absolute);
}

afterEach(() => {
  cleanup();
  getAgentThreadClient().setUrl(null);
  vi.unstubAllGlobals();
  switchBrainScope({ brainPath: null });
});

async function startUpload(): Promise<void> {
  const endpoint = shownBrainPublicApiEndpoint();
  if (endpoint === undefined) throw new Error('No brain is shown');
  await endpoint.fetch(brainUploadsUrl(endpoint.base, endpoint.brainId), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
}

test('a local tab names its brain on subsequent configuration, typed calls, uploads and media', async () => {
  const { sent } = observeNetwork();
  expect((await fetchApiConfig()).status).toBe('ok');
  expect(sent[0]).toEqual({
    path: '/v1/brains/local/bootstrap',
    origin: location.origin,
    name: null,
  });
  expect(pageBrain()).toMatchObject({ kind: 'local', brain: { brainId: a } });
  expect((await fetchApiConfig()).status).toBe('ok');
  expect(
    sent.filter((req) => req.path === '/v1/brains/local/bootstrap').map((req) => req.name),
  ).toEqual([null, a]);
  const scope = takeBrainRequestScope();
  const { api, brainId } = await connectBrainApi('except-outputs', { scope });
  await api.brains.server.get({ brainId });
  expect(sent.at(-1)).toEqual({
    path: `/v1/brains/${a}/server`,
    origin: location.origin,
    name: a,
  });
  const account = await connectPublicApi({ validation: 'except-outputs' });
  await account?.me.brains.markOpened({ brainId: a });
  expect(sent.at(-1)).toEqual({
    path: `/v1/me/brains/${a}/mark-opened`,
    origin: location.origin,
    name: a,
  });
  await (await connectLocalApi({ validation: 'except-outputs', scope }))?.clientLogs.submit({
    entries: [],
  });
  expect(sent.at(-1)).toEqual({
    path: '/v1/local/client-logs/submit',
    origin: location.origin,
    name: a,
  });
  await callBrainFiles('createPage', { body: { path: 'request-scope.md' }, scope });
  await startUpload();
  expect(sent.slice(-2).map((req) => [req.path, req.name])).toEqual([
    [`/v1/brains/${a}/documents`, a],
    [`/v1/brains/${a}/uploads`, a],
  ]);
  checkAssets(location.origin, a, a);
  const collab = `${location.origin.replace(/^http/, 'ws')}/collab`;
  const sockets: string[] = [];
  vi.stubGlobal(
    'WebSocket',
    class extends EventTarget {
      constructor(url: string) {
        super();
        sockets.push(url);
      }
      close() {}
    },
  );
  renderHook(() => useServerKeepalive(collab));
  await vi.waitFor(() =>
    expect(sockets).toEqual([`${collab}/keepalive?openknowledge-brain-id=${a}`]),
  );
  render(createElement(AgentThreadClientBinder));
  await vi.waitFor(() => expect(sockets).toContain(`${collab}/thread?openknowledge-brain-id=${a}`));
  expect(keepaliveBaseFromCollabUrl('wss://other.example/collab')).toBe('wss://other.example');
  await fetch('https://other.example/v1/brains/local/bootstrap');
  expect(sent.at(-1)?.name).toBeNull();
});

test('a shell names its bound local brain, also after another library rewraps fetch, and keeps its id off Cloud and separate hosts', async () => {
  vi.stubGlobal('okDesktop', { config: {} });
  const { send, sent } = observeNetwork();
  const endpoint = createLocalEndpointStandIn();
  const clients = createDesktopClients({ ...endpoint.inputs, cloudServer, fetch: send });
  installClients(clients);
  const shown = show(a, first);
  checkAssets(first, a, a);
  const { collabUrl, localServer } = initialCollabUrlState(shown);
  const scope = takeBrainRequestScope();
  const bound = await connectLocalApi({ validation: 'except-outputs', scope });
  await clients.thisComputer.brain(shown.brain).api.brains.server.get({ brainId: a });
  expect(sent.at(-1)).toEqual({ path: `/v1/brains/${a}/server`, origin: first, name: a });
  const brain = await connectBrainApi('except-outputs', { scope });
  await brain.api.brains.server.get({ brainId: brain.brainId });
  expect(sent.at(-1)).toEqual({ path: `/v1/brains/${a}/server`, origin: first, name: a });
  show(b, second);
  const wrapped = window.fetch;
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => wrapped(input, init));
  await bound?.clientLogs.submit({ entries: [] });
  await expect(
    callBrainFiles('createPage', { body: { path: 'request-scope.md' }, scope }),
  ).rejects.toThrow('This brain’s server is not open in this window, so the request was not sent.');
  await startUpload();
  expect(sent.slice(-2)).toEqual([
    { path: '/v1/local/client-logs/submit', origin: first, name: a },
    { path: `/v1/brains/${b}/uploads`, origin: second, name: b },
  ]);
  expect(threadUrlFromCollabUrl(collabUrl, localServer)).toBe(
    `ws://127.0.0.1:4101/collab/thread?openknowledge-brain-id=${a}`,
  );
  expect(threadUrlFromCollabUrl('wss://other.example/collab', localServer)).toBe(
    'wss://other.example/collab/thread',
  );
  await fetch('http://127.0.0.1:4200/v1/local/agents/catalog');
  expect(sent.at(-1)).toEqual({
    path: '/v1/local/agents/catalog',
    origin: 'http://127.0.0.1:4200',
    name: null,
  });
  const account = { server: cloudServer, accountId: 'person' };
  await clients.account(account).transport.fetch(`${cloudServer}/v1/me`, {});
  expect(sent.at(-1)).toEqual({ path: '/v1/me', origin: endpoint.address?.origin, name: null });
  enterBrain({
    brain: {
      host: 'cloud',
      brainId: parseCloudBrainId(b) ?? expect.unreachable(),
      workspaceId: 'workspace',
      account,
    },
    name: 'Cloud',
  });
  checkAssets(cloudServer, null, b);
  await fetch('/v1/brains/local/bootstrap');
  expect(sent.at(-1)?.name).toBeNull();
});

test('a Cloud tab sends account and brain requests to its own origin without a local brain id', async ({
  onTestFinished,
}) => {
  const meta = document.createElement('meta');
  meta.name = 'ok-shell';
  meta.content = 'cloud-web';
  document.head.append(meta);
  onTestFinished(() => meta.remove());
  const { sent } = observeNetwork();
  const subject = {
    host: 'cloud' as const,
    brainId: parseCloudBrainId(b) ?? expect.unreachable(),
    workspaceId: 'workspace',
    account: {
      server: parseCloudServer(location.origin) ?? expect.unreachable(),
      accountId: 'person',
    },
  };
  const { createWebClients } = await import('./data/clients/web-clients');
  installClients(
    createWebClients({
      cloudServer: subject.account.server,
      onSignedIn() {},
      holdsAccountSettings: () => false,
    }),
  );
  enterBrain({ brain: subject, name: 'Cloud' });
  setBrowserBrainId(subject.brainId);
  const brain = await connectBrainApi('except-outputs');
  await brain.api.brains.server.get({ brainId: brain.brainId });
  const account = await connectPublicApi({ validation: 'except-outputs' });
  await account?.me.brains.markOpened({ brainId: b });
  expect(sent).toEqual([
    { path: `/brains/${b}/v1/brains/${b}/server`, origin: location.origin, name: null },
    { path: `/v1/me/brains/${b}/mark-opened`, origin: location.origin, name: null },
  ]);
  checkAssets(location.origin, null, b);
});
