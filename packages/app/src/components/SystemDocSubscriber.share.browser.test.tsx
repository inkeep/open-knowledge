import type { HocuspocusProvider } from '@hocuspocus/provider';
import { CC1_CONTRACT_VERSION } from '@inkeep/openknowledge-core/constants/cc1';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { PublishSiteProvider } from '@/components/publish/PublishSite';
import { DocumentShare } from '@/components/share/DocumentShare';
import {
  BRAIN_ID,
  DOCUMENT_ID,
  type FakeRole,
  type FakeShareApi,
  fakeShareApi,
  SARAH,
} from '@/components/share/share-api.test-helper';
import { enterBrain, initializeBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';

const rig = vi.hoisted(() => ({
  handlers: new Map<string, (() => void)[]>(),
  onStateless: undefined as ((event: { payload: string }) => void) | undefined,
}));

vi.mock('@/lib/managed-collaboration-provider', () => ({
  createCollaborationProvider: (config: { onStateless: (event: { payload: string }) => void }) => {
    rig.onStateless = config.onStateless;
    return {
      synced: false,
      awareness: { getStates: () => new Map(), on: () => {}, off: () => {} },
      on: (event: string, handler: () => void) => {
        rig.handlers.set(event, [...(rig.handlers.get(event) ?? []), handler]);
      },
      destroy: () => {},
    };
  },
  manageCollaborationProvider: () => {},
}));
vi.mock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    principal: { id: SARAH.userId },
    collabUrl: 'ws://localhost:1/collab',
    collaborationSession: { attach: () => {}, detach: () => {} },
    setSystemProvider: () => {},
    updateServerInstanceId: () => {},
    observeDiskAck: () => {},
    refreshServerInfo: async () => {},
  }),
}));

const { SystemDocSubscriber } = await import('./SystemDocSubscriber');

const sync = () =>
  act(() => {
    for (const handler of rig.handlers.get('synced') ?? []) handler();
  });
const broadcast = (ch: string) =>
  act(() =>
    rig.onStateless?.({ payload: JSON.stringify({ v: CC1_CONTRACT_VERSION, ch, seq: 1 }) }),
  );

function serverAnswering(role: Exclude<FakeRole, 'guest'>): FakeShareApi {
  return fakeShareApi({
    role,
    audience: 'restricted',
    access: [{ ...SARAH, role, accessFrom: 'brain' }],
  });
}

let server = serverAnswering('editor');
const document = new Y.Doc();
document.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, DOCUMENT_ID);
const provider = { document } as unknown as HocuspocusProvider;

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

beforeEach(() => {
  queryClient.clear();
  initializeBrainScope({ brainPath: null });
  const cloudServer = issued(parseCloudServer('https://cloud.example.com'));
  vi.stubGlobal('okDesktop', { config: {} });
  installClients(
    createDesktopClients({
      cloudServer,
      ...createLocalEndpointStandIn().inputs,
      fetch: (url, init) => fetch(url, init),
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: cloudServer, accountId: SARAH.userId },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId(BRAIN_ID)),
    },
    name: 'Product specs',
  });
  vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) =>
    server.fetch(input instanceof Request ? input : new Request(String(input), init)),
  );
});

afterEach(() => {
  cleanup();
  rig.handlers.clear();
  rig.onStateless = undefined;
  queryClient.clear();
  vi.unstubAllGlobals();
  switchBrainScope({ brainPath: null });
  initializeBrainScope({ brainPath: null });
});

test('on Desktop, Share is no longer offered once a brain authorization broadcast follows an Editor becoming a Viewer', async () => {
  server = serverAnswering('editor');
  renderWithI18n(
    <>
      <SystemDocSubscriber />
      <PublishSiteProvider>
        <DocumentShare documentPath="launch-plan" provider={provider} />
      </PublishSiteProvider>
    </>,
  );
  sync();
  await screen.findByTestId('share-control');
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));

  server = serverAnswering('viewer');
  broadcast('project-authorization');

  await waitFor(() => expect(screen.queryByTestId('share-control')).toBeNull());
});
