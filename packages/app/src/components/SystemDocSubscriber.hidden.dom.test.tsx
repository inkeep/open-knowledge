import type { HocuspocusProvider } from '@hocuspocus/provider';
import { CollaborationLiveness } from '@inkeep/openknowledge-core/collaboration-liveness';
import { cleanup, render } from '@testing-library/react';
import * as decoding from 'lib0/decoding';
import * as encoding from 'lib0/encoding';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import * as syncProtocol from 'y-protocols/sync';
import * as Y from 'yjs';
import type { CollaborationSession as Session } from '@/lib/collaboration-session';
import {
  AWARENESS_FRAME,
  type FakeCollabSocket,
  fakeCollabSockets,
} from '@/lib/fake-collab-socket.test-helper';

const COLLAB_URL = 'wss://cloud.test/projects/p/collab';
const HIDDEN_GRACE_MS = 60_000;
const OPEN = 1;
const CLOSED = 3;
const PRESENCE = { user: { name: 'Ada' }, humanPresence: { currentDoc: 'notes/open.md' } };

let liveness: CollaborationLiveness;
let session: Session | null = null;
let idleFor = 0;
let systemProvider: HocuspocusProvider | null = null;

vi.doMock('@/lib/collaboration-liveness-runtime', () => ({
  getCollaborationLiveness: () => liveness,
}));
vi.doMock('@/lib/brain-capabilities', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-capabilities')>()),
  getBrowserBrainPrincipal: () => null,
  getControlPlane: () => ({ kind: 'cloud', links: null }),
}));
vi.doMock('@/editor/DocumentContext', () => ({
  useDocumentContext: () => ({
    collabUrl: COLLAB_URL,
    collaborationSession: session,
    setSystemProvider: (provider: HocuspocusProvider | null) => {
      systemProvider = provider;
    },
    updateServerInstanceId: () => {},
    observeDiskAck: () => {},
    refreshServerInfo: async () => {},
  }),
}));
vi.doMock('@/lib/documents-events', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/documents-events')>()),
  emitDocumentsChanged: () => {},
}));

const { SystemDocSubscriber } = await import('./SystemDocSubscriber');
const { ProviderPool } = await import('@/editor/provider-pool.test-helper');
const { CollaborationSession } = await import('@/lib/collaboration-session');
const { acquireLiveDocProvider, disposeLiveDocPool } = await import(
  '@/editor/components/live-doc-pool'
);
const { __resetCollaborationLifecycleForTests, getCollaborationLifecycle } = await import(
  '@/lib/collaboration-lifecycle'
);
const { captureLiveMark, systemChannelState } = await import('@/lib/system-channel-liveness');

let pool: InstanceType<typeof ProviderPool> | undefined;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  __resetCollaborationLifecycleForTests();
  idleFor = 0;
  liveness = new CollaborationLiveness(
    { start: () => {}, stop: () => {} },
    { now: () => Date.now() + idleFor },
  );
});

afterEach(() => {
  cleanup();
  pool?.dispose();
  pool = undefined;
  disposeLiveDocPool();
  session?.dispose();
  session = null;
  systemProvider = null;
  getCollaborationLifecycle().setHidden(false);
  getCollaborationLifecycle().setEnabled(false);
  __resetCollaborationLifecycleForTests();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function socketOf(provider: HocuspocusProvider): FakeCollabSocket | null {
  return provider.configuration.websocketProvider.webSocket as unknown as FakeCollabSocket | null;
}

async function openSocket(provider: HocuspocusProvider): Promise<FakeCollabSocket> {
  await vi.waitFor(() => expect(socketOf(provider)).not.toBeNull());
  const socket = socketOf(provider) as FakeCollabSocket;
  socket.open();
  await vi.waitFor(() => expect(socket.sent.length).toBeGreaterThan(0));
  socket.receive('1');
  return socket;
}

function framesFor(socket: FakeCollabSocket, documentName: string, from = 0): string[] {
  return socket.sent.slice(from).flatMap((data) => {
    if (typeof data === 'string') return [`text:${data}`];
    if (!(data instanceof Uint8Array)) return [];
    const decoder = decoding.createDecoder(data);
    if (decoding.readVarString(decoder) !== documentName) return [];
    return [String(decoding.readVarUint(decoder))];
  });
}

function syncFromServer(provider: HocuspocusProvider, socket: FakeCollabSocket): void {
  const encoder = encoding.createEncoder();
  encoding.writeVarString(encoder, provider.effectiveName);
  encoding.writeVarUint(encoder, 0);
  syncProtocol.writeSyncStep2(encoder, new Y.Doc());
  socket.receive(encoding.toUint8Array(encoder));
}

async function openCloudTab(capability: boolean, presence: Record<string, unknown> | null) {
  if (capability) liveness.setMode('ping');
  const { Socket, sockets } = fakeCollabSockets();
  vi.stubGlobal('WebSocket', Socket);
  const lifecycle = getCollaborationLifecycle();
  lifecycle.setEnabled(true);
  session = new CollaborationSession(COLLAB_URL, lifecycle, { liveness });

  render(<SystemDocSubscriber />);
  if (systemProvider === null) throw new Error('expected the system provider');
  const system = systemProvider;
  pool = new ProviderPool(3, COLLAB_URL, { session, storage: null });
  const document = pool.open('notes/open.md');
  if (document === null) throw new Error('expected a pool entry');
  const embed = acquireLiveDocProvider('notes/embedded.md', session);
  if (!embed.ok) throw new Error('expected a live embed');

  const socket = await openSocket(system);
  await vi.waitFor(() => {
    expect(document.provider.isAttached).toBe(true);
    expect(embed.entry.provider.isAttached).toBe(true);
  });
  if (presence !== null) system.awareness?.setLocalState(presence);
  const sentBeforeHide = socket.sent.length;

  const hide = async () => {
    lifecycle.setHidden(true);
    await vi.advanceTimersByTimeAsync(HIDDEN_GRACE_MS);
    await vi.waitFor(() => expect(document.syncState).toBe('suspended'));
    await vi.waitFor(() => expect(embed.entry.suspended).toBe(true));
  };

  return {
    lifecycle,
    sockets,
    system,
    socket,
    document,
    embed: embed.entry,
    hide,
    systemFramesSinceHide: () => framesFor(socket, system.effectiveName, sentBeforeHide),
  };
}

test('a hidden tab under the liveness capability keeps the shared socket open for a silent __system__ while documents and embeds detach', async () => {
  const tab = await openCloudTab(true, PRESENCE);

  await tab.hide();

  expect(tab.document.provider.isAttached).toBe(false);
  expect(tab.embed.provider.isAttached).toBe(false);
  expect(tab.document.provider.configuration.websocketProvider).toBe(
    tab.system.configuration.websocketProvider,
  );

  expect(tab.sockets).toEqual([tab.socket]);
  expect(socketOf(tab.system)).toBe(tab.socket);
  expect(tab.socket.readyState).toBe(OPEN);
  expect(tab.system.isAttached).toBe(true);
  expect(tab.system.awareness?.getLocalState()).toBeNull();
  expect(tab.systemFramesSinceHide()).toEqual([AWARENESS_FRAME]);

  idleFor = 20_000;
  liveness.tick();
  expect(tab.systemFramesSinceHide()).toEqual([AWARENESS_FRAME, 'text:ok-ping']);
  expect(tab.socket.sentKinds().filter((kind) => kind === 'text:ok-ping')).toHaveLength(1);
});

test('returning to a hidden tab restores __system__ presence and reattaches documents and embeds on the socket it kept', async () => {
  const tab = await openCloudTab(true, PRESENCE);
  syncFromServer(tab.system, tab.socket);
  await vi.waitFor(() => expect(systemChannelState()).toBe('live'));
  const liveBeforeHide = captureLiveMark();
  await tab.hide();

  tab.lifecycle.setHidden(false);

  expect(systemChannelState()).toBe('live');
  expect(captureLiveMark()).toBe(liveBeforeHide);

  expect(tab.system.awareness?.getLocalState()).toEqual(PRESENCE);
  expect(socketOf(tab.system)).toBe(tab.socket);
  expect(tab.systemFramesSinceHide()).toEqual([AWARENESS_FRAME, AWARENESS_FRAME]);
  await vi.waitFor(() => {
    expect(tab.document.provider.isAttached).toBe(true);
    expect(tab.embed.provider.isAttached).toBe(true);
  });
  expect(tab.sockets).toEqual([tab.socket]);
});

test('without the capability a hidden tab detaches __system__ along with everything else', async () => {
  const tab = await openCloudTab(false, PRESENCE);
  syncFromServer(tab.system, tab.socket);
  await vi.waitFor(() => expect(systemChannelState()).toBe('live'));

  await tab.hide();

  expect(systemChannelState()).toBe('down');

  expect(tab.socket.readyState).toBe(CLOSED);
  expect(tab.system.isAttached).toBe(false);
  expect(tab.system.configuration.websocketProvider.shouldConnect).toBe(false);
  expect(tab.document.provider.isAttached).toBe(false);
  expect(tab.embed.provider.isAttached).toBe(false);

  tab.lifecycle.setHidden(false);
  const reopened = await openSocket(tab.system);
  expect(reopened).not.toBe(tab.socket);
  expect(tab.system.awareness?.getLocalState()).toEqual(PRESENCE);
});

test('a hidden __system__ falls back to detaching when the server refuses its ping, and stays detached', async () => {
  const tab = await openCloudTab(true, PRESENCE);
  await tab.hide();

  idleFor = 20_000;
  liveness.tick();
  tab.socket.closeFromServer(1009, 'Unsupported frame');

  expect(liveness.enabled).toBe(false);
  expect(tab.system.isAttached).toBe(false);
  expect(tab.system.configuration.websocketProvider.shouldConnect).toBe(false);

  await vi.advanceTimersByTimeAsync(30_000);
  for (const socket of tab.sockets) expect(socket.readyState).toBe(CLOSED);
  expect(tab.system.configuration.websocketProvider.shouldConnect).toBe(false);

  tab.lifecycle.setHidden(false);
  const reopened = await openSocket(tab.system);
  expect(reopened).not.toBe(tab.socket);
  expect(tab.system.isAttached).toBe(true);
  expect(tab.system.awareness?.getLocalState()).toEqual(PRESENCE);
});

test('a page freeze or hide while hidden detaches the __system__ socket it kept open', async () => {
  const tab = await openCloudTab(true, PRESENCE);
  await tab.hide();

  tab.lifecycle.suspendNow();

  expect(tab.socket.readyState).toBe(CLOSED);
  expect(tab.system.isAttached).toBe(false);
  expect(tab.system.configuration.websocketProvider.shouldConnect).toBe(false);
});

test('a hidden tab with no open document sends nothing on __system__ when it goes quiet', async () => {
  const tab = await openCloudTab(true, null);

  await tab.hide();

  expect(tab.socket.readyState).toBe(OPEN);
  expect(tab.systemFramesSinceHide()).toEqual([]);
});
