import { AGENT_REGISTRY, type ApplyReport, type HostSnapshot } from '@inkeep/openknowledge-core';
import {
  createLocalApiClient,
  type LocalApiClientOptions,
} from '@inkeep/openknowledge-core/local-api';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import {
  applyAgentConnectionIntents,
  subscribeAgentConnectionChanges,
} from './agent-connections.ts';

const SNAPSHOT: HostSnapshot = {
  probes: { env: 'local_web', satisfiers: {} },
  detection: { detected: ['claude'], probed: true },
};

const EMPTY_REPORT: ApplyReport = { actions: [], conflicts: [], withheld: [] };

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

function answer(response: () => Response): ReturnType<typeof vi.fn<StubFetch>> {
  const fetchMock = vi.fn<StubFetch>(async () => response());
  serverFetch = fetchMock;
  return fetchMock;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('applyAgentConnectionIntents', () => {
  test('a failing subscriber cannot fail a completed save or prevent other notifications', async () => {
    const apply = vi.fn(async () => ({
      ok: true as const,
      report: EMPTY_REPORT,
      snapshot: SNAPSHOT,
    }));
    vi.stubGlobal('window', { okDesktop: { agentIntegrations: { apply } } });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failure = new Error('subscriber failed');
    const stopFailing = subscribeAgentConnectionChanges(() => {
      throw failure;
    });
    const notified = vi.fn();
    const stopListening = subscribeAgentConnectionChanges(notified);
    const intent = {
      satisfierId: AGENT_REGISTRY.claude.satisfiers[0].id,
      desired: 'present' as const,
    };
    try {
      await applyAgentConnectionIntents([]);
      expect(notified).not.toHaveBeenCalled();
      expect(warning).not.toHaveBeenCalled();
      const result = await applyAgentConnectionIntents([intent]);
      expect(result.ok).toBe(true);
      expect(notified).toHaveBeenCalledExactlyOnceWith(result);
      expect(warning).toHaveBeenCalledExactlyOnceWith(
        '[agent-connections] change listener failed:',
        failure,
      );
      stopListening();
      stopFailing();
      await applyAgentConnectionIntents([intent]);
      expect(notified).toHaveBeenCalledTimes(1);
      expect(warning).toHaveBeenCalledTimes(1);
    } finally {
      stopListening();
      stopFailing();
    }
  });

  test('uses the desktop batch bridge when it is available', async () => {
    const apply = vi.fn(async () => ({
      ok: true as const,
      report: EMPTY_REPORT,
      snapshot: SNAPSHOT,
    }));
    vi.stubGlobal('window', { okDesktop: { agentIntegrations: { apply } } });
    const intent = {
      satisfierId: AGENT_REGISTRY.claude.satisfiers[0].id,
      desired: 'present' as const,
    };

    const result = await applyAgentConnectionIntents([intent]);

    expect(apply).toHaveBeenCalledWith({ intents: [intent] });
    expect(result).toEqual({ ok: true, report: EMPTY_REPORT, snapshot: SNAPSHOT });
  });

  test('applies through the local server procedure and validates its snapshot', async () => {
    vi.stubGlobal('window', {});
    const fetchMock = answer(() =>
      Response.json({ actions: [], conflicts: [], withheld: [], snapshot: SNAPSHOT }),
    );
    const intent = {
      satisfierId: AGENT_REGISTRY.claude.satisfiers[0].id,
      desired: 'present' as const,
    };

    const result = await applyAgentConnectionIntents([intent]);

    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(new URL(String(url)).pathname).toBe('/v1/local/agents/apply-integrations');
    expect(init?.method).toBe('POST');
    expect(JSON.parse(String(init?.body))).toEqual({ intents: [intent] });
    expect(result.ok).toBe(true);
    expect(result.snapshot).toEqual(SNAPSHOT);
  });

  test('keeps an applied report whose step and probe values this app does not know', async () => {
    vi.stubGlobal('window', {});
    const satisfierId = AGENT_REGISTRY.claude.satisfiers[0].id;
    const step = {
      satisfierId,
      agentId: 'claude',
      piece: 'mcp',
      scope: 'project',
      desired: 'paused',
      action: 'queued',
    };
    const snapshot = {
      probes: {
        env: 'cloud-sandbox',
        satisfiers: { [satisfierId]: { state: 'satisfied', strictness: ['signature-verified'] } },
      },
      detection: { detected: ['claude'], probed: true },
    };
    answer(() =>
      Response.json({
        actions: [{ ...step, method: 'config-entry', errorId: null }],
        conflicts: [],
        withheld: [],
        snapshot,
      }),
    );

    const result = await applyAgentConnectionIntents([{ satisfierId, desired: 'present' }]);

    expect(result).toEqual({
      ok: true,
      report: { actions: [{ ...step, kind: 'config-entry' }], conflicts: [], withheld: [] },
      snapshot,
    });
  });

  test('forwards the caller web AbortSignal to the local server request', async () => {
    vi.stubGlobal('window', {});
    const controller = new AbortController();
    const fetchMock = answer(() =>
      Response.json({ actions: [], conflicts: [], withheld: [], snapshot: SNAPSHOT }),
    );
    const result = await applyAgentConnectionIntents([], { webSignal: controller.signal });

    expect(result.ok).toBe(true);
    const sent = fetchMock.mock.calls[0]?.[1]?.signal;
    expect(sent).toBeInstanceOf(AbortSignal);
    expect(sent?.aborted).toBe(false);
    controller.abort();
    expect(sent?.aborted).toBe(true);
  });

  test('keeps the post-apply snapshot when the host reports a planning conflict', async () => {
    vi.stubGlobal('window', {});
    answer(() =>
      Response.json({
        actions: [],
        conflicts: [
          {
            code: 'unknown-satisfier',
            satisfiers: [{ satisfierId: 'new-agent/mcp/user/config-entry' }],
            agents: [{ agentId: 'codex' }],
          },
        ],
        withheld: ['new-agent/mcp/user/config-entry'],
        snapshot: SNAPSHOT,
      }),
    );

    const result = await applyAgentConnectionIntents([]);

    expect(result.ok).toBe(false);
    expect(result.report.conflicts[0]).toEqual({
      kind: 'unknown-satisfier',
      satisfierIds: ['new-agent/mcp/user/config-entry'],
      agentIds: ['codex'],
    });
    expect(result.snapshot).toEqual(SNAPSHOT);
  });

  test('keeps the post-apply snapshot when an action carries an error', async () => {
    vi.stubGlobal('window', {});
    answer(() =>
      Response.json({
        actions: [
          {
            satisfierId: 'claude/mcp/project/config-entry',
            agentId: 'claude',
            piece: 'mcp',
            scope: 'project',
            method: 'config-entry',
            desired: 'present',
            action: 'failed',
            errorId: 'write-failed',
          },
        ],
        conflicts: [],
        withheld: [],
        snapshot: SNAPSHOT,
      }),
    );

    const result = await applyAgentConnectionIntents([]);

    expect(result.ok).toBe(false);
    expect(result.report.actions[0]?.errorId).toBe('write-failed');
    expect(result.snapshot).toEqual(SNAPSHOT);
  });

  test('treats withheld work without conflicts or action errors as successful', async () => {
    vi.stubGlobal('window', {});
    answer(() =>
      Response.json({
        actions: [],
        conflicts: [],
        withheld: ['claude/mcp/project/config-entry'],
        snapshot: SNAPSHOT,
      }),
    );

    const result = await applyAgentConnectionIntents([]);

    expect(result.ok).toBe(true);
    expect(result.report.withheld).toEqual(['claude/mcp/project/config-entry']);
    expect(result.snapshot).toEqual(SNAPSHOT);
  });
});

describe('what a refused desktop apply carries back', () => {
  test('an older desktop bridge without agent integrations fails closed', async () => {
    const fetch = vi.fn();
    vi.stubGlobal('window', { okDesktop: { shell: {} } });
    vi.stubGlobal('fetch', fetch);

    const result = await applyAgentConnectionIntents([]);

    expect(result.ok).toBe(false);
    expect(result.snapshot).toBeNull();
    expect(result.error).toBeTruthy();
    expect(fetch).not.toHaveBeenCalled();
  });

  test('keeps the host error text and the unavailable flag', async () => {
    const apply = vi.fn(async () => ({
      ok: false as const,
      error: 'Managing AI tool connections is unavailable in this build.',
      unavailable: true,
      report: EMPTY_REPORT,
      snapshot: SNAPSHOT,
    }));
    vi.stubGlobal('window', { okDesktop: { agentIntegrations: { apply } } });

    const result = await applyAgentConnectionIntents([]);

    expect(result).toEqual({
      ok: false,
      report: EMPTY_REPORT,
      snapshot: SNAPSHOT,
      error: 'Managing AI tool connections is unavailable in this build.',
      unavailable: true,
    });
  });

  test('keeps the dev-build flag', async () => {
    const apply = vi.fn(async () => ({
      ok: false as const,
      error: 'Managing AI tool connections is unavailable in this build.',
      unavailable: true,
      devBuild: true,
      report: EMPTY_REPORT,
      snapshot: SNAPSHOT,
    }));
    vi.stubGlobal('window', { okDesktop: { agentIntegrations: { apply } } });

    const result = await applyAgentConnectionIntents([]);

    expect(result).toMatchObject({ unavailable: true, devBuild: true });
  });

  test('keeps a thrown bridge error as text', async () => {
    const apply = vi.fn(async () => {
      throw new Error('bridge exploded');
    });
    vi.stubGlobal('window', { okDesktop: { agentIntegrations: { apply } } });

    const result = await applyAgentConnectionIntents([]);

    expect(result.ok).toBe(false);
    expect(result.error).toBe('bridge exploded');
    expect(result.unavailable).toBeUndefined();
  });
});

describe('what a failed local-web apply carries back', () => {
  test('a network failure keeps the thrown message', async () => {
    vi.stubGlobal('window', {});
    serverFetch = async () => {
      throw new Error('connection refused');
    };

    const result = await applyAgentConnectionIntents([]);

    expect(result.ok).toBe(false);
    expect(result.error).toBe('connection refused');
  });

  test('a refusal names the status and the server message', async () => {
    vi.stubGlobal('window', {});
    answer(() =>
      Response.json(
        { code: 'SERVICE_UNAVAILABLE', message: 'Store-backed runtime' },
        { status: 503 },
      ),
    );

    const result = await applyAgentConnectionIntents([]);

    expect(result.ok).toBe(false);
    expect(result.error).toBe('HTTP 503 Store-backed runtime');
  });

  test('without a local server the apply fails without a request', async () => {
    vi.stubGlobal('window', {});

    const result = await applyAgentConnectionIntents([]);

    expect(result.ok).toBe(false);
    expect(result.snapshot).toBeNull();
    expect(result.error).toBeTruthy();
  });

  test('a body that is not JSON keeps the parse error', async () => {
    vi.stubGlobal('window', {});
    answer(
      () =>
        new Response('<html>', { status: 200, headers: { 'content-type': 'application/json' } }),
    );

    const result = await applyAgentConnectionIntents([]);

    expect(result.ok).toBe(false);
    expect(result.error).toBeTruthy();
  });

  test('a response of the wrong shape names the fields that drifted', async () => {
    vi.stubGlobal('window', {});
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    answer(() => Response.json({ actions: 'no' }));

    const result = await applyAgentConnectionIntents([]);

    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/^Unexpected response shape at .*actions/);
    expect(warning).toHaveBeenCalledWith(
      '[agent-connections] response schema drift',
      expect.objectContaining({ issues: expect.arrayContaining(['actions']) }),
    );
  });
});
