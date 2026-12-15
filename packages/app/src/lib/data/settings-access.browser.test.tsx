import { type QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { cleanup, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { createQueryClient } from './query-client';
import { brainSettingsAccess } from './settings-access';
import {
  installSettingsApi,
  SETTINGS_API_ACCOUNT,
  type SettingsApiFake,
} from './settings-api.test-helper';
import type { SettingsLayerScope } from './settings-keys';
import { brainReadOptions } from './settings-reads';
import { brainDetailsWrite } from './settings-write';
import { createSameOriginSettingsWriteHost } from './settings-write-host.test-helper';

const WORKSPACE_ID = 'ws_acme';
const BRAIN_ID = '0a8f2c1e-5b7d-4e3a-9c6b-2d1f0e9a8b7c';

const BRAIN_SCOPE: SettingsLayerScope<'project'> = {
  layer: 'project',
  accountId: SETTINGS_API_ACCOUNT.userId,
  workspaceId: WORKSPACE_ID,
  brainId: BRAIN_ID,
  brainPath: '/acme/docs',
};

const host = createSameOriginSettingsWriteHost();

let installed: SettingsApiFake | undefined;
let client: QueryClient | undefined;

afterEach(() => {
  cleanup();
  const fake = installed;
  installed = undefined;
  client?.clear();
  client = undefined;
  vi.unstubAllGlobals();
  fake?.uninstall();
});

function setUp() {
  installed = installSettingsApi({
    workspaces: [{ workspaceId: WORKSPACE_ID, name: 'Acme', alias: 'acme', role: 'owner' }],
    brains: [
      {
        brainId: BRAIN_ID,
        workspaceId: WORKSPACE_ID,
        name: 'Docs',
        alias: 'docs',
        role: 'viewer',
      },
    ],
  });
  client = createQueryClient();
  const queries = client;
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queries}>{children}</QueryClientProvider>
  );
  return { fake: installed, wrapper, queries };
}

function useBrainAccess() {
  const brain = useQuery(brainReadOptions(host, BRAIN_SCOPE));
  return {
    read: brain,
    access: brainSettingsAccess(brain.data),
  };
}

describe('brain settings access', () => {
  test('reads the decisions from the brain, without another request', async () => {
    const { fake, wrapper } = setUp();
    const { result } = renderHook(useBrainAccess, { wrapper });
    await vi.waitFor(() => expect(result.current.access.status).toBe('known'));
    const known = result.current.access;
    if (known.status !== 'known') throw new Error('The project read did not answer.');
    expect(known.allows(brainDetailsWrite)).toBe(false);
    expect(fake.requests.map((request) => request.operation)).toEqual(['brains.get']);
  });
});
