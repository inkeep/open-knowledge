import { WebSocketStatus } from '@hocuspocus/provider';
import {
  CLOUD_COLLABORATION_CONNECTION_EVENT,
  CLOUD_COLLABORATION_REFUSED_EVENT,
  COLLABORATION_REJECTION,
} from '@inkeep/openknowledge-core/cloud-request-headers';
import { CollaborationLiveness } from '@inkeep/openknowledge-core/collaboration-liveness';
import { SYSTEM_DOC_NAME } from '@inkeep/openknowledge-core/constants/cc1';
import * as encoding from 'lib0/encoding';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import { CollaborationLifecycle } from './collaboration-lifecycle';
import { CollaborationSession } from './collaboration-session';
import { noteServerLost, offlineWithoutServer } from './server-reachability';

const sessions: CollaborationSession[] = [];

test.each([
  ['string', false],
  ['function', false],
  ['missing', false],
  ['string', true],
  ['function', true],
  ['missing', true],
] as const)('local brain claims survive a %s token with identity=%s', async (kind, identified) => {
  const localBrainId = '6a180af0-2b4b-4a53-8c3e-ef94e501a212';
  const identity = { principalId: 'account-a', tabSessionId: 'tab-a' };
  const session = new CollaborationSession(
    'ws://localhost:1/collab',
    new CollaborationLifecycle(),
    {
      websocket: { WebSocketPolyfill: WebSocket },
      localBrainId,
      ...(identified ? { tabIdentity: identity } : {}),
    },
  );
  sessions.push(session);
  vi.spyOn(session.websocket, 'connect').mockResolvedValue();
  let lineage = 'first';
  const serialized = () =>
    JSON.stringify({ expectedBrainId: 'another-brain', expectedDocLineageEpoch: lineage });
  const provider = session.createProvider({
    name: 'claimed-page',
    ...(kind === 'missing' ? {} : { token: kind === 'string' ? serialized() : serialized }),
  });
  const expected = {
    expectedBrainId: localBrainId,
    ...(kind === 'missing' ? {} : { expectedDocLineageEpoch: 'first' }),
    ...(identified ? identity : {}),
  };
  await expect(provider.getToken().then(JSON.parse)).resolves.toEqual(expected);
  lineage = 'second';
  await expect(provider.getToken().then(JSON.parse)).resolves.toEqual({
    ...expected,
    ...(kind === 'function' ? { expectedDocLineageEpoch: 'second' } : {}),
  });
  provider.destroy();
});

test('a session without a brain or identity preserves its caller token', async () => {
  const { session, provider } = await fixture();
  expect(await provider.getToken()).toBeNull();
  const raw = '{ "credential": "token" }';
  const staticProvider = session.createProvider({ name: 'unchanged', token: raw });
  expect(await staticProvider.getToken()).toBe(raw);
  const dynamicProvider = session.createProvider({ name: 'unchanged-function', token: () => raw });
  expect(await dynamicProvider.getToken()).toBe(raw);
  staticProvider.destroy();
  dynamicProvider.destroy();
  provider.destroy();
});

test.each(['missing', 'static', 'sync', 'async'] as const)(
  'account-owned subscriptions retain %s token fields and always claim their original principal',
  async (kind) => {
    const identity = { principalId: 'account-a', tabSessionId: 'original-tab' };
    const session = new CollaborationSession(
      'ws://localhost:1/collab',
      new CollaborationLifecycle(),
      {
        websocket: {
          WebSocketPolyfill: WebSocket,
        },
        tabIdentity: identity,
      },
    );
    sessions.push(session);
    vi.spyOn(session.websocket, 'connect').mockResolvedValue();
    identity.principalId = 'account-b';
    const claim = {
      expectedServerInstanceId: 'server',
      expectedDocLineageEpoch: 'epoch',
      credential: 'credential',
      customField: 7,
    };
    const token = JSON.stringify(claim);
    const provider = session.createProvider({
      name: `claim-${kind}`,
      token:
        kind === 'missing'
          ? null
          : kind === 'static'
            ? token
            : kind === 'sync'
              ? () => token
              : async () => token,
    });
    await expect(provider.getToken().then(JSON.parse)).resolves.toEqual({
      ...(kind === 'missing' ? {} : claim),
      principalId: 'account-a',
      tabSessionId: 'original-tab',
    });
    provider.destroy();
  },
);

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  for (const session of sessions.splice(0)) {
    for (const provider of session.websocket.configuration.providerMap.values()) {
      provider.destroy();
    }
    session.dispose();
  }
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function fixture() {
  const session = new CollaborationSession(
    'ws://localhost:1/collab',
    new CollaborationLifecycle(),
    {
      websocket: {
        WebSocketPolyfill: WebSocket,
      },
    },
  );
  sessions.push(session);
  vi.spyOn(session.websocket, 'connect').mockResolvedValue();
  const provider = session.createProvider({ name: 'retry-document' });
  await Promise.resolve();
  expect(provider.isAttached).toBe(true);
  return { session, provider };
}

test('subscription policy gates initial and explicit attachment without discarding the document', async () => {
  const { session } = await fixture();
  let permitted = false;
  const onResume = vi.fn();
  const provider = session.createProvider({ name: 'cached-document' });
  session.manage(provider, { canResume: () => permitted, onResume });
  provider.document.getText('source').insert(0, 'retained locally');
  try {
    await Promise.resolve();
    expect(provider.isAttached).toBe(false);
    session.attach(provider);
    expect(provider.isAttached).toBe(false);
    permitted = true;
    session.resumeSubscription(provider);
    expect(provider.isAttached).toBe(true);
    session.suspendSubscription(provider);
    onResume.mockClear();
    permitted = false;
    session.attach(provider);
    expect(provider.isAttached).toBe(false);
    expect(session.isSubscriptionSuspended(provider)).toBe(true);
    expect(onResume).not.toHaveBeenCalled();
    expect(provider.document.getText('source').toString()).toBe('retained locally');
  } finally {
    provider.destroy();
  }
});

test.each(['content-document', SYSTEM_DOC_NAME])(
  'subscription telemetry counts actual attachment transitions for %s',
  async (documentPath) => {
    const session = new CollaborationSession(
      'ws://localhost:1/collab',
      new CollaborationLifecycle(),
      { websocket: { WebSocketPolyfill: WebSocket } },
    );
    sessions.push(session);
    vi.spyOn(session.websocket, 'connect').mockResolvedValue();
    const measure = vi.spyOn(performance, 'measure');
    const transitions = () =>
      measure.mock.calls
        .filter(([name]) => name === 'ok/collab/attach' || name === 'ok/collab/detach')
        .map(([name]) => name);
    const provider = session.createProvider({ name: documentPath });
    let permitted = false;
    const callbacks: string[] = [];
    session.manage(provider, {
      canResume: () => permitted,
      onSuspend: () => callbacks.push('suspend'),
      onResume: () => callbacks.push('resume'),
    });
    provider.document.getText('source').insert(0, 'retained without a connection');
    try {
      await Promise.resolve();
      session.suspendSubscription(provider);
      session.suspendSubscription(provider);
      session.detach(provider);
      session.detach(provider);
      session.attach(provider);
      expect(provider.isAttached).toBe(false);
      expect(session.isSubscriptionSuspended(provider)).toBe(true);
      expect(callbacks).toEqual(['suspend']);
      expect(transitions()).toEqual([]);

      permitted = true;
      session.resumeSubscription(provider);
      session.resumeSubscription(provider);
      session.attach(provider);
      expect(provider.isAttached).toBe(true);
      expect(transitions()).toEqual(['ok/collab/attach']);

      session.suspendSubscription(provider);
      session.suspendSubscription(provider);
      session.detach(provider);
      session.detach(provider);
      expect(provider.isAttached).toBe(false);
      expect(transitions()).toEqual(['ok/collab/attach', 'ok/collab/detach']);
      permitted = false;
      session.attach(provider);
      expect(session.isSubscriptionSuspended(provider)).toBe(true);
      expect(callbacks).toEqual(['suspend', 'resume', 'suspend']);
      expect(transitions()).toEqual(['ok/collab/attach', 'ok/collab/detach']);

      permitted = true;
      session.resumeSubscription(provider);
      expect(provider.isAttached).toBe(true);
      expect(callbacks).toEqual(['suspend', 'resume', 'suspend', 'resume']);
      expect(transitions()).toEqual(['ok/collab/attach', 'ok/collab/detach', 'ok/collab/attach']);
      expect(measure.mock.calls.filter(([name]) => name.startsWith('ok/cache/'))).toEqual([]);
      expect(provider.document.getText('source').toString()).toBe('retained without a connection');
    } finally {
      provider.destroy();
    }
  },
);

test('temporary rejection backs off, coalesces duplicate failures, and gives each retry a fresh address', async () => {
  const { session, provider } = await fixture();
  const peer = session.createProvider({ name: 'healthy-peer' });
  await Promise.resolve();
  const original = provider.effectiveName;
  provider.permissionDeniedHandler('temporarily-unavailable');
  provider.permissionDeniedHandler('temporarily-unavailable');
  session.suspendSubscription(peer);
  session.resumeSubscription(peer);
  await vi.advanceTimersByTimeAsync(100);
  expect(provider.effectiveName).toBe(original);
  await vi.advanceTimersByTimeAsync(150);
  const retried = provider.effectiveName;
  expect(retried).not.toBe(original);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(provider.effectiveName).toBe(retried);
  expect(peer.isAttached).toBe(true);
  expect(session.websocket.configuration.providerMap.size).toBe(2);
});

test.each(['detach', 'suspend', 'withdraw'] as const)(
  '%s cancels a pending subscription retry that would otherwise fire after re-activation',
  async (action) => {
    const { session, provider } = await fixture();
    provider.permissionDeniedHandler('temporarily-unavailable');
    if (action === 'detach') {
      session.detach(provider);
      session.attach(provider);
    }
    if (action === 'suspend') {
      session.suspendSubscription(provider);
      session.resumeSubscription(provider);
    }
    if (action === 'withdraw') {
      session.withdrawIdentity();
      session.restoreIdentity();
    }
    expect(provider.isAttached).toBe(true);
    const reactivated = provider.effectiveName;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(provider.isAttached).toBe(true);
    expect(provider.effectiveName).toBe(reactivated);
  },
);

test('a hidden tab retries its silenced subscription on the socket it holds', async () => {
  const lifecycle = new CollaborationLifecycle({ graceMs: 0 });
  const liveness = new CollaborationLiveness({ start: () => {}, stop: () => {} });
  liveness.setMode('ping');
  const session = new CollaborationSession('ws://localhost:1/collab', lifecycle, {
    websocket: { WebSocketPolyfill: WebSocket },
    liveness,
  });
  sessions.push(session);
  vi.spyOn(session.websocket, 'connect').mockResolvedValue();
  const system = session.createProvider({ name: '__system__' });
  session.manage(system, { connectedWhileHidden: true });
  const document = session.createProvider({ name: 'hidden-document' });
  await Promise.resolve();
  lifecycle.setEnabled(true);
  lifecycle.setHidden(true);
  await vi.advanceTimersByTimeAsync(0);
  expect(lifecycle.isSuspended).toBe(true);
  expect(system.isAttached).toBe(true);
  expect(document.isAttached).toBe(false);
  const disconnect = vi.spyOn(session.websocket, 'disconnect');
  const original = system.effectiveName;
  system.permissionDeniedHandler('temporarily-unavailable');
  await vi.advanceTimersByTimeAsync(300);
  expect(system.effectiveName).not.toBe(original);
  expect(system.isAttached).toBe(true);
  expect(document.isAttached).toBe(false);
  expect(disconnect).not.toHaveBeenCalled();
});

test.each(['destroy', 'dispose'] as const)(
  '%s cancels a pending subscription retry',
  async (action) => {
    const { session, provider } = await fixture();
    provider.permissionDeniedHandler('temporarily-unavailable');
    const address = provider.effectiveName;
    if (action === 'destroy') provider.destroy();
    if (action === 'dispose') session.dispose();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(provider.isAttached).toBe(false);
    expect(provider.effectiveName).toBe(address);
    if (action !== 'destroy') provider.destroy();
  },
);

test('temporary rejection keeps retrying at a bounded rate until recovery, slowing after ten quick retries', async () => {
  const { session, provider } = await fixture();
  const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
  for (let retry = 0; retry < 14; retry += 1) {
    const address = provider.effectiveName;
    provider.permissionDeniedHandler('temporarily-unavailable');
    if (retry >= 10) {
      await vi.advanceTimersByTimeAsync(14_999);
      expect(provider.effectiveName).toBe(address);
      await vi.advanceTimersByTimeAsync(15_001);
    } else if (retry >= 5) {
      await vi.advanceTimersByTimeAsync(2_499);
      expect(provider.effectiveName).toBe(address);
      await vi.advanceTimersByTimeAsync(2_501);
    } else {
      await vi.advanceTimersByTimeAsync(5_000);
    }
    expect(provider.effectiveName).not.toBe(address);
  }
  const slowed = warned.mock.calls.filter(
    ([message]) =>
      message === '[collaboration-session] subscription retry backoff reached slow cadence',
  );
  expect(slowed).toHaveLength(1);
  expect(slowed[0]?.[1]).toMatchObject({ document: 'retry-document' });
  provider.synced = true;
  const recovered = provider.effectiveName;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(provider.effectiveName).toBe(recovered);
  expect(provider.isSynced).toBe(true);
  session.detach(provider);
  session.attach(provider);
  const reopened = provider.effectiveName;
  provider.permissionDeniedHandler('temporarily-unavailable');
  await vi.advanceTimersByTimeAsync(250);
  expect(provider.effectiveName).not.toBe(reopened);
});

test('slow retries after the quick phase are jittered between 15 and 30 seconds', async () => {
  const { provider } = await fixture();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const random = vi.spyOn(Math, 'random');
  for (let retry = 0; retry < 10; retry += 1) {
    provider.permissionDeniedHandler('temporarily-unavailable');
    await vi.advanceTimersByTimeAsync(5_000);
  }
  for (const [value, delay] of [
    [0, 15_000],
    [1, 30_000],
  ] as const) {
    random.mockReturnValue(value);
    const address = provider.effectiveName;
    provider.permissionDeniedHandler('temporarily-unavailable');
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(provider.effectiveName).toBe(address);
    await vi.advanceTimersByTimeAsync(1);
    expect(provider.effectiveName).not.toBe(address);
  }
});

test('successful synchronization cancels the pending retry and the acknowledged state resets backoff', async () => {
  const { provider } = await fixture();
  provider.permissionDeniedHandler('temporarily-unavailable');
  await vi.advanceTimersByTimeAsync(250);
  provider.permissionDeniedHandler('temporarily-unavailable');
  const address = provider.effectiveName;
  provider.synced = true;
  await vi.advanceTimersByTimeAsync(5_000);
  expect(provider.effectiveName).toBe(address);
  provider.incrementUnsyncedChanges();
  provider.decrementUnsyncedChanges();
  provider.permissionDeniedHandler('temporarily-unavailable');
  await vi.advanceTimersByTimeAsync(250);
  expect(provider.effectiveName).not.toBe(address);
});

test('capacity refusal backs off, coalesces duplicate failures, and retries on a fresh address', async () => {
  const { provider } = await fixture();
  const original = provider.effectiveName;
  provider.permissionDeniedHandler(COLLABORATION_REJECTION.residentLimit);
  provider.permissionDeniedHandler(COLLABORATION_REJECTION.residentLimit);
  await vi.advanceTimersByTimeAsync(100);
  expect(provider.effectiveName).toBe(original);
  await vi.advanceTimersByTimeAsync(150);
  const retried = provider.effectiveName;
  expect(retried).not.toBe(original);
  expect(provider.isAttached).toBe(true);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(provider.effectiveName).toBe(retried);
});

test('a socket reopen during capacity backoff leaves the reopening attempt in place until another refusal queues a retry', async () => {
  const { session, provider } = await fixture();
  const queued: boolean[] = [];
  session.watchRefusalRetry(provider, (isQueued) => queued.push(isQueued));
  provider.permissionDeniedHandler(COLLABORATION_REJECTION.residentLimit);
  expect(queued.at(-1)).toBe(true);
  const reopening = provider.effectiveName;
  session.websocket.emit('open', new Event('open'));
  expect(queued.at(-1)).toBe(false);
  expect(session.retryRefusedSubscriptionNow(provider)).toBe(false);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(provider.effectiveName).toBe(reopening);
  expect(provider.isAttached).toBe(true);
  provider.permissionDeniedHandler(COLLABORATION_REJECTION.residentLimit);
  expect(queued.at(-1)).toBe(true);
  expect(session.retryRefusedSubscriptionNow(provider)).toBe(true);
  expect(provider.effectiveName).not.toBe(reopening);
  expect(provider.isAttached).toBe(true);
});

test('a retry asked for with none pending leaves the subscription where it is', async () => {
  const { session, provider } = await fixture();
  const address = provider.effectiveName;
  session.retryRefusedSubscriptionNow(provider);
  expect(provider.effectiveName).toBe(address);
  expect(provider.isAttached).toBe(true);
});

test('capacity refusals that follow the server sync reply keep backing off until the server acknowledges the edits', async () => {
  const { provider } = await fixture();
  vi.spyOn(Math, 'random').mockReturnValue(0);
  for (const delay of [125, 250, 500, 1_000]) {
    const address = provider.effectiveName;
    provider.synced = true;
    provider.permissionDeniedHandler(COLLABORATION_REJECTION.residentLimit);
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(provider.effectiveName).toBe(address);
    await vi.advanceTimersByTimeAsync(1);
    expect(provider.effectiveName).not.toBe(address);
  }
  provider.incrementUnsyncedChanges();
  provider.decrementUnsyncedChanges();
  const acknowledged = provider.effectiveName;
  provider.permissionDeniedHandler(COLLABORATION_REJECTION.residentLimit);
  await vi.advanceTimersByTimeAsync(125);
  expect(provider.effectiveName).not.toBe(acknowledged);
});

test.each(['permission-denied', 'principal_mismatch', 'doc-deleted'])(
  '%s never retries and cancels an earlier temporary retry',
  async (reason) => {
    const { provider } = await fixture();
    const address = provider.effectiveName;
    provider.permissionDeniedHandler(reason);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(provider.effectiveName).toBe(address);
    provider.permissionDeniedHandler('temporarily-unavailable');
    provider.permissionDeniedHandler(reason);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(provider.effectiveName).toBe(address);
  },
);

async function suspendedSession() {
  const lifecycle = new CollaborationLifecycle();
  const session = new CollaborationSession('ws://localhost:1/collab', lifecycle, {
    websocket: { WebSocketPolyfill: WebSocket },
  });
  sessions.push(session);
  vi.spyOn(session.websocket, 'connect').mockResolvedValue();
  const provider = session.createProvider({ name: 'resumed-document' });
  await Promise.resolve();
  expect(provider.isAttached).toBe(true);
  lifecycle.setEnabled(true);
  lifecycle.suspendNow();
  await vi.advanceTimersByTimeAsync(0);
  expect(session.suspended).toBe(true);
  session.websocket.status = WebSocketStatus.Connected;
  return { lifecycle, session, provider };
}

function finishPreviousSocket(session: CollaborationSession) {
  session.websocket.status = WebSocketStatus.Disconnected;
  session.websocket.emit('disconnect', { event: {} });
}

test('a subscription created while the session resumes attaches once the old socket closes', async () => {
  const { lifecycle, session } = await suspendedSession();
  lifecycle.resume();
  const late = session.createProvider({ name: 'opened-while-resuming' });
  const events: string[] = [];
  session.manage(late, {
    onSuspend: () => events.push('suspend'),
    onResume: () => events.push('resume'),
  });
  await Promise.resolve();
  finishPreviousSocket(session);
  expect(late.isAttached).toBe(true);
  expect(events).toEqual([]);
});

test('a subscription re-attached while the session resumes attaches once the old socket closes', async () => {
  const { lifecycle, session, provider } = await suspendedSession();
  const events: string[] = [];
  session.manage(provider, {
    onSuspend: () => events.push('suspend'),
    onResume: () => events.push('resume'),
  });
  session.detach(provider);
  lifecycle.resume();
  session.attach(provider);
  finishPreviousSocket(session);
  expect(provider.isAttached).toBe(true);
  expect(events).toEqual(['suspend', 'resume']);
});

test('a suspended subscription re-attached while identity is withdrawn attaches when identity returns', async () => {
  const { session, provider } = await fixture();
  const events: string[] = [];
  session.manage(provider, {
    onSuspend: () => events.push('suspend'),
    onResume: () => events.push('resume'),
  });
  session.suspendSubscription(provider);
  session.withdrawIdentity();
  session.attach(provider);
  session.resumeSubscription(provider);
  session.restoreIdentity();
  expect(provider.isAttached).toBe(true);
  expect(events).toEqual(['suspend', 'resume']);
});

test('a session says its socket is closed on purpose when it closes it to suspend or withdraw identity, and not once it resumes', async () => {
  const lifecycle = new CollaborationLifecycle();
  const session = new CollaborationSession('ws://localhost:1/collab', lifecycle, {
    websocket: { WebSocketPolyfill: WebSocket },
  });
  sessions.push(session);
  const atDisconnect: boolean[] = [];
  vi.spyOn(session.websocket, 'connect').mockResolvedValue();
  vi.spyOn(session.websocket, 'disconnect').mockImplementation(() => {
    atDisconnect.push(session.closedOnPurpose);
  });
  session.createProvider({ name: 'parked-document' });
  await Promise.resolve();
  expect(session.closedOnPurpose).toBe(false);
  lifecycle.setEnabled(true);
  lifecycle.suspendNow();
  await vi.advanceTimersByTimeAsync(0);
  expect(atDisconnect).toEqual([true]);

  lifecycle.resume();
  expect(session.closedOnPurpose).toBe(false);
  session.withdrawIdentity();

  expect(atDisconnect).toEqual([true, true]);
});

test('a vetoed hidden-tab suspension is retried and reports why it was deferred', async () => {
  const lifecycle = new CollaborationLifecycle();
  const session = new CollaborationSession('ws://localhost:1/collab', lifecycle, {
    websocket: { WebSocketPolyfill: WebSocket },
  });
  sessions.push(session);
  vi.spyOn(session.websocket, 'connect').mockResolvedValue();
  const warned = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const provider = session.createProvider({ name: 'pending-save' });
  let saved = false;
  session.manage(provider, { prepareSuspend: async () => saved });
  await Promise.resolve();
  lifecycle.setEnabled(true);
  lifecycle.suspendNow();
  await vi.advanceTimersByTimeAsync(0);
  expect(session.suspended).toBe(false);
  expect(warned).toHaveBeenCalledWith('[collaboration-session] suspension deferred', {
    session: session.id,
    reason: 'subscription-not-ready',
  });
  saved = true;
  await vi.advanceTimersByTimeAsync(30_000);
  expect(session.suspended).toBe(true);
  expect(provider.isAttached).toBe(false);
});

test('only capacity refusal publishes the original tab correlation without document content', async () => {
  const identity = { principalId: crypto.randomUUID(), tabSessionId: crypto.randomUUID() };
  const session = new CollaborationSession(
    'ws://localhost:1/collab',
    new CollaborationLifecycle(),
    {
      websocket: { WebSocketPolyfill: WebSocket },
      tabIdentity: identity,
    },
  );
  sessions.push(session);
  vi.spyOn(session.websocket, 'connect').mockResolvedValue();
  const provider = session.createProvider({ name: 'private-document-name' });
  const dispatchEvent = vi.fn();
  vi.stubGlobal('window', { dispatchEvent, CustomEvent });
  try {
    identity.tabSessionId = crypto.randomUUID();
    provider.permissionDeniedHandler('unauthorized');
    expect(dispatchEvent).not.toHaveBeenCalled();
    provider.permissionDeniedHandler(COLLABORATION_REJECTION.residentLimit);
    expect(dispatchEvent).toHaveBeenCalledOnce();
    const [event] = dispatchEvent.mock.calls[0] ?? [];
    expect(event.type).toBe(CLOUD_COLLABORATION_REFUSED_EVENT);
    expect(event.detail).toEqual({ tabId: JSON.parse(await provider.getToken()).tabSessionId });
    expect(event.detail.tabId).not.toBe(identity.tabSessionId);
  } finally {
    vi.unstubAllGlobals();
  }
});

test('without browser tracing each session still sends its own W3C trace id on every connection', () => {
  const created = ['ws://localhost:1/collab?documentId=notes', 'ws://localhost:1/collab'].map(
    (url) => {
      const session = new CollaborationSession(url, new CollaborationLifecycle(), {
        websocket: { WebSocketPolyfill: WebSocket },
      });
      sessions.push(session);
      return session;
    },
  );
  const urls = created.map((session) => new URL(session.websocket.configuration.url));
  expect(urls[0]?.searchParams.get('documentId')).toBe('notes');
  for (const [index, url] of urls.entries()) {
    expect(url.pathname).toBe('/collab');
    expect(url.searchParams.get('traceparent')).toMatch(
      new RegExp(`^00-${created[index]?.traceId}-[0-9a-f]{16}-01$`),
    );
  }
  expect(created[0]?.traceId).toMatch(/^[0-9a-f]{32}$/);
  expect(created[0]?.traceId).not.toBe(created[1]?.traceId);
});

test('each socket open and close publishes the session trace id and close code for bug reports', async () => {
  const { session } = await fixture();
  const dispatchEvent = vi.fn();
  vi.stubGlobal('window', { dispatchEvent, CustomEvent });
  try {
    session.websocket.emit('connect');
    session.websocket.emit('close', { event: { code: 4408, reason: 'forced' } });
    session.websocket.emit('close', { event: undefined });
    expect(dispatchEvent.mock.calls.map(([event]) => [event.type, event.detail])).toEqual([
      [CLOUD_COLLABORATION_CONNECTION_EVENT, { traceId: session.traceId, phase: 'open' }],
      [
        CLOUD_COLLABORATION_CONNECTION_EVENT,
        { traceId: session.traceId, phase: 'close', code: 4408 },
      ],
      [CLOUD_COLLABORATION_CONNECTION_EVENT, { traceId: session.traceId, phase: 'close' }],
    ]);
    expect(JSON.stringify(dispatchEvent.mock.calls[1]?.[0].detail)).not.toContain('forced');
  } finally {
    vi.unstubAllGlobals();
  }
});

function frameForAnotherDocument() {
  const frame = encoding.createEncoder();
  encoding.writeVarString(frame, 'another-document');
  encoding.writeVarUint(frame, 0);
  return encoding.toUint8Array(frame).buffer;
}

test.each([
  ["the Worker's text answer to an idle ping", '1'],
  ['a binary frame for another document', frameForAnotherDocument()],
] as const)(
  'a frame on the socket shows the server reachable while the browser reads offline, and a socket close takes that back (%s)',
  async (_frame, data) => {
    const { session } = await fixture();
    vi.stubGlobal('navigator', { onLine: false });
    try {
      noteServerLost();
      expect(offlineWithoutServer(), 'the offline reading holds before any frame').toBe(true);
      session.websocket.emit('message', { data });
      expect(offlineWithoutServer(), 'a frame is evidence the server answers').toBe(false);
      session.websocket.emit('close', { event: { code: 1006, reason: '' } });
      expect(offlineWithoutServer(), 'a close takes that evidence back').toBe(true);
    } finally {
      noteServerLost();
      vi.unstubAllGlobals();
    }
  },
);
