import { type HocuspocusProvider, WebSocketStatus } from '@hocuspocus/provider';
import { CollaborationLiveness } from '@inkeep/openknowledge-core/collaboration-liveness';
import { afterEach, describe, expect, type TestContext, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import { createTestServer, type TestServer } from '../../tests/integration/test-harness';
import { CollaborationLifecycle } from './collaboration-lifecycle';
import { CollaborationSession } from './collaboration-session';
import {
  type CollaborationProviderConfiguration,
  createCollaborationProvider,
  manageCollaborationProvider,
} from './managed-collaboration-provider';
import { waitForFirstSync } from './wait-for-first-sync.test-helper';

const BROWSER_TOKEN = JSON.stringify({ clientConnectionType: 'browser' });

const providers: HocuspocusProvider[] = [];
const servers: TestServer[] = [];

function makeProvider(
  options: CollaborationProviderConfiguration,
  lifecycle: CollaborationLifecycle,
  liveness?: CollaborationLiveness,
): HocuspocusProvider {
  const session = new CollaborationSession('url' in options ? options.url : '', lifecycle, {
    websocket: options,
    liveness,
  });
  const provider = createCollaborationProvider({ token: BROWSER_TOKEN, ...options }, session);
  provider.on('destroy', () => session.dispose());
  providers.push(provider);
  return provider;
}

function pingCadence(): CollaborationLiveness {
  const liveness = new CollaborationLiveness({ start: () => {}, stop: () => {} });
  liveness.setMode('ping');
  return liveness;
}

async function hiddenTabWithPeer(context: TestContext, liveness: CollaborationLiveness) {
  const socket = await createSocketServer();
  const lifecycle = new CollaborationLifecycle({ graceMs: 1 });
  const name = `system-${crypto.randomUUID()}.md`;
  const session = new CollaborationSession(socket.url, lifecycle, {
    websocket: { WebSocketPolyfill: WebSocket },
    liveness,
  });
  const system = session.createProvider({ token: BROWSER_TOKEN, name });
  const document = session.createProvider({
    token: BROWSER_TOKEN,
    name: `document-${crypto.randomUUID()}.md`,
  });
  providers.push(system, document);
  system.on('destroy', () => session.dispose());
  const managedSystem = manageCollaborationProvider(system, { connectedWhileHidden: true });
  const managedDocument = manageCollaborationProvider(document, {});
  const peer = makeProvider(
    { url: socket.url, name, WebSocketPolyfill: WebSocket },
    new CollaborationLifecycle(),
  );
  await waitForFirstSync(context, system, document, peer);
  const clientID = system.document.clientID;
  const peerSees = () => peer.awareness?.getStates().get(clientID)?.user?.name;
  system.awareness?.setLocalState({ user: { name: 'Ada' } });
  await waitFor(() => peerSees() === 'Ada');
  let reconnects = 0;
  session.websocket.on('connect', () => {
    reconnects += 1;
  });
  lifecycle.setEnabled(true);
  lifecycle.setHidden(true);
  await waitFor(() => managedDocument.suspended);
  return {
    lifecycle,
    system,
    managedSystem,
    document,
    peerSees,
    reconnects: () => reconnects,
  };
}

function waitFor(predicate: () => boolean, timeoutMs = 1_000): Promise<void> {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const check = (): void => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() - startedAt > timeoutMs) {
        reject(new Error('Timed out waiting for collaboration provider state'));
        return;
      }
      setTimeout(check, 5);
    };
    check();
  });
}

async function createSocketServer(): Promise<{ url: string }> {
  const server = await createTestServer();
  servers.push(server);
  return {
    url: `${server.wsUrl}/collab`,
  };
}

afterEach(async () => {
  vi.useRealTimers();
  for (const provider of providers.splice(0)) provider.destroy();
  await Promise.all(servers.splice(0).map((server) => server.cleanup()));
});

describe('manageCollaborationProvider', () => {
  test('suspends a provider registered after the lifecycle has already suspended', async (context) => {
    const socket = await createSocketServer();
    const lifecycle = new CollaborationLifecycle();
    lifecycle.register({ suspend: () => {}, resume: () => {} }, 0);
    lifecycle.setEnabled(true);
    lifecycle.suspendNow();
    await waitFor(() => lifecycle.isSuspended);

    const onSuspend = vi.fn();
    const provider = makeProvider(
      {
        url: socket.url,
        name: `late-${crypto.randomUUID()}.md`,
        WebSocketPolyfill: WebSocket,
        delay: 10,
        initialDelay: 0,
        minDelay: 10,
        jitter: false,
      },
      lifecycle,
    );
    const managed = manageCollaborationProvider(provider, { onSuspend });

    await waitFor(() => managed.suspended);
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(onSuspend).toHaveBeenCalledTimes(1);
    expect(provider.isAttached).toBe(false);

    lifecycle.resume();
    await waitForFirstSync(context, provider);
    expect(provider.isAttached).toBe(true);
  });

  test('connects a late provider when foregrounding wins its pending suspension', async (context) => {
    const socket = await createSocketServer();
    const lifecycle = new CollaborationLifecycle();
    lifecycle.register({ suspend: () => {}, resume: () => {} }, 0);
    lifecycle.setEnabled(true);
    lifecycle.suspendNow();
    await waitFor(() => lifecycle.isSuspended);

    const onSuspend = vi.fn();
    const provider = makeProvider(
      {
        url: socket.url,
        name: `foreground-${crypto.randomUUID()}.md`,
        WebSocketPolyfill: WebSocket,
      },
      lifecycle,
    );
    const managed = manageCollaborationProvider(provider, { onSuspend });

    lifecycle.resume();
    await waitForFirstSync(context, provider);
    expect(provider.isAttached).toBe(true);

    expect(managed.suspended).toBe(false);
    expect(onSuspend).toHaveBeenCalledTimes(1);
  });

  test('keeps a newly registered provider detached until foregrounding', async (context) => {
    const socket = await createSocketServer();
    const lifecycle = new CollaborationLifecycle();
    lifecycle.register({ suspend: () => {}, resume: () => {} }, 0);
    lifecycle.setEnabled(true);
    lifecycle.suspendNow();
    await waitFor(() => lifecycle.isSuspended);

    const onSuspend = vi.fn();
    const provider = makeProvider(
      {
        url: socket.url,
        name: `declined-${crypto.randomUUID()}.md`,
        WebSocketPolyfill: WebSocket,
      },
      lifecycle,
    );
    const managed = manageCollaborationProvider(provider, {
      prepareSuspend: async () => false,
      onSuspend,
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(managed.suspended).toBe(true);
    expect(onSuspend).toHaveBeenCalledTimes(1);

    lifecycle.resume();
    await waitForFirstSync(context, provider);
    expect(provider.isAttached).toBe(true);
  });

  test('vetoes active session suspension when its barrier rejects', async (context) => {
    const socket = await createSocketServer();
    const lifecycle = new CollaborationLifecycle();

    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const provider = makeProvider(
        {
          url: socket.url,
          name: `rejected-${crypto.randomUUID()}.md`,
          WebSocketPolyfill: WebSocket,
        },
        lifecycle,
      );
      manageCollaborationProvider(provider, {
        prepareSuspend: async () => Promise.reject(new Error('not ready')),
      });

      await waitForFirstSync(context, provider);
      expect(provider.isAttached).toBe(true);
      lifecycle.setEnabled(true);
      lifecycle.suspendNow();
      await waitFor(() => warning.mock.calls.length > 0);
      expect(lifecycle.isSuspended).toBe(false);
      expect(provider.isAttached).toBe(true);

      expect(warning).toHaveBeenCalled();
    } finally {
      warning.mockRestore();
    }
  });

  test('stops retries and frames while suspended, then reconnects with a fresh sync handshake', async (context) => {
    const socket = await createSocketServer();
    const lifecycle = new CollaborationLifecycle();
    const document = new Y.Doc();
    const provider = makeProvider(
      {
        url: socket.url,
        name: `managed-${crypto.randomUUID()}.md`,
        document,
        WebSocketPolyfill: WebSocket,
        delay: 10,
        initialDelay: 0,
        minDelay: 10,
        jitter: false,
      },
      lifecycle,
    );
    const managed = manageCollaborationProvider(provider, {});

    const outgoingMessages: Uint8Array[] = [];
    let connections = 0;
    let syncedEvents = 0;
    provider.on('outgoingMessage', ({ message }: { message: Uint8Array }) => {
      outgoingMessages.push(message);
    });
    provider.configuration.websocketProvider.on('connect', () => {
      connections += 1;
    });
    provider.on('synced', () => {
      syncedEvents += 1;
    });
    await waitForFirstSync(context, provider);
    provider.awareness?.setLocalStateField('user', { name: 'Ada' });

    lifecycle.setEnabled(true);
    lifecycle.suspendNow();
    await waitFor(() => managed.suspended);
    await new Promise((resolve) => setTimeout(resolve, 20));

    const messagesWhileSuspended = outgoingMessages.length;
    const connectionsWhileSuspended = connections;
    const syncedEventsBeforeResume = syncedEvents;
    document.getText('content').insert(0, 'offline update');
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(outgoingMessages).toHaveLength(messagesWhileSuspended);
    expect(connections).toBe(connectionsWhileSuspended);
    expect(provider.configuration.websocketProvider.shouldConnect).toBe(false);
    expect(provider.isSynced).toBe(false);

    lifecycle.resume();
    await waitFor(() => provider.isAttached && connections === connectionsWhileSuspended + 1);
    await waitFor(() => provider.isSynced);

    expect(managed.suspended).toBe(false);
    expect(provider.document).toBe(document);
    expect(document.getText('content').toString()).toBe('offline update');
    expect(outgoingMessages.length).toBeGreaterThan(messagesWhileSuspended);
    expect(syncedEvents).toBe(syncedEventsBeforeResume + 1);
    expect(provider.awareness?.getLocalState()).toEqual({ user: { name: 'Ada' } });

    const peerDocument = new Y.Doc();
    const peer = makeProvider(
      {
        url: socket.url,
        name: provider.configuration.name,
        document: peerDocument,
        WebSocketPolyfill: WebSocket,
      },
      lifecycle,
    );
    await waitForFirstSync(context, peer);
    expect(peerDocument.getText('content').toString()).toBe('offline update');
  });

  test('preserves the document and undo history across repeated suspension', async (context) => {
    const socket = await createSocketServer();
    const lifecycle = new CollaborationLifecycle();
    const document = new Y.Doc();
    const text = document.getText('content');
    const undoManager = new Y.UndoManager(text);
    const provider = makeProvider(
      {
        url: socket.url,
        WebSocketPolyfill: WebSocket,
        name: `undo-${crypto.randomUUID()}.md`,
        document,
      },
      lifecycle,
    );
    const managed = manageCollaborationProvider(provider, {});

    await waitForFirstSync(context, provider);
    text.insert(0, 'first');
    undoManager.stopCapturing();
    lifecycle.setEnabled(true);

    for (const value of [' second', ' third']) {
      lifecycle.suspendNow();
      await waitFor(() => managed.suspended);
      expect(provider.document).toBe(document);
      lifecycle.resume();
      await waitFor(() => provider.isAttached && provider.isSynced);
      expect(managed.suspended).toBe(false);
      text.insert(text.length, value);
      undoManager.stopCapturing();
    }

    undoManager.undo();
    expect(text.toString()).toBe('first second');
    undoManager.undo();
    expect(text.toString()).toBe('first');
    expect(provider.document).toBe(document);
  });

  test('a provider allowed to stay connected keeps its socket while hidden under the liveness capability, withdrawing and restoring presence over it', async (context) => {
    const tab = await hiddenTabWithPeer(context, pingCadence());

    expect(tab.managedSystem.suspended).toBe(false);
    expect(tab.system.isAttached).toBe(true);
    expect(tab.system.configuration.websocketProvider.status).toBe(WebSocketStatus.Connected);
    expect(tab.system.awareness?.getLocalState()).toBeNull();
    await waitFor(() => tab.peerSees() === undefined);
    expect(tab.document.isAttached).toBe(false);

    tab.lifecycle.setHidden(false);

    expect(tab.system.awareness?.getLocalState()).toEqual({ user: { name: 'Ada' } });
    await waitFor(() => tab.peerSees() === 'Ada');
    await waitFor(() => tab.document.isSynced);
    expect(tab.reconnects()).toBe(0);
    expect(tab.document.configuration.websocketProvider).toBe(
      tab.system.configuration.websocketProvider,
    );
  });

  test('a provider kept connected while hidden detaches once the liveness capability is withdrawn', async (context) => {
    const liveness = pingCadence();
    const tab = await hiddenTabWithPeer(context, liveness);

    liveness.setMode(null);

    expect(tab.managedSystem.suspended).toBe(true);
    expect(tab.system.isAttached).toBe(false);
    expect(tab.system.configuration.websocketProvider.shouldConnect).toBe(false);

    tab.lifecycle.setHidden(false);
    await waitFor(() => tab.system.isSynced && tab.peerSees() === 'Ada');
    expect(tab.reconnects()).toBe(1);
  });

  test('stops force sync while kept connected for a hidden window and restarts it on return', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    const lifecycle = new CollaborationLifecycle({ graceMs: 1 });
    const liveness = pingCadence();
    const provider = makeProvider(
      { url: 'ws://127.0.0.1:1', name: `quiet-${crypto.randomUUID()}.md` },
      lifecycle,
      liveness,
    );
    const forceSync = vi.spyOn(provider, 'forceSync');
    manageCollaborationProvider(provider, { forceSyncInterval: 10, connectedWhileHidden: true });
    await vi.advanceTimersByTimeAsync(0);
    lifecycle.setEnabled(true);
    lifecycle.setHidden(true);
    await vi.advanceTimersByTimeAsync(1);
    forceSync.mockClear();

    await vi.advanceTimersByTimeAsync(100);
    expect(forceSync).not.toHaveBeenCalled();
    expect(provider.configuration.websocketProvider.shouldConnect).toBe(true);

    lifecycle.setHidden(false);
    await vi.advanceTimersByTimeAsync(35);
    expect(forceSync).toHaveBeenCalledTimes(3);
  });

  test('keeps force sync active while lifecycle suspension is disabled', async (context) => {
    const socket = await createSocketServer();
    const lifecycle = new CollaborationLifecycle();
    const provider = makeProvider(
      {
        url: socket.url,
        WebSocketPolyfill: WebSocket,
        name: `interval-${crypto.randomUUID()}.md`,
      },
      lifecycle,
    );
    await waitForFirstSync(context, provider);
    vi.useFakeTimers();
    const forceSync = vi.spyOn(provider, 'forceSync');
    const managed = manageCollaborationProvider(provider, { forceSyncInterval: 10 });

    vi.runAllTicks();
    vi.advanceTimersByTime(35);
    expect(forceSync).toHaveBeenCalledTimes(3);
    expect(managed.suspended).toBe(false);

    managed.dispose();
    vi.advanceTimersByTime(30);
    expect(forceSync).toHaveBeenCalledTimes(3);
  });

  test('respects document resume and force-sync eligibility on a shared connection', async (context) => {
    const socket = await createSocketServer();
    const lifecycle = new CollaborationLifecycle();
    const session = new CollaborationSession(socket.url, lifecycle, {
      websocket: {
        WebSocketPolyfill: WebSocket,
      },
    });
    const visible = session.createProvider({
      token: BROWSER_TOKEN,
      name: `visible-${crypto.randomUUID()}.md`,
    });
    const hidden = session.createProvider({
      token: BROWSER_TOKEN,
      name: `hidden-${crypto.randomUUID()}.md`,
    });
    providers.push(visible, hidden);
    visible.on('destroy', () => session.dispose());
    let canResume = true;
    let canForceSync = false;
    const visibleManaged = manageCollaborationProvider(visible);
    const hiddenManaged = manageCollaborationProvider(hidden, {
      canResume: () => canResume,
      canForceSync: () => canForceSync,
      forceSyncInterval: 10,
    });
    await waitForFirstSync(context, visible, hidden);
    const forceSync = vi.spyOn(hidden, 'forceSync');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(forceSync).not.toHaveBeenCalled();
    canResume = false;
    lifecycle.setEnabled(true);
    lifecycle.suspendNow();
    await waitFor(() => lifecycle.isSuspended);
    lifecycle.resume();
    await waitFor(() => visible.isSynced);
    expect(visibleManaged.suspended).toBe(false);
    expect(hiddenManaged.suspended).toBe(true);
    expect(hidden.isAttached).toBe(false);
    const physicalSocket = session.websocket.webSocket;
    canResume = true;
    hiddenManaged.resume();
    await waitFor(() => hidden.isSynced);
    expect(session.websocket.webSocket).toBe(physicalSocket);
    canForceSync = true;
    await waitFor(() => forceSync.mock.calls.length > 0);
    hiddenManaged.suspend();
    expect(visible.isAttached).toBe(true);
    expect(session.websocket.webSocket).toBe(physicalSocket);
    expect(session.websocket.shouldConnect).toBe(true);
  });

  test('drains one subscription while the lifecycle and its siblings stay suspended', async (context) => {
    const socket = await createSocketServer();
    const lifecycle = new CollaborationLifecycle();
    const session = new CollaborationSession(socket.url, lifecycle, {
      websocket: {
        WebSocketPolyfill: WebSocket,
      },
    });
    const dirty = session.createProvider({
      token: BROWSER_TOKEN,
      name: `dirty-${crypto.randomUUID()}.md`,
    });
    const idle = session.createProvider({
      token: BROWSER_TOKEN,
      name: `idle-${crypto.randomUUID()}.md`,
    });
    providers.push(dirty, idle);
    dirty.on('destroy', () => session.dispose());
    const dirtyManaged = manageCollaborationProvider(dirty);
    const idleManaged = manageCollaborationProvider(idle);
    await waitForFirstSync(context, dirty, idle);
    lifecycle.setEnabled(true);
    lifecycle.suspendNow();
    await waitFor(() => lifecycle.isSuspended);
    dirty.document.getText('content').insert(0, 'background edit');
    dirtyManaged.resume();
    await waitFor(() => dirty.isSynced && dirty.unsyncedChanges === 0);
    expect(lifecycle.isSuspended).toBe(true);
    expect(idleManaged.suspended).toBe(true);
    expect(idle.isAttached).toBe(false);
    dirtyManaged.suspend();
    expect(session.websocket.shouldConnect).toBe(false);
    lifecycle.resume();
    await waitFor(() => dirty.isSynced && idle.isSynced);
    expect(dirty.document.getText('content').toString()).toBe('background edit');
  });

  test('unregisters and clears the managed interval when the caller destroys the provider', () => {
    vi.useFakeTimers();
    const lifecycle = new CollaborationLifecycle();
    const provider = makeProvider(
      {
        url: 'ws://127.0.0.1:1',
        name: `destroy-${crypto.randomUUID()}.md`,
      },
      lifecycle,
    );
    const forceSync = vi.spyOn(provider, 'forceSync');
    const managed = manageCollaborationProvider(provider, { forceSyncInterval: 10 });

    provider.destroy();
    vi.advanceTimersByTime(30);
    lifecycle.setEnabled(true);
    lifecycle.suspendNow();

    expect(forceSync).not.toHaveBeenCalled();
    expect(managed.suspended).toBe(false);
  });
});
