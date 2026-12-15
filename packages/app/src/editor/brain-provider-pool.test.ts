import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { afterEach, expect, test, vi } from 'vitest';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { isAppUpdateRequired, resetAppUpdateRequiredForTests } from '../lib/app-update-required';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '../lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '../lib/brain-scope';
import { CollaborationLifecycle } from '../lib/collaboration-lifecycle';
import { CollaborationSession } from '../lib/collaboration-session';
import { createDesktopClients } from '../lib/data/clients/desktop-clients';
import { installClients } from '../lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '../lib/data/clients/local-endpoint-stand-in.test-helper';
import { createBrainProviderPool } from './brain-provider-pool';
import type { ProviderPool } from './provider-pool';
import { installWebStorageInNode } from './stored-names.test-helper';

const BRAIN_ID = '12345678-1234-4234-8234-123456789012';
const CLOUD_SERVER =
  parseCloudServer('https://cloud.example.com') ?? expect.unreachable('the server parses');

const pools: ProviderPool[] = [];
const sessions: CollaborationSession[] = [];

function stubDesktopWindow(brainKind: 'cloud' | 'local') {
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
  if (brainKind === 'cloud') {
    enterBrain({
      brain: {
        host: 'cloud',
        account: { server: CLOUD_SERVER, accountId: 'account-a' },
        workspaceId: 'wsp_atlas',
        brainId: parseCloudBrainId(BRAIN_ID) ?? expect.unreachable('the brain id parses'),
      },
      name: 'Atlas',
    });
  } else {
    enterListedBrain({
      brain: {
        host: 'device',
        brainId:
          parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301') ??
          expect.unreachable('the brain id parses'),
      },
      server: 'http://127.0.0.1:4310',
      name: 'local',
      folder: '/tmp/local',
    });
  }
  setBrowserBrainId(BRAIN_ID);
  bindBrowserBrainPrincipal({
    id: 'account-a',
    display_name: 'A',
    display_email: '',
    source: 'synthesized',
    createdAt: '2026-10-10T00:00:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  });
}

function stubBrowserWindow() {
  installWebStorageInNode();
  vi.stubGlobal('window', {
    location: new URL('https://cloud.example.com/projects/12345678-1234-4234-8234-123456789012'),
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(() => true),
  });
  setBrowserBrainId(BRAIN_ID);
  bindBrowserBrainPrincipal({
    id: 'account-a',
    display_name: 'A',
    display_email: '',
    source: 'synthesized',
    createdAt: '2026-10-10T00:00:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  });
}

function openDocument() {
  const session = new CollaborationSession('ws://localhost:1/collab', new CollaborationLifecycle());
  sessions.push(session);
  const pool = createBrainProviderPool(session);
  pools.push(pool);
  pool.setExpectedServerInstanceId('server-one');
  const entry = pool.open('notes');
  if (entry?.kind !== 'active') throw new Error('Expected active document');
  entry.observerCleanup = () => {};
  return entry;
}

afterEach(() => {
  for (const session of sessions.splice(0)) session.dispose();
  for (const pool of pools.splice(0)) pool.dispose();
  vi.unstubAllGlobals();
  switchBrainScope({ brainPath: null });
  setBrowserBrainId(null);
  resetAppUpdateRequiredForTests();
  vi.restoreAllMocks();
});

test('a Desktop cloud editor refused as too old reports that the app must be updated', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  stubDesktopWindow('cloud');
  const entry = openDocument();
  entry.provider.emit('authenticationFailed', { reason: 'client-outdated' });
  expect(isAppUpdateRequired()).toBe(true);
  expect(warn.mock.calls.map(([line]) => String(line))).toContain(
    JSON.stringify({
      event: 'ok-app-update-required',
      source: 'client-outdated',
      appVersion: '0.84.1-cloud.1861',
    }),
  );
});

test('a browser cloud editor refused as too old reports that the page must be updated', () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  stubBrowserWindow();
  const entry = openDocument();
  entry.provider.emit('authenticationFailed', { reason: 'client-outdated' });
  expect(isAppUpdateRequired()).toBe(true);
});

test('other refusals do not report an app update', () => {
  stubDesktopWindow('cloud');
  const entry = openDocument();
  entry.provider.emit('authenticationFailed', { reason: 'temporarily-unavailable' });
  expect(isAppUpdateRequired()).toBe(false);
});

test('a local Desktop window leaves the refusal alone', () => {
  stubDesktopWindow('local');
  const entry = openDocument();
  entry.provider.emit('authenticationFailed', { reason: 'client-outdated' });
  expect(isAppUpdateRequired()).toBe(false);
});
