import { parseCloudServer, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { afterEach, expect, test, vi } from 'vitest';
import { connectBrainApi } from '../lib/brain-api-support';
import { enterBrain, switchBrainScope } from '../lib/brain-scope';
import { CollaborationLifecycle } from '../lib/collaboration-lifecycle';
import { CollaborationSession } from '../lib/collaboration-session';
import { createDesktopClients } from '../lib/data/clients/desktop-clients';
import { installClients } from '../lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '../lib/data/clients/local-endpoint-stand-in.test-helper';
import { brainStorageScope } from '../lib/storage-scope';
import { createBrainProviderPool } from './brain-provider-pool';
import type { ProviderPool } from './provider-pool';
import { saveRecoveredEdit } from './recovered-edits';
import { showRecoveredEdit } from './recovered-edits-notice';
import {
  RecoveryDestinationChangedError,
  saveRecoveredEditAsDocument,
} from './recovered-edits-save';
import { installWebStorageInNode } from './stored-names.test-helper';

vi.mock('./recovered-edits-notice', () => ({
  showRecoveredEdit: vi.fn(),
  showRecoveryFailure: vi.fn(),
}));
vi.mock('../lib/brain-api-support', async (original) => ({
  ...(await original<typeof import('../lib/brain-api-support')>()),
  connectBrainApi: vi.fn(),
}));

const FIRST = parseDeviceBrainId(crypto.randomUUID()) ?? expect.unreachable('the id parses');
const SECOND = parseDeviceBrainId(crypto.randomUUID()) ?? expect.unreachable('the id parses');

const CLOUD_SERVER =
  parseCloudServer('https://cloud.example.com') ?? expect.unreachable('the server parses');

const sessions: CollaborationSession[] = [];
const pools: ProviderPool[] = [];

afterEach(() => {
  for (const pool of pools.splice(0)) pool.dispose();
  for (const session of sessions.splice(0)) session.dispose();
  vi.unstubAllGlobals();
  switchBrainScope({ brainPath: null });
  vi.clearAllMocks();
});

function showBeforeTheListAnswers(brainId: typeof FIRST, server: string): ProviderPool {
  enterBrain({ brain: { host: 'device', brainId }, server });
  const session = new CollaborationSession('ws://localhost:1/collab', new CollaborationLifecycle());
  sessions.push(session);
  const pool = createBrainProviderPool(session);
  pools.push(pool);
  pool.setRecoveryDocumentCreation({ initialContent: true, editorOpenByteLimit: null });
  return pool;
}

test("an edit recovered on one brain on this computer is not saved into the next brain the window shows, when neither brain's listing has answered", async () => {
  installWebStorageInNode();
  vi.stubGlobal('window', {
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(() => true),
    okDesktop: { appVersion: '0.84.1-cloud.1861', config: { cloudServer: CLOUD_SERVER } },
  });
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: CLOUD_SERVER,
      ...endpoint.inputs,
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  const created = vi.fn<typeof fetch>(async () =>
    Response.json({ document: { path: 'draft (recovered).md' } }, { status: 201 }),
  );
  vi.mocked(connectBrainApi).mockResolvedValue({
    brainId: 'local',
    api: createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'http://127.0.0.1:4311',
      validation: 'except-outputs',
      fetch: created,
    }),
  });

  enterBrain({
    brain: { host: 'device', brainId: FIRST },
    server: 'http://127.0.0.1:4310',
  });
  await saveRecoveredEdit(
    { namespace: null, storageScope: brainStorageScope() },
    {
      docName: 'draft',
      branch: 'main',
      markdown: '# Typed on the first brain\n',
      editorKind: 'markdown',
    },
  );
  const first = showBeforeTheListAnswers(FIRST, 'http://127.0.0.1:4310');
  await vi.waitFor(() => expect(showRecoveredEdit).toHaveBeenCalledOnce());
  const [shownScope, shownEdit] = vi.mocked(showRecoveredEdit).mock.calls[0] ?? [];
  if (shownScope === undefined || shownEdit === undefined)
    throw new Error('no recovered edit was shown');

  first.dispose();
  switchBrainScope({ brainPath: null });
  showBeforeTheListAnswers(SECOND, 'http://127.0.0.1:4311');

  await expect(saveRecoveredEditAsDocument(shownScope, shownEdit)).rejects.toBeInstanceOf(
    RecoveryDestinationChangedError,
  );
  expect(created).not.toHaveBeenCalled();
});
