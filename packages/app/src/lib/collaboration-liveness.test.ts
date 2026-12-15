import type { HocuspocusProvider } from '@hocuspocus/provider';
import {
  CollaborationLiveness,
  LIVENESS_IDLE_MS,
  LIVENESS_TICK_MS,
} from '@inkeep/openknowledge-core/collaboration-liveness';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { Awareness, applyAwarenessUpdate, encodeAwarenessUpdate } from 'y-protocols/awareness';
import * as Y from 'yjs';
import { CollaborationLifecycle } from './collaboration-lifecycle';
import { CollaborationSession } from './collaboration-session';
import {
  AWARENESS_FRAME,
  fakeCollabSockets,
  tracedSocketUrl,
} from './fake-collab-socket.test-helper';
import { createCollaborationProvider } from './managed-collaboration-provider';

const TRACED_TAB_SOCKET_URL = tracedSocketUrl('wss://cloud.test/projects/p/collab');

class ManualTicker {
  starts = 0;
  stops = 0;
  private onTick: (() => void) | null = null;
  start(onTick: () => void): void {
    this.starts += 1;
    this.onTick = onTick;
  }
  stop(): void {
    this.stops += 1;
    this.onTick = null;
  }
  get running(): boolean {
    return this.onTick !== null;
  }
  fire(): void {
    this.onTick?.();
  }
}

vi.hoisted(() => {
  vi.useFakeTimers();
});

const providers: HocuspocusProvider[] = [];

afterEach(() => {
  for (const provider of providers.splice(0)) provider.destroy();
});

function sessionProvider(
  url: string,
  name: string,
  Socket: unknown,
  liveness: CollaborationLiveness,
): HocuspocusProvider {
  const session = new CollaborationSession(url, new CollaborationLifecycle(), {
    websocket: { WebSocketPolyfill: Socket },
    liveness,
  });
  const provider = createCollaborationProvider({ url, name }, session);
  provider.on('destroy', () => session.dispose());
  providers.push(provider);
  return provider;
}

async function connectedProvider(liveness: CollaborationLiveness, name = 'liveness-doc') {
  const { Socket, latest } = fakeCollabSockets();
  const provider = sessionProvider('wss://cloud.test/projects/p/collab', name, Socket, liveness);
  await vi.waitFor(() => latest());
  const socket = latest();
  socket.open();
  await vi.waitFor(() => expect(provider.isAuthenticated || socket.sent.length >= 2).toBe(true));
  socket.receive('1');
  return { provider, socket };
}

function idleFor(ms: number, ticker: ManualTicker): void {
  for (let elapsed = 0; elapsed < ms; elapsed += LIVENESS_TICK_MS) {
    vi.advanceTimersByTime(LIVENESS_TICK_MS);
    ticker.fire();
  }
}

function enabledLiveness() {
  const ticker = new ManualTicker();
  const liveness = new CollaborationLiveness(ticker);
  liveness.setMode('ping');
  return { ticker, liveness };
}

function remoteHuman(state: Record<string, unknown>): Uint8Array {
  const peer = new Awareness(new Y.Doc());
  peer.setLocalState(state);
  const update = encodeAwarenessUpdate(peer, [peer.clientID]);
  peer.destroy();
  return update;
}

describe('collaboration liveness pings', () => {
  test('pings an open socket only once it has heard nothing for the idle window', async () => {
    const { ticker, liveness } = enabledLiveness();
    const { socket } = await connectedProvider(liveness);
    const before = socket.sent.length;

    vi.advanceTimersByTime(LIVENESS_IDLE_MS - 1);
    ticker.fire();
    expect(socket.sent.slice(before)).toEqual([]);

    vi.advanceTimersByTime(1);
    ticker.fire();
    expect(socket.sent.slice(before)).toEqual(['ok-ping']);

    socket.receive('1');
    vi.advanceTimersByTime(LIVENESS_TICK_MS);
    ticker.fire();
    expect(socket.sent.slice(before)).toEqual(['ok-ping']);
  });

  test('answered pings keep a quiet socket open past the provider timeout', async () => {
    const { ticker, liveness } = enabledLiveness();
    const { provider, socket } = await connectedProvider(liveness);
    socket.answerPings = true;
    const closes: unknown[] = [];
    provider.configuration.websocketProvider.on('close', (event: unknown) => closes.push(event));

    idleFor(120_000, ticker);

    expect(closes).toEqual([]);
    expect(socket.readyState).toBe(1);
    expect(provider.configuration.websocketProvider.status).toBe('connected');
    expect(socket.sentKinds().filter((kind) => kind === 'text:ok-ping').length).toBe(
      120_000 / LIVENESS_IDLE_MS,
    );
  });

  test('the same quiet socket is closed by the provider timeout without the capability', async () => {
    const ticker = new ManualTicker();
    const liveness = new CollaborationLiveness(ticker);
    const { provider, socket } = await connectedProvider(liveness);
    socket.answerPings = true;
    const closes: unknown[] = [];
    provider.configuration.websocketProvider.on('close', (event: unknown) => closes.push(event));

    idleFor(60_000, ticker);

    expect(ticker.starts).toBe(0);
    expect(socket.sentKinds()).not.toContain('text:ok-ping');
    expect(closes.length).toBeGreaterThan(0);
  });

  test('never pings a socket that is still connecting or has not heard from the server', async () => {
    const { ticker, liveness } = enabledLiveness();
    const { Socket, latest } = fakeCollabSockets();
    sessionProvider('wss://cloud.test/collab', 'pending', Socket, liveness);
    await vi.waitFor(() => latest());
    const socket = latest();

    idleFor(LIVENESS_IDLE_MS * 2, ticker);
    expect(socket.sent).toEqual([]);

    socket.open();
    idleFor(LIVENESS_IDLE_MS, ticker);
    expect(socket.sentKinds()).not.toContain('text:ok-ping');
  });

  test('runs its ticker only while the capability is on and a provider is tracked', async () => {
    const ticker = new ManualTicker();
    const liveness = new CollaborationLiveness(ticker);
    const { provider } = await connectedProvider(liveness);
    expect(ticker.running).toBe(false);

    liveness.setMode('ping');
    expect(ticker.running).toBe(true);

    providers.splice(providers.indexOf(provider), 1);
    provider.destroy();
    expect(ticker.running).toBe(false);
  });

  test('turns itself off for the page when a pinged socket is closed as an unknown frame', async () => {
    const ticker = new ManualTicker();
    const refusals: number[] = [];
    const liveness = new CollaborationLiveness(ticker, {
      onUnansweredPing: () => refusals.push(1),
    });
    liveness.setMode('ping');
    const { socket } = await connectedProvider(liveness);

    idleFor(LIVENESS_IDLE_MS, ticker);
    expect(socket.sentKinds()).toContain('text:ok-ping');
    socket.closeFromServer(1009, 'OK Cloud message limit exceeded');

    expect(liveness.enabled).toBe(false);
    expect(refusals).toEqual([1]);
    liveness.setMode('ping');
    expect(liveness.enabled).toBe(false);
  });

  test('stays on when the socket that closes with 1009 had answered its ping', async () => {
    const { ticker, liveness } = enabledLiveness();
    const { socket } = await connectedProvider(liveness);
    socket.answerPings = true;

    idleFor(LIVENESS_IDLE_MS, ticker);
    socket.closeFromServer(1009, 'OK Cloud message limit exceeded');

    expect(liveness.enabled).toBe(true);
  });
});

describe('collaboration liveness awareness', () => {
  test('a lone local state is not renewed, so an idle socket carries only pings', async () => {
    const { ticker, liveness } = enabledLiveness();
    const { provider, socket } = await connectedProvider(liveness);
    socket.answerPings = true;
    provider.awareness?.setLocalState({ user: { name: 'Ada' } });
    const before = socket.sent.length;

    idleFor(120_000, ticker);

    expect(
      socket
        .sentKinds()
        .slice(before)
        .filter((kind) => kind !== 'text:ok-ping'),
    ).toEqual([]);
  });

  test('another human on the document restores renewals and is answered at once', async () => {
    const { ticker, liveness } = enabledLiveness();
    const { provider, socket } = await connectedProvider(liveness);
    socket.answerPings = true;
    const awareness = provider.awareness;
    if (!awareness) throw new Error('expected awareness');
    awareness.setLocalState({ user: { name: 'Ada' } });
    idleFor(30_000, ticker);
    const beforePeer = socket.sent.length;

    applyAwarenessUpdate(awareness, remoteHuman({ user: { name: 'Grace' } }), provider);

    expect(socket.sentKinds().slice(beforePeer)).toEqual([AWARENESS_FRAME]);
    const afterAnnounce = socket.sent.length;
    idleFor(20_000, ticker);
    expect(socket.sentKinds().slice(afterAnnounce)).toContain(AWARENESS_FRAME);
  });

  test('a person renews and answers at once while someone watches the document without a name', async () => {
    const { ticker, liveness } = enabledLiveness();
    const { provider, socket } = await connectedProvider(liveness);
    socket.answerPings = true;
    const awareness = provider.awareness;
    if (!awareness) throw new Error('expected awareness');
    awareness.setLocalState({ user: { name: 'Ada' } });
    idleFor(30_000, ticker);
    const beforeWatcher = socket.sent.length;

    applyAwarenessUpdate(awareness, remoteHuman({ watching: true }), provider);

    expect(socket.sentKinds().slice(beforeWatcher)).toEqual([AWARENESS_FRAME]);
    const afterAnnounce = socket.sent.length;
    idleFor(20_000, ticker);
    expect(socket.sentKinds().slice(afterAnnounce)).toContain(AWARENESS_FRAME);
  });

  test('someone watching the document without a name answers a person who joins and renews while they stay', async () => {
    const { ticker, liveness } = enabledLiveness();
    const { provider, socket } = await connectedProvider(liveness);
    socket.answerPings = true;
    const awareness = provider.awareness;
    if (!awareness) throw new Error('expected awareness');
    awareness.setLocalState({ watching: true });
    idleFor(30_000, ticker);
    const beforePerson = socket.sent.length;

    applyAwarenessUpdate(awareness, remoteHuman({ user: { name: 'Grace' } }), provider);

    expect(socket.sentKinds().slice(beforePerson)).toEqual([AWARENESS_FRAME]);
    const afterAnnounce = socket.sent.length;
    idleFor(20_000, ticker);
    expect(socket.sentKinds().slice(afterAnnounce)).toContain(AWARENESS_FRAME);
  });

  test('a watcher does not renew for another watcher', async () => {
    const { ticker, liveness } = enabledLiveness();
    const { provider, socket } = await connectedProvider(liveness);
    socket.answerPings = true;
    const awareness = provider.awareness;
    if (!awareness) throw new Error('expected awareness');
    awareness.setLocalState({ watching: true });
    const before = socket.sent.length;

    applyAwarenessUpdate(awareness, remoteHuman({ watching: true }), provider);
    idleFor(25_000, ticker);

    expect(
      socket
        .sentKinds()
        .slice(before)
        .filter((kind) => kind !== 'text:ok-ping'),
    ).toEqual([]);
  });

  test('a server state without a user is not a peer', async () => {
    const { ticker, liveness } = enabledLiveness();
    const { provider, socket } = await connectedProvider(liveness, '__system__');
    socket.answerPings = true;
    const awareness = provider.awareness;
    if (!awareness) throw new Error('expected awareness');
    awareness.setLocalState({ user: { name: 'Ada' }, humanPresence: { currentDoc: 'a' } });
    const before = socket.sent.length;

    applyAwarenessUpdate(awareness, remoteHuman({ agentPresence: { agent: {} } }), provider);
    idleFor(25_000, ticker);

    expect(
      socket
        .sentKinds()
        .slice(before)
        .filter((kind) => kind !== 'text:ok-ping'),
    ).toEqual([]);
  });

  test('without the capability a lone state renews and a new peer gets no extra announcement', async () => {
    const ticker = new ManualTicker();
    const liveness = new CollaborationLiveness(ticker);
    const { provider, socket } = await connectedProvider(liveness);
    const awareness = provider.awareness;
    if (!awareness) throw new Error('expected awareness');
    awareness.setLocalState({ user: { name: 'Ada' } });
    const beforePeer = socket.sent.length;

    applyAwarenessUpdate(awareness, remoteHuman({ user: { name: 'Grace' } }), provider);
    expect(socket.sent.length).toBe(beforePeer);

    vi.advanceTimersByTime(20_000);
    expect(socket.sentKinds().slice(beforePeer)).toContain(AWARENESS_FRAME);
  });
});

describe('collaboration provider creation', () => {
  test('with the capability a provider shares the untagged tab socket and publishes no state', async () => {
    const { liveness } = enabledLiveness();
    const { provider, socket } = await connectedProvider(liveness, 'notes/a b+c.md');

    expect(socket.url).toMatch(TRACED_TAB_SOCKET_URL);
    expect(provider.awareness?.getLocalState()).toBeNull();
    expect(socket.sentKinds()).not.toContain(AWARENESS_FRAME);
  });

  test('without the capability the URL and the default awareness state are untouched', async () => {
    const liveness = new CollaborationLiveness(new ManualTicker());
    const { provider, socket } = await connectedProvider(liveness, 'notes/a.md');

    expect(socket.url).toMatch(TRACED_TAB_SOCKET_URL);
    expect(provider.awareness?.getLocalState()).toEqual({});
    expect(socket.sentKinds()).toContain(AWARENESS_FRAME);
  });
});
