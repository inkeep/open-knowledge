import { type HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { applyCollaborationReconnectBackoff } from '@inkeep/openknowledge-core/collaboration-reconnect';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { CollaborationLifecycle } from './collaboration-lifecycle';
import { CollaborationSession } from './collaboration-session';
import { createCollaborationProvider } from './managed-collaboration-provider';

const CLOUD_PAGE = '/projects/9b89488d-c34f-438e-97d3-c661a3ab8ebc/all-hands';
const LOCAL_PAGE = '/';
const COLLAB_URL = 'wss://cloud.example/projects/9b89488d-c34f-438e-97d3-c661a3ab8ebc/collab';
const PING_FRAME = 9;

type Listener = (event: unknown) => void;

class FakeSocket {
  static readonly created: FakeSocket[] = [];
  readonly createdAt = Date.now();
  binaryType = 'blob';
  readyState = 0;
  private readonly listeners = new Map<string, Set<Listener>>();

  constructor(readonly url: string) {
    FakeSocket.created.push(this);
  }

  addEventListener(type: string, listener: Listener): void {
    const listeners = this.listeners.get(type) ?? new Set<Listener>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: Listener): void {
    this.listeners.get(type)?.delete(listener);
  }

  send(): void {}

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    queueMicrotask(() => this.dispatch('close', { code: 1000, reason: '' }));
  }

  accept(): void {
    this.readyState = 1;
    this.dispatch('open', {});
    this.dispatch('message', { data: new Uint8Array([PING_FRAME]).buffer });
  }

  drop(): void {
    this.readyState = 3;
    this.dispatch('close', { code: 1006, reason: '' });
  }

  private dispatch(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function latestSocket(): FakeSocket {
  const socket = FakeSocket.created.at(-1);
  if (socket === undefined) throw new Error('No socket was opened');
  return socket;
}

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state / 2 ** 32;
  };
}

const transports: HocuspocusProviderWebsocket[] = [];
const providers: HocuspocusProvider[] = [];
const sessions: CollaborationSession[] = [];

function connectedCloudTransport(): { transport: HocuspocusProviderWebsocket; socket: FakeSocket } {
  const transport = new HocuspocusProviderWebsocket({
    url: COLLAB_URL,
    WebSocketPolyfill: FakeSocket,
    autoConnect: false,
  });
  transports.push(transport);
  applyCollaborationReconnectBackoff(transport);
  void transport.connect();
  const socket = latestSocket();
  socket.accept();
  return { transport, socket };
}

async function advanceUntilNextSocket(): Promise<FakeSocket> {
  const before = FakeSocket.created.length;
  while (FakeSocket.created.length === before) await vi.advanceTimersToNextTimerAsync();
  return latestSocket();
}

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.created.length = 0;
  vi.stubGlobal('window', {
    location: { pathname: CLOUD_PAGE },
    dispatchEvent: () => true,
    CustomEvent: globalThis.CustomEvent,
  });
});

afterEach(() => {
  for (const provider of providers.splice(0)) provider.destroy();
  for (const session of sessions.splice(0)) session.dispose();
  for (const transport of transports.splice(0)) transport.destroy();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('cloud collaboration reconnects', () => {
  test.each([
    { random: 0, reconnectsAfterMs: 1_000 },
    { random: 0.5, reconnectsAfterMs: 5_000 },
    { random: 0.999, reconnectsAfterMs: 8_992 },
  ])(
    'with Math.random() at $random, a socket the server dropped reconnects after $reconnectsAfterMs ms',
    async ({ random, reconnectsAfterMs }) => {
      vi.spyOn(Math, 'random').mockReturnValue(random);
      const { socket } = connectedCloudTransport();
      const droppedAt = Date.now();

      socket.drop();
      await vi.advanceTimersByTimeAsync(reconnectsAfterMs - 1);
      expect(FakeSocket.created).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);

      expect(FakeSocket.created).toHaveLength(2);
      expect(latestSocket().createdAt - droppedAt).toBe(reconnectsAfterMs);
    },
  );

  test('a hundred sockets dropped together spread their reconnects over eight seconds', async () => {
    vi.spyOn(Math, 'random').mockImplementation(seededRandom(20261005));
    const dropped = Array.from({ length: 100 }, () => connectedCloudTransport().socket);
    const droppedAt = Date.now();

    for (const socket of dropped) socket.drop();
    await vi.advanceTimersByTimeAsync(9_000);

    const offsets = FakeSocket.created.slice(dropped.length).map((s) => s.createdAt - droppedAt);
    const perSecond = new Map<number, number>();
    for (const offset of offsets) {
      const second = Math.floor(offset / 1_000);
      perSecond.set(second, (perSecond.get(second) ?? 0) + 1);
    }
    expect(offsets).toHaveLength(100);
    expect(Math.min(...offsets)).toBeGreaterThanOrEqual(1_000);
    expect(Math.max(...offsets)).toBeLessThan(9_000);
    expect([...perSecond.keys()].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(Math.max(...perSecond.values())).toBeLessThanOrEqual(25);
  });

  test('failed reconnect attempts back off with full jitter capped at eight seconds', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999);
    connectedCloudTransport().socket.drop();
    let attempt = await advanceUntilNextSocket();

    const waits: number[] = [];
    for (let failures = 0; failures < 6; failures += 1) {
      const failedAt = Date.now();
      attempt.drop();
      attempt = await advanceUntilNextSocket();
      waits.push(attempt.createdAt - failedAt);
    }

    expect(waits).toEqual([999, 1_998, 3_996, 7_992, 7_992, 7_992]);
  });

  test('failed reconnect attempts may retry at once when the jitter draws zero', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    connectedCloudTransport().socket.drop();
    let attempt = await advanceUntilNextSocket();

    const waits: number[] = [];
    for (let failures = 0; failures < 3; failures += 1) {
      const failedAt = Date.now();
      attempt.drop();
      attempt = await advanceUntilNextSocket();
      waits.push(attempt.createdAt - failedAt);
    }

    expect(waits).toEqual([0, 0, 0]);
  });

  test('an intentional disconnect reconnects at once, and only a drop by the server waits', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    const { transport } = connectedCloudTransport();

    transport.disconnect();
    await vi.advanceTimersByTimeAsync(0);
    void transport.connect();
    expect(FakeSocket.created).toHaveLength(2);
    expect(latestSocket().createdAt).toBe(FakeSocket.created[0]?.createdAt);

    latestSocket().accept();
    const droppedAt = Date.now();
    latestSocket().drop();
    const reconnected = await advanceUntilNextSocket();

    expect(reconnected.createdAt - droppedAt).toBe(5_000);
  });

  test.each([
    { project: 'cloud', page: CLOUD_PAGE, reconnectsAfterMs: 5_000 },
    { project: 'local', page: LOCAL_PAGE, reconnectsAfterMs: 1_000 },
  ])(
    'a $project collaboration provider reconnects $reconnectsAfterMs ms after the server drops it',
    async ({ page, reconnectsAfterMs }) => {
      vi.stubGlobal('window', {
        location: { pathname: page },
        dispatchEvent: () => true,
        CustomEvent: globalThis.CustomEvent,
      });
      vi.spyOn(Math, 'random').mockReturnValue(0.5);
      const session = new CollaborationSession(COLLAB_URL, new CollaborationLifecycle(), {
        websocket: { WebSocketPolyfill: FakeSocket },
      });
      sessions.push(session);
      const provider = createCollaborationProvider(
        { url: COLLAB_URL, name: 'all-hands', document: new Y.Doc() },
        session,
      );
      providers.push(provider);
      await vi.advanceTimersByTimeAsync(0);
      latestSocket().accept();
      const droppedAt = Date.now();

      latestSocket().drop();
      const reconnected = await advanceUntilNextSocket();

      expect(reconnected.createdAt - droppedAt).toBe(reconnectsAfterMs);
    },
  );
});
