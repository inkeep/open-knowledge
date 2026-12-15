import { parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { cleanup, screen, waitFor } from '@testing-library/react';
import { expect, onTestFinished, test } from 'vitest';
import { commands } from 'vitest/browser';
import { brainDocumentSocket } from '@/cloud-web/desktop-window/brain-document-socket.test-helper';
import {
  BRAIN_SERVER,
  serveBrainToThePage,
  signedOutThisComputer,
} from '@/cloud-web/desktop-window/brain-server-stand-in.test-helper';
import { openDesktopWindow } from '@/cloud-web/desktop-window/desktop-window.test-helper';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { getShownBrain } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { threadStatusReached } from './thread-status-wait.test-helper';

test("P's agent remains watched when P's settings are opened directly from Q's editor", async ({
  signal,
}) => {
  const p = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ?? expect.unreachable();
  const q = parseDeviceBrainId('9b2e1c44-7d3a-4f0e-8a51-2c6d0f9e1b77') ?? expect.unreachable();
  const urls = await commands.agentThreadHosts({ kind: 'open' });
  onTestFinished(() => commands.agentThreadHosts({ kind: 'close' }));
  const brain = {
    agentThreads: true,
    WebSocket: brainDocumentSocket('Notes'),
    answer: (url: URL) => {
      if (/^\/v1\/brains\/[^/]+$/.test(url.pathname))
        return Response.json({
          kind: 'local',
          id: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
          name: 'Notes',
          folder: '/fixture',
        });
      if (url.pathname === '/v1/local/doc-notices')
        return Response.json({ items: [], nextCursor: null });
      if (url.pathname.endsWith('/notices')) return Response.json({ notices: [] });
      if (url.pathname.startsWith('/v1/me/brains/'))
        return Response.json({
          brainId: url.pathname.split('/').at(-2),
          lastOpenedAt: '2026-11-01T00:00:00.000Z',
        });
      if (url.pathname.endsWith('/skills'))
        return Response.json({ items: [], nextCursor: null, etag: null, hostAliases: {} });
      if (url.pathname.endsWith('/files'))
        return Response.json({ items: [], nextCursor: null, folderRevision: '0' });
      if (url.pathname.endsWith('/folders/revisions')) return Response.json({ items: [] });
      return undefined;
    },
  };
  const pageFetch = window.fetch;
  window.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input), window.location.href);
    if (url.origin === window.location.origin && url.pathname === '/api/server-info')
      return Promise.resolve(Response.json({ serverInstanceId: 'fixture' }));
    return pageFetch(input, init);
  };
  onTestFinished(() => {
    window.fetch = pageFetch;
  });
  serveBrainToThePage(brain);
  const requested: string[] = [];
  const page = await openDesktopWindow({
    windowKind: 'main',
    startTarget: { kind: 'brain', brain: { host: 'device', brainId: p } },
    answers: {
      recentBrains: () => [],
      open: async () => ({ kind: 'ready', origin: BRAIN_SERVER }),
    },
    beforeStart: () => {
      Object.assign(window.okDesktop?.config ?? {}, { mcpLauncher: 'cloud' });
    },
    prepare: (endpoint) => {
      signedOutThisComputer(endpoint, brain);
      endpoint.answerLocal('brains.list', () => ({
        items: [p, q].map((brainId) => ({
          id: brainId,
          name: brainId === p ? 'P' : 'Q',
          description: '',
          folder: `/fixture/${brainId}`,
          lastOpenedAt: null,
          createdAt: null,
          availability: { kind: 'available' },
        })),
        nextCursor: null,
      }));
    },
    members: {
      setThemeSource: async () => ({ ok: true }),
      agents: {
        endpoint: async () => {
          const shown = getShownBrain();
          if (shown?.kind !== 'local') throw new Error('Agent lookup outside a shown brain');
          const id = shown.brain.brainId;
          requested.push(id);
          const url = new URL(id === p ? urls.p : urls.q);
          return {
            brainId: id,
            endpoint: {
              threadUrl: url.href,
              apiBase: url.origin.replace('ws:', 'http:'),
              token: url.searchParams.get('token') ?? expect.unreachable(),
            },
          };
        },
      },
    },
  });
  onTestFinished(() => {
    cleanup();
    queryClient.clear();
  });
  await page.shownAt(`/this-device/${p}/`);
  await waitFor(() => expect(getAgentThreadClient().getThreadScope()).toBe(urls.p));
  const pClient = getAgentThreadClient();
  onTestFinished(() => pClient.setUrl(null));
  const { threadId } = await pClient.createThread({
    agent: { id: 'held', source: 'custom' },
    prompt: 'work',
  });
  const observation = () => commands.agentThreadHosts({ kind: 'observe', brain: 'p', threadId });
  await threadStatusReached(pClient, threadId, 'running', signal);
  await expect.poll(observation).toEqual({ connections: 1, subscribed: 1, removed: 0 });
  await page.router.navigate({ to: '/this-device/$brainId/', params: { brainId: q } });
  await expect.poll(() => getAgentThreadClient().getThreadScope()).toBe(urls.q);
  const qClient = getAgentThreadClient();
  onTestFinished(() => qClient.setUrl(null));
  await page.router.navigate({
    to: '/this-device/$brainId/',
    params: { brainId: p },
    search: { settings: 'preferences' },
  });
  await page.shownAt(`/this-device/${p}/`);
  await screen.findByRole('dialog', { name: 'Files and links' });
  await expect.poll(() => getAgentThreadClient().getThreadScope()).toBe(urls.p);
  expect(await observation()).toEqual({ connections: 1, subscribed: 1, removed: 0 });
  const asks = [...requested];
  await page.router.navigate({ to: '/this-device/' });
  await page.shownAt('/this-device/');
  await expect.poll(() => getAgentThreadClient().getThreadScope()).toBeNull();
  expect(requested).toEqual(asks);
  expect(await observation()).toEqual({ connections: 1, subscribed: 1, removed: 0 });
});
