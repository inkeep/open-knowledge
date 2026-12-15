import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { afterEach, expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createTestServer } from '../../tests/integration/test-harness';
import { reportAppUpdateRequired, resetAppUpdateRequiredForTests } from './app-update-required';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from './brain-capabilities';
import { bindCollaborationIdentity } from './collaboration-identity';
import { CollaborationLifecycle } from './collaboration-lifecycle';
import { CollaborationSession } from './collaboration-session';

const BROWSER_TOKEN = JSON.stringify({ clientConnectionType: 'browser' });

const cleanup: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetAppUpdateRequiredForTests();
  setBrowserBrainId(null);
});

async function fixture() {
  const server = await createTestServer();
  cleanup.push(() => server.cleanup());
  setBrowserBrainId(crypto.randomUUID());
  bindBrowserBrainPrincipal({
    id: 'account-a',
    display_name: 'A',
    display_email: '',
    source: 'synthesized',
    createdAt: '2026-10-05T00:00:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  });
  vi.stubGlobal('window', {
    dispatchEvent: () => true,
    CustomEvent: globalThis.CustomEvent,
    okDesktop: { windowKind: 'main', config: {} },
  });
  const lifecycle = new CollaborationLifecycle();
  const session = new CollaborationSession(`${server.wsUrl}/collab`, lifecycle, {
    websocket: {
      WebSocketPolyfill: WebSocket,
    },
  });
  cleanup.push(() => session.dispose());
  cleanup.push(bindCollaborationIdentity(session));
  const provider = session.createProvider({
    token: BROWSER_TOKEN,
    name: `identity-${crypto.randomUUID()}.md`,
  });
  cleanup.push(() => provider.destroy());
  return { server, session, provider, lifecycle };
}

test('switching brains withdraws the old owner before its next local edit', async () => {
  const rig = await fixture();
  await expect.poll(() => rig.provider.isSynced).toBe(true);
  setBrowserBrainId(crypto.randomUUID());
  rig.provider.document.getText('source').insert(0, 'old project pending');
  expect(rig.provider.isAttached).toBe(false);
  expect(rig.session.websocket.shouldConnect).toBe(false);
  expect(rig.provider.document.getText('source').toString()).toBe('old project pending');
});

test('an app below the Cloud minimum stops collaborating, stays stopped and keeps its local edits', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const rig = await fixture();
  await expect.poll(() => rig.provider.isSynced).toBe(true);
  reportAppUpdateRequired({
    source: 'release-floor',
    appVersion: '0.84.1-cloud.1861',
    minAppVersion: '0.85.0',
  });
  expect(rig.provider.isAttached).toBe(false);
  expect(rig.session.websocket.shouldConnect).toBe(false);
  rig.provider.document.getText('source').insert(0, 'kept on this device');
  rig.lifecycle.resume();
  expect(rig.provider.isAttached).toBe(false);
  expect(rig.session.websocket.shouldConnect).toBe(false);
  expect(rig.provider.document.getText('source').toString()).toBe('kept on this device');
});
