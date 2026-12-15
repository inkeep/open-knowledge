import {
  createLocalApiClient,
  type LocalApiClientOptions,
} from '@inkeep/openknowledge-core/local-api';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import {
  createProbeCoordinator,
  DEFAULT_THROTTLE_MS,
  initialTargetStates,
  probeViaElectron,
  probeViaLocalApi,
  type SchemeStates,
  schemeStatesToTargetStates,
  UNIQUE_SCHEMES,
} from './install-detect.ts';

const FIXED_NOW = 1_000;

const LOCAL_ORIGIN = 'http://127.0.0.1:4100';

type StubFetch = (url: URL | string, init: RequestInit) => Promise<Response>;

let serverFetch: StubFetch | undefined;

const connectLocalApi = vi.hoisted(() => vi.fn());
vi.mock('@/lib/local-api-client', () => ({ connectLocalApi }));

beforeEach(() => {
  serverFetch = undefined;
  connectLocalApi.mockReset();
  connectLocalApi.mockImplementation(
    async (options: Pick<LocalApiClientOptions, 'validation' | 'timeoutMs'>) =>
      serverFetch === undefined
        ? undefined
        : createLocalApiClient({ ...options, origin: LOCAL_ORIGIN, fetch: serverFetch }),
  );
});

describe('UNIQUE_SCHEMES', () => {
  test('covers exactly claude: codex: cursor: with no duplicates', () => {
    expect(new Set(UNIQUE_SCHEMES)).toEqual(new Set(['claude:', 'codex:', 'cursor:']));
    expect(UNIQUE_SCHEMES.length).toBe(3);
  });
});

describe('schemeStatesToTargetStates', () => {
  test('empty scheme state → every target is installed:null (loading)', () => {
    const out = schemeStatesToTargetStates({}, { isElectronHost: true, now: () => FIXED_NOW });
    expect(out['claude-code'].installed).toBe(null);
    expect(out.codex.installed).toBe(null);
    expect(out.cursor.installed).toBe(null);
  });

  test('claude-code reflects the claude: probe result', () => {
    const states: SchemeStates = {
      'claude:': { installed: true, displayName: 'Claude' },
    };
    const out = schemeStatesToTargetStates(states, {
      isElectronHost: true,
      now: () => FIXED_NOW,
    });
    expect(out['claude-code'].installed).toBe(true);
    expect(out['claude-code'].displayName).toBe('Claude');
  });

  test('lastChecked stamped from now() on every probed entry', () => {
    const states: SchemeStates = { 'codex:': { installed: false } };
    const out = schemeStatesToTargetStates(states, {
      isElectronHost: true,
      now: () => FIXED_NOW,
    });
    expect(out.codex.lastChecked).toBe(FIXED_NOW);
    expect(out['claude-code'].lastChecked).toBeUndefined();
  });

  test('web-host Cursor reflects the probe result (no force-disabled override)', () => {
    const states: SchemeStates = {
      'cursor:': { installed: true, displayName: 'Cursor' },
    };
    const out = schemeStatesToTargetStates(states, {
      isElectronHost: false,
      now: () => FIXED_NOW,
    });
    expect(out.cursor.installed).toBe(true);
    expect(out.cursor.displayName).toBe('Cursor');
  });

  test('electron-host Cursor reflects the probe result', () => {
    const states: SchemeStates = {
      'cursor:': { installed: true, displayName: 'Cursor' },
    };
    const out = schemeStatesToTargetStates(states, {
      isElectronHost: true,
      now: () => FIXED_NOW,
    });
    expect(out.cursor.installed).toBe(true);
    expect(out.cursor.displayName).toBe('Cursor');
  });
});

describe('initialTargetStates', () => {
  test('electron-host: every target is loading (installed:null)', () => {
    const out = initialTargetStates({ isElectronHost: true, now: () => 0 });
    expect(out['claude-code'].installed).toBe(null);
    expect(out.codex.installed).toBe(null);
    expect(out.cursor.installed).toBe(null);
  });

  test('web-host: every target is loading (Cursor no longer pre-disabled)', () => {
    const out = initialTargetStates({ isElectronHost: false, now: () => 0 });
    expect(out['claude-code'].installed).toBe(null);
    expect(out.codex.installed).toBe(null);
    expect(out.cursor.installed).toBe(null);
  });
});

describe('probeViaElectron', () => {
  test('fans out one IPC call per unique scheme, in parallel, stripping trailing colon', async () => {
    const calls: string[] = [];
    const detector = async (schemeName: string) => {
      calls.push(schemeName);
      return { installed: true, displayName: `App-${schemeName}` };
    };
    const out = await probeViaElectron({ detectProtocol: detector });
    expect(new Set(calls)).toEqual(new Set(['claude', 'codex', 'cursor']));
    expect(calls.length).toBe(3);
    expect(out['claude:']?.installed).toBe(true);
    expect(out['codex:']?.installed).toBe(true);
    expect(out['cursor:']?.installed).toBe(true);
  });

  test('IPC contract: detector receives no-colon scheme name (shell-injection sanitizer matches)', async () => {
    const detector = async (schemeName: string) => {
      expect(schemeName).not.toContain(':');
      expect(/^[a-z][a-z0-9+.-]*$/i.test(schemeName)).toBe(true);
      return { installed: true };
    };
    await probeViaElectron({ detectProtocol: detector });
  });

  test('per-scheme rejection is caught and treated as installed:false', async () => {
    const detector = async (schemeName: string) => {
      if (schemeName === 'codex') throw new Error('ipc-boom');
      return { installed: true };
    };
    const out = await probeViaElectron({ detectProtocol: detector });
    expect(out['claude:']?.installed).toBe(true);
    expect(out['codex:']?.installed).toBe(false);
    expect(out['cursor:']?.installed).toBe(true);
  });

  test('displayName passthrough from detector result', async () => {
    const detector = async (schemeName: string) => ({
      installed: true,
      displayName: schemeName === 'claude' ? 'Claude' : 'OtherApp',
    });
    const out = await probeViaElectron({ detectProtocol: detector });
    expect(out['claude:']?.displayName).toBe('Claude');
    expect(out['codex:']?.displayName).toBe('OtherApp');
  });
});

describe('probeViaLocalApi', () => {
  function answer(response: () => Response): ReturnType<typeof vi.fn<StubFetch>> {
    const fetchMock = vi.fn<StubFetch>(async () => response());
    serverFetch = fetchMock;
    return fetchMock;
  }

  test('reads the installed agents procedure once', async () => {
    const fetchMock = answer(() => Response.json({ claude: true, codex: false, cursor: true }));
    const out = await probeViaLocalApi();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(new URL(String(url)).pathname).toBe('/v1/local/agents/installed');
    expect(init?.method).toBe('GET');
    expect(out['claude:']?.installed).toBe(true);
    expect(out['codex:']?.installed).toBe(false);
    expect(out['cursor:']?.installed).toBe(true);
  });

  test('a refusal → all schemes installed:false', async () => {
    answer(() =>
      Response.json(
        { defined: false, code: 'SERVICE_UNAVAILABLE', message: 'unavailable' },
        { status: 503 },
      ),
    );
    const out = await probeViaLocalApi();
    expect(out['claude:']?.installed).toBe(false);
    expect(out['codex:']?.installed).toBe(false);
    expect(out['cursor:']?.installed).toBe(false);
  });

  test('network error → all schemes installed:false', async () => {
    serverFetch = async () => {
      throw new Error('econnrefused');
    };
    const out = await probeViaLocalApi();
    expect(out['claude:']?.installed).toBe(false);
    expect(out['codex:']?.installed).toBe(false);
    expect(out['cursor:']?.installed).toBe(false);
  });

  test('no local server → all schemes installed:false', async () => {
    const out = await probeViaLocalApi();
    expect(out['claude:']?.installed).toBe(false);
    expect(out['codex:']?.installed).toBe(false);
    expect(out['cursor:']?.installed).toBe(false);
  });

  test('malformed JSON body → all schemes installed:false', async () => {
    answer(
      () =>
        new Response('not-json{{', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const out = await probeViaLocalApi();
    expect(out['claude:']?.installed).toBe(false);
  });

  test('array body (invalid shape) → all schemes installed:false', async () => {
    answer(() => Response.json([]));
    const out = await probeViaLocalApi();
    expect(out['claude:']?.installed).toBe(false);
  });

  test('missing keys default to installed:false', async () => {
    answer(() => Response.json({ claude: true }));
    const out = await probeViaLocalApi();
    expect(out['claude:']?.installed).toBe(true);
    expect(out['codex:']?.installed).toBe(false);
    expect(out['cursor:']?.installed).toBe(false);
  });

  test('an aborted probe propagates to the caller', async () => {
    const controller = new AbortController();
    serverFetch = async () => {
      controller.abort();
      return new Promise<Response>(() => {});
    };
    await expect(probeViaLocalApi({ signal: controller.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });
  });
});

describe('createProbeCoordinator — throttle, dedup, subscribe, cancel', () => {
  const HEALTHY_ALL_INSTALLED: SchemeStates = {
    'claude:': { installed: true },
    'codex:': { installed: true },
    'cursor:': { installed: true },
  };

  test('boot probe fires on first probe() call and updates subscribers', async () => {
    let callCount = 0;
    const received: Array<Record<string, unknown>> = [];
    const handle = createProbeCoordinator({
      probe: async () => {
        callCount += 1;
        return HEALTHY_ALL_INSTALLED;
      },
      isElectronHost: () => true,
      now: () => 0,
    });
    const unsub = handle.subscribe((s) => received.push(s));
    await handle.probe();
    expect(callCount).toBe(1);
    expect(received.length).toBe(1);
    const last = received[received.length - 1];
    expect(last?.['claude-code']).toMatchObject({ installed: true });
    unsub();
    handle.cancel();
  });

  test('3 refresh() calls within 5s produce only 1 probe (SQ5 DIRECTED)', async () => {
    let callCount = 0;
    let clock = 0;
    const handle = createProbeCoordinator({
      probe: async () => {
        callCount += 1;
        return HEALTHY_ALL_INSTALLED;
      },
      isElectronHost: () => true,
      now: () => clock,
      throttleMs: 10_000,
    });
    await handle.probe();
    clock = 2_000;
    await handle.probe();
    clock = 5_000;
    await handle.probe();
    expect(callCount).toBe(1);
    handle.cancel();
  });

  test('probe fires again after throttle window elapses', async () => {
    let callCount = 0;
    let clock = 0;
    const handle = createProbeCoordinator({
      probe: async () => {
        callCount += 1;
        return HEALTHY_ALL_INSTALLED;
      },
      isElectronHost: () => true,
      now: () => clock,
      throttleMs: 10_000,
    });
    await handle.probe();
    expect(callCount).toBe(1);
    clock = 11_000;
    await handle.probe();
    expect(callCount).toBe(2);
    handle.cancel();
  });

  test('DEFAULT_THROTTLE_MS is 10s (matches SPEC §6.4)', () => {
    expect(DEFAULT_THROTTLE_MS).toBe(10_000);
  });

  test('concurrent probe() calls share one probe execution (inflight dedup)', async () => {
    let callCount = 0;
    let resolveProbe: ((v: SchemeStates) => void) | null = null;
    const handle = createProbeCoordinator({
      probe: () => {
        callCount += 1;
        const { promise, resolve } = Promise.withResolvers<SchemeStates>();
        resolveProbe = resolve;
        return promise;
      },
      isElectronHost: () => true,
      now: () => 0,
    });
    const pending = [
      handle.probe(),
      handle.probe(),
      handle.probe(),
      handle.probe(),
      handle.probe(),
    ];
    expect(callCount).toBe(1);
    expect(resolveProbe).not.toBeNull();
    resolveProbe?.(HEALTHY_ALL_INSTALLED);
    await Promise.all(pending);
    expect(callCount).toBe(1);
    handle.cancel();
  });

  test('subscribe skips notify when probe returns identical state', async () => {
    const received: Array<Record<string, unknown>> = [];
    let clock = 0;
    const handle = createProbeCoordinator({
      probe: async () => HEALTHY_ALL_INSTALLED,
      isElectronHost: () => true,
      now: () => clock,
      throttleMs: 1,
    });
    handle.subscribe((s) => received.push(s));
    await handle.probe();
    const afterFirst = received.length;
    expect(afterFirst).toBe(1);
    clock = 100;
    await handle.probe();
    expect(received.length).toBe(afterFirst);
    handle.cancel();
  });

  test('subscribe fires when state actually changes (install-state flip)', async () => {
    const received: Array<Record<string, unknown>> = [];
    let clock = 0;
    let currentResult: SchemeStates = {
      'claude:': { installed: false },
      'codex:': { installed: false },
      'cursor:': { installed: false },
    };
    const handle = createProbeCoordinator({
      probe: async () => currentResult,
      isElectronHost: () => true,
      now: () => clock,
      throttleMs: 1,
    });
    handle.subscribe((s) => received.push(s));
    await handle.probe();
    const afterFirst = received.length;
    expect(afterFirst).toBe(1);
    clock = 100;
    currentResult = HEALTHY_ALL_INSTALLED;
    await handle.probe();
    expect(received.length).toBe(afterFirst + 1);
    const last = received[received.length - 1];
    expect(last?.codex).toMatchObject({ installed: true });
    handle.cancel();
  });

  test('cancel() stops further notifications even for inflight probes', async () => {
    const received: Array<Record<string, unknown>> = [];
    let resolveProbe: ((v: SchemeStates) => void) | null = null;
    const handle = createProbeCoordinator({
      probe: () => {
        const { promise, resolve } = Promise.withResolvers<SchemeStates>();
        resolveProbe = resolve;
        return promise;
      },
      isElectronHost: () => true,
      now: () => 0,
    });
    handle.subscribe((s) => received.push(s));
    const pending = handle.probe();
    handle.cancel();
    resolveProbe?.(HEALTHY_ALL_INSTALLED);
    await pending;
    expect(received.length).toBe(0);
  });

  test('unsubscribe removes a specific subscriber without affecting others', async () => {
    const a: Array<Record<string, unknown>> = [];
    const b: Array<Record<string, unknown>> = [];
    const handle = createProbeCoordinator({
      probe: async () => HEALTHY_ALL_INSTALLED,
      isElectronHost: () => true,
      now: () => 0,
    });
    const unsubA = handle.subscribe((s) => a.push(s));
    handle.subscribe((s) => b.push(s));
    unsubA();
    await handle.probe();
    expect(a.length).toBe(0);
    expect(b.length).toBe(1);
    handle.cancel();
  });

  test('web-host coordinator: Cursor target reflects probe result (no force-override)', async () => {
    const received: Array<Record<string, unknown>> = [];
    const handle = createProbeCoordinator({
      probe: async () => HEALTHY_ALL_INSTALLED,
      isElectronHost: () => false,
      now: () => 0,
    });
    handle.subscribe((s) => received.push(s));
    await handle.probe();
    const last = received[received.length - 1];
    expect(last?.cursor).toMatchObject({ installed: true });
    expect(last?.['claude-code']).toMatchObject({ installed: true });
    expect(last?.codex).toMatchObject({ installed: true });
    handle.cancel();
  });

  test('probe error does NOT ratchet lastProbedAt (immediate retry allowed)', async () => {
    let callCount = 0;
    const clock = 0;
    let shouldThrow = true;
    const handle = createProbeCoordinator({
      probe: async () => {
        callCount += 1;
        if (shouldThrow) throw new Error('boom');
        return HEALTHY_ALL_INSTALLED;
      },
      isElectronHost: () => true,
      now: () => clock,
      throttleMs: 10_000,
    });
    await handle.probe();
    expect(callCount).toBe(1);
    shouldThrow = false;
    await handle.probe();
    expect(callCount).toBe(2);
    handle.cancel();
  });

  test('getTargetStates returns synchronous snapshot of latest cached state', async () => {
    const handle = createProbeCoordinator({
      probe: async () => HEALTHY_ALL_INSTALLED,
      isElectronHost: () => true,
      now: () => 0,
    });
    const initial = handle.getTargetStates();
    expect(initial['claude-code'].installed).toBe(null);
    await handle.probe();
    const afterProbe = handle.getTargetStates();
    expect(afterProbe['claude-code'].installed).toBe(true);
    handle.cancel();
  });
});
