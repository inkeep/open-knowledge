import assert from 'node:assert/strict';
import {
  type HocuspocusProvider,
  MessageType,
  type onMessageParameters,
  WebSocketStatus,
} from '@hocuspocus/provider';
import { Server, type ServerConfiguration } from '@hocuspocus/server';
import {
  CollaborationLiveness,
  LIVENESS_TICK_MS,
} from '@inkeep/openknowledge-core/collaboration-liveness';
import { SYSTEM_DOC_NAME } from '@inkeep/openknowledge-core/constants/cc1';
import type { AwarenessUser } from '@inkeep/openknowledge-core/types/awareness';
import { createDecoder, readVarString, readVarUint } from 'lib0/decoding';
import { expect, onTestFinished, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import { Awareness, applyAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import {
  type AuthenticatedAwarenessIdentity,
  stampHumanAwarenessStates,
} from '../../../server/src/presence-awareness';
import { WorkerIntervalTicker } from '../editor/interval-ticker';
import { CollaborationLifecycle } from './collaboration-lifecycle';
import { CollaborationSession } from './collaboration-session';
import { createCollaborationProvider } from './managed-collaboration-provider';
import { noteServerLost } from './server-reachability';

function presenceFrom(receiver: HocuspocusProvider, peer: HocuspocusProvider): unknown {
  assert(receiver.awareness, 'the system provider has awareness enabled');
  return receiver.awareness.getStates().get(peer.document.clientID);
}

function createNodeServer<Context>(configuration: Partial<ServerConfiguration<Context>>) {
  assert.equal(process.versions.bun, undefined);
  const bunShim = Object.getOwnPropertyDescriptor(globalThis, 'Bun');
  Reflect.deleteProperty(globalThis, 'Bun');
  try {
    return new Server(configuration);
  } finally {
    if (bunShim) Object.defineProperty(globalThis, 'Bun', bunShim);
  }
}

async function startPresenceFixture() {
  onTestFinished(noteServerLost);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });

  const identities = new Map<string, AuthenticatedAwarenessIdentity>();
  const server = createNodeServer<AuthenticatedAwarenessIdentity>({
    address: '127.0.0.1',
    port: 0,
    quiet: true,
    stopOnSignals: false,
    async onAuthenticate({ token }) {
      const identity = identities.get(token);
      assert(identity, 'the participant is registered in the presence fixture');
      return identity;
    },
    async beforeHandleAwareness({ states, context }) {
      if (context) stampHumanAwarenessStates(states, context);
    },
  });
  onTestFinished(() => server.destroy());
  await server.listen();

  const liveness = new CollaborationLiveness(new WorkerIntervalTicker(LIVENESS_TICK_MS));
  function join(name: string, currentDoc: string, onMessage?: (data: onMessageParameters) => void) {
    const token = crypto.randomUUID();
    const user: AwarenessUser = { type: 'human', name, color: '#555555', tabId: `tab-${name}` };
    identities.set(token, { principalId: name, displayName: name, tabSessionId: user.tabId });
    const session = new CollaborationSession(server.webSocketURL, new CollaborationLifecycle(), {
      websocket: { WebSocketPolyfill: WebSocket },
      liveness,
    });
    onTestFinished(() => session.dispose());
    const document = new Y.Doc();
    onTestFinished(() => document.destroy());
    const provider = createCollaborationProvider(
      { name: SYSTEM_DOC_NAME, token, document, ...(onMessage === undefined ? {} : { onMessage }) },
      session,
    );
    onTestFinished(() => provider.destroy());
    assert(provider.awareness, 'the system provider has awareness enabled');
    provider.awareness.setLocalState({ user, humanPresence: { user, currentDoc } });
    return { provider, websocket: session.websocket };
  }

  return join;
}

test('restores current peers when the presence viewer reconnects', async () => {
  const join = await startPresenceFixture();
  const receivedClocks = new Map<number, number>();
  const viewer = join('Viewer', 'notes/viewer.md', ({ message }) => {
    message.readVarString();
    if (message.readVarUint() !== MessageType.Awareness) return;
    const update = createDecoder(message.readVarUint8Array());
    for (let remaining = readVarUint(update); remaining > 0; remaining -= 1) {
      const clientId = readVarUint(update);
      const clock = readVarUint(update);
      if (readVarString(update) !== 'null') receivedClocks.set(clientId, clock);
    }
  });
  const staying = join('Ari', 'notes/peers.md');
  const departing = join('Bo', 'notes/peers.md');
  const stayingPresence = {
    humanPresence: { user: { name: 'Ari' }, currentDoc: 'notes/peers.md' },
  };
  const departingPresence = {
    humanPresence: { user: { name: 'Bo' }, currentDoc: 'notes/peers.md' },
  };
  await expect
    .poll(() => presenceFrom(viewer.provider, staying.provider))
    .toMatchObject(stayingPresence);
  await expect
    .poll(() => presenceFrom(viewer.provider, departing.provider))
    .toMatchObject(departingPresence);
  await expect
    .poll(() => presenceFrom(staying.provider, departing.provider))
    .toMatchObject(departingPresence);
  const stayingId = staying.provider.document.clientID;
  const before = receivedClocks.get(stayingId);
  expect(before, 'the viewer received the staying peer before disconnecting').toBeTypeOf('number');

  viewer.websocket.disconnect();
  await expect.poll(() => viewer.websocket.status).toBe(WebSocketStatus.Disconnected);
  departing.websocket.disconnect();
  await expect.poll(() => presenceFrom(staying.provider, departing.provider)).toBeUndefined();
  receivedClocks.clear();

  await viewer.websocket.connect();
  await expect.poll(() => viewer.provider.isSynced).toBe(true);
  await expect
    .poll(() => receivedClocks.get(stayingId), 'the new connection received the unchanged peer')
    .toBe(before);

  expect(presenceFrom(viewer.provider, departing.provider)).toBeUndefined();
  expect(presenceFrom(viewer.provider, staying.provider)).toMatchObject(stayingPresence);
});

test('keeps superseded and departed presence absent after the viewer disconnects', async () => {
  const join = await startPresenceFixture();
  const delivered: Uint8Array[] = [];
  const viewer = join('Viewer', 'notes/viewer.md', ({ message }) => {
    message.readVarString();
    if (message.readVarUint() === MessageType.Awareness)
      delivered.push(message.readVarUint8Array());
  });
  const moving = join('Ari', 'notes/first.md');
  const departing = join('Bo', 'notes/second.md');
  await expect
    .poll(() => presenceFrom(viewer.provider, moving.provider))
    .toMatchObject({ humanPresence: { currentDoc: 'notes/first.md' } });
  await expect
    .poll(() => presenceFrom(viewer.provider, departing.provider))
    .toMatchObject({ humanPresence: { currentDoc: 'notes/second.md' } });
  const previous = delivered.splice(0);
  const freshDocument = new Y.Doc();
  onTestFinished(() => freshDocument.destroy());
  const fresh = new Awareness(freshDocument);
  for (const update of previous) applyAwarenessUpdate(fresh, update, viewer.provider);
  expect(fresh.getStates().get(moving.provider.document.clientID)).toMatchObject({
    humanPresence: { currentDoc: 'notes/first.md' },
  });
  expect(fresh.getStates().get(departing.provider.document.clientID)).toMatchObject({
    humanPresence: { currentDoc: 'notes/second.md' },
  });

  const user = moving.provider.awareness?.getLocalState()?.user;
  assert(user);
  moving.provider.setAwarenessField('humanPresence', { user, currentDoc: 'notes/third.md' });
  await expect
    .poll(() => presenceFrom(viewer.provider, moving.provider))
    .toMatchObject({ humanPresence: { currentDoc: 'notes/third.md' } });
  departing.websocket.disconnect();
  await expect.poll(() => presenceFrom(viewer.provider, departing.provider)).toBeUndefined();

  viewer.websocket.disconnect();
  await expect.poll(() => viewer.websocket.status).toBe(WebSocketStatus.Disconnected);
  const receiver = viewer.provider.awareness;
  assert(receiver);
  expect(presenceFrom(viewer.provider, moving.provider)).toBeUndefined();
  for (const update of previous) applyAwarenessUpdate(receiver, update, viewer.provider);
  expect([
    presenceFrom(viewer.provider, moving.provider),
    presenceFrom(viewer.provider, departing.provider),
  ]).toEqual([undefined, undefined]);
});
