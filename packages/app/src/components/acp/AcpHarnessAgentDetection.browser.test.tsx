import { loneFileDigest } from '@inkeep/openknowledge-core/names';
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { getRegisteredAgentOptions } from '@/lib/acp/registered-agents';
import { enterLoneFile, switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { readResource, resourceFamilyKey } from '@/lib/data/resource';
import { agentCatalog } from '@/lib/data/resources/agent-catalog';
import {
  markServerInfoFailed,
  setAdvertisedServerCapabilities,
  setOpeningAgentThreads,
} from '@/lib/server-capabilities-store';
import { AcpHarnessAgentDetection } from './AcpHarnessAgentDetection';

afterEach(() => {
  cleanup();
  queryClient.clear();
  switchBrainScope({ brainPath: null });
  vi.unstubAllGlobals();
  delete window.okDesktop;
});

function openPage() {
  const request = vi.fn(async () =>
    Response.json({
      agents: [
        {
          id: 'codex-acp',
          source: 'registry',
          name: 'Codex',
          version: '1',
          supported: true,
          featured: true,
          harness: { cli: 'codex', availability: 'present', credentials: 'unknown' },
        },
      ],
      stale: false,
      maxThreads: 8,
    }),
  );
  vi.stubGlobal('fetch', request);
  render(<AcpHarnessAgentDetection />);
  return request;
}

function catalogReads() {
  return queryClient.isFetching({ queryKey: resourceFamilyKey(agentCatalog) });
}

test('a browser waits for the server before checking the catalog and follows later changes', async () => {
  const request = openPage();
  expect(catalogReads()).toBe(0);
  act(() => setOpeningAgentThreads(false));
  expect(catalogReads()).toBe(0);
  expect(request).not.toHaveBeenCalled();
  act(() => setAdvertisedServerCapabilities({ agentThreads: true }));
  const detected = () => getRegisteredAgentOptions().some((agent) => agent.id === 'codex-acp');
  await waitFor(() => expect(detected()).toBe(true));
  expect(request).toHaveBeenCalledTimes(1);
  act(() => switchBrainScope({ brainPath: null }));
  expect(detected()).toBe(false);
  expect(catalogReads()).toBe(0);
});

test.each([
  ['supported', () => setOpeningAgentThreads(true)],
  ['unspecified', () => setOpeningAgentThreads(null)],
  ['server information unavailable', markServerInfoFailed],
] as const)('checks the local catalog once the answer is %s', async (_name, answer) => {
  const request = openPage();
  expect(catalogReads()).toBe(0);
  act(answer);
  await waitFor(() => expect(readResource(agentCatalog)).toMatchObject({ maxThreads: 8 }));
  expect(request).toHaveBeenCalledTimes(1);
});

test('a single-file desktop window skips both catalogs while the server is opening', async () => {
  const path = '/notes/page.md';
  enterLoneFile(
    { origin: 'http://127.0.0.1:52012', documentName: 'page', fileName: 'page.md', path },
    await loneFileDigest(path),
  );
  const endpoint = vi.fn();
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: { windowKind: 'lone-file', agents: { endpoint } },
  });
  const request = openPage();
  expect(catalogReads()).toBe(0);
  expect(endpoint).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

test('a desktop agent host can answer before the server configuration arrives', async () => {
  const endpoint = vi.fn(async () => ({ brainId: null, endpoint: null }));
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    value: { windowKind: 'main', agents: { endpoint } },
  });
  const request = openPage();
  await waitFor(() => expect(endpoint).toHaveBeenCalledTimes(1));
  expect(request).not.toHaveBeenCalled();
});
