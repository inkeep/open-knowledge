import { EventEmitter } from 'node:events';
import { COLLABORATION_CLOSE_REASON } from '@inkeep/openknowledge-core/cloud-request-headers';
import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setBrowserBrainId } from './brain-capabilities';
import { brainScopeFromPath, initializeBrainScope, switchBrainScope } from './brain-scope';
import {
  type BrainSessionProbe,
  probeBrainSession,
  REFUSAL_PROBE_INTERVAL_MS,
  REFUSAL_PROBE_TIMEOUT_MS,
  REFUSED_CONNECTS_BEFORE_PROBE,
  watchCollaborationRefusals,
} from './collaboration-refusal-probe';

const BRAIN_ID = 'abcdef01-2345-4234-8234-123456789012';
const ORIGIN = 'http://localhost:5173';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  setBrowserBrainId(null);
  switchBrainScope({ brainPath: null });
});

function brainTab(): void {
  const pathname = `/projects/${BRAIN_ID}/`;
  vi.stubGlobal('window', { location: { origin: ORIGIN, pathname, protocol: 'http:' } });
  initializeBrainScope(brainScopeFromPath(pathname));
  setBrowserBrainId(BRAIN_ID);
}

function brainServerAnswer(): Response {
  return Response.json(
    {
      serverInstanceId: 'instance-1',
      runtimeVersion: '0.0.0-unknown',
      protocolVersion: 1,
      serves: {
        history: true,
        comments: true,
        search: true,
        uploads: true,
        trash: true,
        deleteUndo: true,
        linkGraph: true,
        agentThreads: false,
        skillMoves: false,
      },
      uploadLimits: null,
      trashRetentionDays: null,
      collaborationKeepAlive: null,
      editorOpenByteLimit: null,
    },
    { headers: { 'x-request-id': 'req-1' } },
  );
}

function apiRefusal(status: number, code: string): Response {
  return Response.json(
    { defined: false, code, message: code },
    { status, headers: { 'cache-control': 'no-store', 'x-request-id': 'req-1' } },
  );
}

function rig() {
  const socket = new EventEmitter();
  let clock = 1_000;
  const probe = vi.fn(() =>
    Promise.resolve<BrainSessionProbe>({ outcome: 'unavailable', status: 503, requestId: null }),
  );
  const stop = watchCollaborationRefusals(socket, probe, () => clock);
  return {
    probe,
    stop,
    refuse: (times = 1) => {
      for (let i = 0; i < times; i += 1) socket.emit('close');
    },
    connectThenDrop: () => {
      socket.emit('open');
      socket.emit('close');
    },
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe('collaboration refusal handling', () => {
  it('probes the session once connects keep failing before the socket ever opens', () => {
    const r = rig();
    r.refuse(REFUSED_CONNECTS_BEFORE_PROBE - 1);
    expect(r.probe).not.toHaveBeenCalled();
    r.refuse();
    expect(r.probe).toHaveBeenCalledTimes(1);
  });

  it('probes at most once per interval while the refusals continue', async () => {
    const r = rig();
    r.refuse(REFUSED_CONNECTS_BEFORE_PROBE + 20);
    expect(r.probe).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(r.probe).toHaveResolved());
    r.advance(REFUSAL_PROBE_INTERVAL_MS);
    r.refuse();
    expect(r.probe).toHaveBeenCalledTimes(2);
  });

  it('does not count a socket that opened and later dropped', () => {
    const r = rig();
    for (let i = 0; i < REFUSED_CONNECTS_BEFORE_PROBE + 2; i += 1) r.connectThenDrop();
    expect(r.probe).not.toHaveBeenCalled();
  });

  it('restarts the count after a successful connection', () => {
    const r = rig();
    r.refuse(REFUSED_CONNECTS_BEFORE_PROBE - 1);
    r.connectThenDrop();
    r.refuse(REFUSED_CONNECTS_BEFORE_PROBE - 1);
    expect(r.probe).not.toHaveBeenCalled();
  });

  it('stops watching once disposed', () => {
    const r = rig();
    r.stop();
    r.refuse(REFUSED_CONNECTS_BEFORE_PROBE * 3);
    expect(r.probe).not.toHaveBeenCalled();
  });

  it('logs a failed probe instead of throwing, so an offline tab keeps retrying', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const socket = new EventEmitter();
    const probe = vi.fn(() => Promise.reject(new TypeError('Failed to fetch')));
    watchCollaborationRefusals(socket, probe, () => 0);
    for (let i = 0; i < REFUSED_CONNECTS_BEFORE_PROBE; i += 1) socket.emit('close');
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    expect(probe).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      '[collaboration-refusal] session probe failed',
      expect.any(TypeError),
    );
    warn.mockRestore();
  });

  it("keeps a final 401 visible to the browser session owner from the brain server's answer", async () => {
    brainTab();
    const send = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      apiRefusal(401, 'UNAUTHORIZED'),
    );
    vi.stubGlobal('fetch', send);
    expect(await probeBrainSession()).toEqual({
      outcome: 'refused',
      status: 401,
      requestId: 'req-1',
    });
    expect(String(send.mock.calls[0]?.[0])).toBe(
      `${ORIGIN}/projects/${BRAIN_ID}/v1/brains/${BRAIN_ID}/server`,
    );
  });

  it('rejects a probe that gets no answer', async () => {
    brainTab();
    const send = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    vi.stubGlobal('fetch', send);
    const failure = await probeBrainSession().then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(send).toHaveBeenCalledOnce();
    expect(classifyPublicApiError(failure).source).toBe('transport');
  });

  it.each([
    [401, 'UNAUTHORIZED'],
    [403, 'FORBIDDEN'],
    [404, 'NOT_FOUND'],
  ])('stops permanently after a final %s', async (status, code) => {
    vi.useFakeTimers();
    brainTab();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => apiRefusal(status, code)),
    );
    const socket = new EventEmitter();
    const refused = vi.fn();
    watchCollaborationRefusals(socket, probeBrainSession, Date.now, refused);
    for (let i = 0; i < 3; i++) socket.emit('close');
    await vi.advanceTimersByTimeAsync(0);
    expect(refused).toHaveBeenCalledExactlyOnceWith({
      trigger: 'probe',
      status,
      requestId: 'req-1',
    });
    await vi.advanceTimersByTimeAsync(180_000);
    for (let i = 0; i < 30; i++) socket.emit('close');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(socket.listenerCount('close')).toBe(0);
  });

  it('keeps a stalled probe single flight, then fences its late refusal', async () => {
    vi.useFakeTimers();
    const stalled = Promise.withResolvers<BrainSessionProbe>();
    const probe = vi.fn((_signal: AbortSignal) => stalled.promise);
    const socket = new EventEmitter();
    const refused = vi.fn();
    const stop = watchCollaborationRefusals(socket, probe, Date.now, refused);
    for (let i = 0; i < 9; i++) socket.emit('close');
    expect(probe).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(REFUSAL_PROBE_TIMEOUT_MS);
    expect(probe.mock.calls[0]?.[0].aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(REFUSAL_PROBE_INTERVAL_MS);
    probe.mockImplementationOnce(
      async (): Promise<BrainSessionProbe> => ({
        outcome: 'unavailable',
        status: 503,
        requestId: null,
      }),
    );
    socket.emit('close');
    expect(probe).toHaveBeenCalledTimes(2);
    stalled.resolve({ outcome: 'refused', status: 401, requestId: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(refused).not.toHaveBeenCalled();
    stop();
  });

  it('fences a refusal received after disposal', async () => {
    const reply = Promise.withResolvers<BrainSessionProbe>();
    const socket = new EventEmitter();
    const refused = vi.fn();
    const stop = watchCollaborationRefusals(socket, () => reply.promise, Date.now, refused);
    for (let i = 0; i < 3; i++) socket.emit('close');
    stop();
    reply.resolve({ outcome: 'refused', status: 401, requestId: null });
    await reply.promise;
    expect(refused).not.toHaveBeenCalled();
  });

  it.each([200, 503])('does not hold the session on HTTP %s', async (status) => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers();
    brainTab();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        status === 200 ? brainServerAnswer() : apiRefusal(status, 'SERVICE_UNAVAILABLE'),
      ),
    );
    const socket = new EventEmitter();
    const refused = vi.fn();
    const stop = watchCollaborationRefusals(socket, probeBrainSession, Date.now, refused);
    for (let i = 0; i < 3; i++) socket.emit('close');
    await vi.advanceTimersByTimeAsync(REFUSAL_PROBE_INTERVAL_MS);
    socket.emit('close');
    await vi.advanceTimersByTimeAsync(0);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(warning).toHaveBeenCalledTimes(2);
    expect(warning).toHaveBeenCalledWith('[collaboration-refusal] non-final probe', {
      outcome: status === 200 ? 'accepted' : 'unavailable',
      status,
      requestId: 'req-1',
    });
    expect(refused).not.toHaveBeenCalled();
    stop();
  });

  it.each([
    [COLLABORATION_CLOSE_REASON.authorizationChanged, true],
    [COLLABORATION_CLOSE_REASON.authenticationRefresh, false],
    [COLLABORATION_CLOSE_REASON.accessUnavailable, false],
  ])('only treats the specific authorization close as final: %s', (reason, expected) => {
    const socket = new EventEmitter();
    const refused = vi.fn();
    const probe = vi.fn(
      async (): Promise<BrainSessionProbe> => ({
        outcome: 'unavailable',
        status: 503,
        requestId: null,
      }),
    );
    const stop = watchCollaborationRefusals(socket, probe, Date.now, refused);
    socket.emit('open');
    socket.emit('close', { event: { code: 1008, reason } });
    expect(refused).toHaveBeenCalledTimes(expected ? 1 : 0);
    expect(probe).not.toHaveBeenCalled();
    stop();
  });
});
