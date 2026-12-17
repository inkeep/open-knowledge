import { parseCloudServer } from '@inkeep/openknowledge-core/names';
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { getShownBrain } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import {
  createLocalEndpointStandIn,
  type LocalEndpointStandIn,
} from '@/lib/data/clients/local-endpoint-stand-in.test-helper';

vi.doMock('@/lib/use-collab-url', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/use-collab-url')>();
  return {
    ...actual,
    useCollabUrl: () => ({
      collabUrl: null,
      attempts: 0,
      terminal: false,
      lastError: null,
      retry: () => {},
    }),
  };
});

const { DocumentProvider } = await import('./DocumentContext');

const CLOUD_SERVER = parseCloudServer('https://cloud.example');
const BRAIN_ID = 'brn_01hzx3k8m2n4p6q8r0s2t4v6w8';
const DOCUMENT_ID = 'doc_01m84fxabffy585zndgfaen1a8';

afterEach(() => {
  cleanup();
  Object.defineProperty(window, 'okDesktop', { value: undefined, configurable: true });
});

function desktopWindow(): LocalEndpointStandIn {
  if (CLOUD_SERVER === undefined) throw new Error('the fixture Cloud server was refused');
  Object.defineProperty(window, 'okDesktop', {
    value: { config: { cloudServer: CLOUD_SERVER } },
    configurable: true,
  });
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: CLOUD_SERVER,
      ...endpoint.inputs,
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  return endpoint;
}

test('a file shared with a guest opens its live connection through the desktop relay, though the window shows no Cloud brain', async () => {
  const endpoint = desktopWindow();
  const relayed: { path: string; documentId: string | null }[] = [];
  endpoint.answerRelay((relay) => {
    relayed.push({
      path: relay.url.pathname,
      documentId: relay.url.searchParams.get('documentId'),
    });
    relay.join();
  });
  expect(getShownBrain()).toBeNull();

  render(
    <DocumentProvider
      readOnlyDocument={{
        documentPath: 'Shared plan',
        docExt: '.md',
        collaborationUrl: `wss://cloud.example/v1/brains/${BRAIN_ID}/collab?documentId=${DOCUMENT_ID}`,
        principal: {
          id: 'file-guest',
          display_name: 'Guest',
          display_email: '',
          source: 'authenticated',
          createdAt: '2026-11-23T00:00:00.000Z',
          displayName: 'Guest',
          displayEmail: '',
        },
        onRejected: () => {},
        onRenameRedirect: () => {},
        onDisconnected: () => {},
      }}
    >
      <span>Shared plan</span>
    </DocumentProvider>,
  );

  await expect
    .poll(() => relayed)
    .toEqual([{ path: `/v1/brains/${BRAIN_ID}/collab`, documentId: DOCUMENT_ID }]);
});
