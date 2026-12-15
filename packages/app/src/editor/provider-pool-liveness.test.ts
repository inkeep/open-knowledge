import { CollaborationLiveness } from '@inkeep/openknowledge-core/collaboration-liveness';
import { afterEach, expect, test, vi } from 'vitest';
import {
  AWARENESS_FRAME,
  fakeCollabSockets,
  SYNC_FRAME,
  tracedSocketUrl,
} from '../lib/fake-collab-socket.test-helper';
import { ProviderPool } from './provider-pool.test-helper';

const TRACED_TAB_SOCKET_URL = tracedSocketUrl('wss://cloud.test/projects/p/collab');

let pool: ProviderPool | undefined;

afterEach(() => {
  pool?.dispose();
  pool = undefined;
  vi.unstubAllGlobals();
});

function cadence(enabled: boolean): CollaborationLiveness {
  const liveness = new CollaborationLiveness({ start: () => {}, stop: () => {} });
  if (enabled) liveness.setMode('ping');
  return liveness;
}

async function prewarm(liveness: CollaborationLiveness) {
  const { Socket, latest } = fakeCollabSockets();
  vi.stubGlobal('WebSocket', Socket);
  pool = new ProviderPool(3, 'wss://cloud.test/projects/p/collab', { liveness });
  const entry = pool.prewarm('specs/hovered.md');
  if (entry === null) throw new Error('expected a prewarmed entry');
  await vi.waitFor(() => latest());
  const socket = latest();
  socket.open();
  await vi.waitFor(() => expect(socket.sentKinds()).toContain(SYNC_FRAME));
  return { entry, socket };
}

test('a hovered document opened under the hibernation cadence shares the untagged tab socket and publishes no presence', async () => {
  const { entry, socket } = await prewarm(cadence(true));

  expect(socket.url).toMatch(TRACED_TAB_SOCKET_URL);
  expect(entry.provider.awareness?.getLocalState()).toBeNull();
  expect(socket.sentKinds()).not.toContain(AWARENESS_FRAME);
});

test('a hovered document opened without the capability keeps the default presence and URL', async () => {
  const { entry, socket } = await prewarm(cadence(false));

  expect(socket.url).toMatch(TRACED_TAB_SOCKET_URL);
  expect(entry.provider.awareness?.getLocalState()).toEqual({});
  expect(socket.sentKinds()).toContain(AWARENESS_FRAME);
});
