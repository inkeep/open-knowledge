import { parseCloudServer, parseDeviceBrainId } from '@inkeep/openknowledge-core/names';
import { isPublicApiScopeEnded } from '@inkeep/openknowledge-core/public-api';
import { afterEach, expect, test } from 'vitest';
import { localBrainPath } from '@/cloud-web/this-computer-paths';
import { documentItem, filePage } from '@/test-utils/file-items.test-helper';
import { enterBrain, switchBrainScope } from './brain-scope';
import { BRAIN_ID, cloudBrain } from './cloud-brain-window.test-helper';
import { createDesktopClients } from './data/clients/desktop-clients';
import { installClients } from './data/clients/installed-clients';
import { createLocalEndpointStandIn } from './data/clients/local-endpoint-stand-in.test-helper';
import { __resetDocumentListInflightForTests, fetchDocumentListShared } from './documents-fetch';
import { startEarlyBrainData } from './early-brain-data';
import { bindPageAccount, resetPageAccountForTests } from './page-account';

const CLOUD_SERVER =
  parseCloudServer('https://cloud.example') ?? expect.unreachable('the server parses');
const BRAIN_A = parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301');
const BRAIN_B = parseDeviceBrainId('6fa459ea-ee8a-4ca4-894e-db77e160355e');
if (BRAIN_A === undefined || BRAIN_B === undefined)
  throw new Error('a fixture brain id was refused');
const SERVER_A = 'http://127.0.0.1:4242';
const SERVER_B = 'http://127.0.0.1:4343';

function showLocalBrain(brainId: typeof BRAIN_A, server: string, name: string): void {
  switchBrainScope({ brainPath: localBrainPath(brainId) });
  enterBrain({ brain: { host: 'device', brainId }, server, name, folder: `/Users/me/${name}` });
}

afterEach(() => {
  __resetDocumentListInflightForTests();
  resetPageAccountForTests();
  switchBrainScope({ brainPath: null });
  Reflect.deleteProperty(window, 'okDesktop');
});

function serveLocalListings() {
  const brainServerRequests: URL[] = [];
  const endpoint = createLocalEndpointStandIn();
  installClients(
    createDesktopClients({
      cloudServer: CLOUD_SERVER,
      ...endpoint.inputs,
      fetch: (url, init) => {
        const target = new URL(url);
        if (target.origin !== SERVER_A && target.origin !== SERVER_B)
          return endpoint.inputs.fetch(url, init);
        brainServerRequests.push(target);
        return Promise.resolve(Response.json(filePage([documentItem('note.md')])));
      },
      backgroundHost: { status: async () => null, onStatus: () => () => undefined },
    }),
  );
  Object.defineProperty(window, 'okDesktop', {
    configurable: true,
    writable: true,
    value: { platform: 'darwin', windowKind: 'main', config: {} },
  });
  return brainServerRequests;
}

test('a document listing started in one brain is not sent for the brain opened in its place', async () => {
  const brainServerRequests = serveLocalListings();
  showLocalBrain(BRAIN_A, SERVER_A, 'atlas');

  const listing = fetchDocumentListShared();
  showLocalBrain(BRAIN_B, SERVER_B, 'binder');
  const outcome = await listing.catch((error: unknown) => error);

  expect(brainServerRequests.filter((url) => url.origin === SERVER_B)).toEqual([]);
  expect(isPublicApiScopeEnded(outcome)).toBe(true);
});

test('a reopened brain can list its documents while its previous listing is still pending', async () => {
  serveLocalListings();
  showLocalBrain(BRAIN_A, SERVER_A, 'atlas');
  const previous = fetchDocumentListShared().catch((error: unknown) => error);

  showLocalBrain(BRAIN_A, SERVER_A, 'atlas');
  const reopened = fetchDocumentListShared();

  expect(isPublicApiScopeEnded(await previous)).toBe(true);
  expect((await reopened).entries.map((entry) => entry.documentPath)).toEqual(['note.md']);
});

test('a stale request cannot consume the early file list when the same cloud brain reopens', async () => {
  const brain = cloudBrain(BRAIN_ID);
  bindPageAccount(brain.account.accountId);
  switchBrainScope({ brainPath: '/workspace/atlas' });
  enterBrain({ brain, name: 'Atlas' });
  const previous = fetchDocumentListShared().catch((error: unknown) => error);

  switchBrainScope({ brainPath: '/workspace/atlas' });
  enterBrain({ brain, name: 'Atlas' });
  const listing = { entries: [] };
  startEarlyBrainData(BRAIN_ID, brain.account.accountId, {
    config: () => Promise.resolve(new Response()),
    listing: () => Promise.resolve(listing),
  });

  expect(isPublicApiScopeEnded(await previous)).toBe(true);
  expect((await fetchDocumentListShared()).listed).toBe(listing);
});
