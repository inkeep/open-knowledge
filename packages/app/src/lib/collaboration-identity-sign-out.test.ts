import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createTestServer } from '../../tests/integration/test-harness';
import { CollaborationLifecycle } from './collaboration-lifecycle';
import { CollaborationSession } from './collaboration-session';

const BROWSER_TOKEN = JSON.stringify({ clientConnectionType: 'browser' });

test('another tab signing out withdraws before local recovery and navigates only after it saves', async () => {
  vi.resetModules();
  const { bindCollaborationIdentity } = await import('./collaboration-identity');
  const { setBrowserBrainId, bindBrowserBrainPrincipal, setControlPlaneLinks } = await import(
    './brain-capabilities'
  );
  const { registerBrainSessionRecovery } = await import('./brain-session-ended');
  const { broadcastAccountSignOut } = await import('./account-sign-out');
  const brainId = crypto.randomUUID();
  const location = Object.assign(new URL(`https://cloud.example/projects/${brainId}`), {
    assign: vi.fn(),
  });
  const pageEvents = new EventTarget();
  vi.stubGlobal('window', {
    location,
    dispatchEvent: () => true,
    addEventListener: pageEvents.addEventListener.bind(pageEvents),
    removeEventListener: pageEvents.removeEventListener.bind(pageEvents),
    CustomEvent: globalThis.CustomEvent,
  });
  setBrowserBrainId(brainId);
  bindBrowserBrainPrincipal({
    id: 'account-a',
    display_name: 'A',
    display_email: '',
    source: 'synthesized',
    createdAt: '2026-10-05T00:00:00.000Z',
    ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
  });
  setControlPlaneLinks({ workspaceId: 'ws-1', signOutUrl: '/sign-out', loginUrl: '/login' });
  const server = await createTestServer();
  const session = new CollaborationSession(`${server.wsUrl}/collab`, new CollaborationLifecycle(), {
    websocket: {
      WebSocketPolyfill: WebSocket,
    },
  });
  const unbind = bindCollaborationIdentity(session);
  const provider = session.createProvider({
    token: BROWSER_TOKEN,
    name: `logout-${crypto.randomUUID()}.md`,
  });
  let finishSave = () => {};
  const save = vi.fn(() => {
    expect(provider.isAttached).toBe(false);
    const { promise, resolve } = Promise.withResolvers<void>();
    finishSave = resolve;
    return promise;
  });
  const unregister = registerBrainSessionRecovery({ save, resume: () => {} });
  try {
    await expect.poll(() => provider.isSynced).toBe(true);
    broadcastAccountSignOut();
    await expect.poll(() => save.mock.calls.length).toBe(1);
    provider.document.getText('source').insert(0, 'retained pending');
    expect(location.assign).not.toHaveBeenCalled();
    expect(session.websocket.shouldConnect).toBe(false);
    finishSave();
    await expect.poll(() => location.assign.mock.calls.length).toBe(1);
    expect(provider.document.getText('source').toString()).toBe('retained pending');
  } finally {
    finishSave();
    unregister();
    unbind();
    provider.destroy();
    session.dispose();
    await server.cleanup();
    setBrowserBrainId(null);
    vi.unstubAllGlobals();
    vi.resetModules();
  }
});
