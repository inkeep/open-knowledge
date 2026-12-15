import type { HandoffPayload, HandoffTarget } from '@inkeep/openknowledge-core';
import {
  createLocalApiClient,
  type LocalApiClientOptions,
} from '@inkeep/openknowledge-core/local-api';
import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { enterBrain, holdShownLocalBrainServer, switchBrainScope } from '@/lib/brain-scope';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { dispatchHandoff } from './dispatch.ts';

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

const BASE_PAYLOAD = {
  projectDir: '/Users/tester/Documents/code/open-knowledge',
  docPath: '/Users/tester/Documents/code/open-knowledge/specs/foo/SPEC.md',
  prompt: 'OpenKnowledge doc: specs/foo/SPEC.md.',
} as const;

function answer(response: () => Response): ReturnType<typeof vi.fn<StubFetch>> {
  const fetchMock = vi.fn<StubFetch>(async () => response());
  serverFetch = fetchMock;
  return fetchMock;
}

function accepted(): ReturnType<typeof vi.fn<StubFetch>> {
  return answer(() => Response.json({}));
}

function refused(status: number, body: Record<string, unknown>) {
  return answer(() => Response.json(body, { status }));
}

function sentRequest(fetchImpl: ReturnType<typeof vi.fn<StubFetch>>): {
  path: string;
  method: string | undefined;
  body: unknown;
} {
  const [url, init] = fetchImpl.mock.calls[0] ?? [];
  if (typeof init?.body !== 'string') throw new Error('fetch was not called with a JSON body');
  return {
    path: new URL(String(url)).pathname,
    method: init.method,
    body: JSON.parse(init.body),
  };
}

async function readSentBody(fetchImpl: ReturnType<typeof vi.fn<StubFetch>>): Promise<unknown> {
  const sent = sentRequest(fetchImpl);
  expect(sent.path).toBe('/v1/local/agents/hand-off');
  expect(sent.method).toBe('POST');
  return sent.body;
}

describe('dispatchHandoff — claude-code', () => {
  test('sends the handoff procedure target=claude-code and a prompt-threaded claude://code/new URL', async () => {
    const fetchImpl = accepted();
    const payload: HandoffPayload = { ...BASE_PAYLOAD, target: 'claude-code' };
    const result = await dispatchHandoff(payload);
    expect(result).toEqual({ ok: true });
    const body = (await readSentBody(fetchImpl)) as { target: string; url: string };
    expect(body.target).toBe('claude-code');
    expect(body.url).toMatch(/^claude:\/\/code\/new\?q=/);
    expect(body.url).toContain('folder=');
    expect(body.url).toContain('q=');
    expect(body.url).not.toContain('file=');
    expect((body as { workspacePath?: string }).workspacePath).toBeUndefined();
  });
});

describe('dispatchHandoff — codex', () => {
  test('sends the handoff procedure target=codex and a prompt-threaded codex://new URL (no file=)', async () => {
    const fetchImpl = accepted();
    const payload: HandoffPayload = { ...BASE_PAYLOAD, target: 'codex' };
    const result = await dispatchHandoff(payload);
    expect(result).toEqual({ ok: true });
    const body = (await readSentBody(fetchImpl)) as {
      target: string;
      url: string;
      workspacePath?: string;
    };
    expect(body.target).toBe('codex');
    expect(body.url).toMatch(/^codex:\/\/new\?prompt=/);
    expect(body.url).toContain('path=');
    expect(body.url).toContain('prompt=');
    // precedent #native-handoff-payload invariant: no native file-attach.
    expect(body.url).not.toContain('file=');
    expect(body.workspacePath).toBeUndefined();
  });
});

describe('dispatchHandoff — cursor', () => {
  test('sends the handoff procedure target=cursor, prompt-threaded cursor:// URL, and workspacePath', async () => {
    const fetchImpl = accepted();
    const payload: HandoffPayload = { ...BASE_PAYLOAD, target: 'cursor' };
    const result = await dispatchHandoff(payload);
    expect(result).toEqual({ ok: true });
    const body = (await readSentBody(fetchImpl)) as {
      target: string;
      url: string;
      workspacePath: string;
    };
    expect(body.target).toBe('cursor');
    expect(body.url).toMatch(/^cursor:\/\/anysphere\.cursor-deeplink\/prompt\?text=/);
    expect(body.url).toContain('text=');
    expect(body.url).toContain('workspace=');
    expect(body.url).toContain('mode=agent');
    // precedent #native-handoff-payload invariant: no native file-attach.
    expect(body.url).not.toContain('file=');
    expect(body.workspacePath).toBe(BASE_PAYLOAD.projectDir);
  });
});

describe('dispatchHandoff — failure mapping', () => {
  test('404 NOT_FOUND → not-installed (target app or CLI missing on this machine)', async () => {
    refused(404, {
      defined: true,
      code: 'NOT_FOUND',
      message: 'Cursor is not installed.',
      data: { target: 'cursor' },
    });
    const payload: HandoffPayload = { ...BASE_PAYLOAD, target: 'cursor' };
    const result = await dispatchHandoff(payload);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('not-installed');
  });

  test('a server without the handoff route → dispatch-error, not not-installed', async () => {
    refused(404, { defined: false, code: 'NOT_FOUND', message: 'Route not found' });
    const payload: HandoffPayload = { ...BASE_PAYLOAD, target: 'cursor' };
    const result = await dispatchHandoff(payload);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('dispatch-error');
    expect(result.detail).toContain('404');
  });

  test('503 (app could not start in time) → dispatch-error', async () => {
    refused(503, {
      defined: false,
      code: 'SERVICE_UNAVAILABLE',
      message: 'Codex did not start in time.',
    });
    const payload: HandoffPayload = { ...BASE_PAYLOAD, target: 'codex' };
    const result = await dispatchHandoff(payload);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('dispatch-error');
    expect(result.detail).toContain('503');
  });

  test('5xx → dispatch-error', async () => {
    refused(500, { defined: false, code: 'INTERNAL_SERVER_ERROR', message: 'boom' });
    const payload: HandoffPayload = { ...BASE_PAYLOAD, target: 'claude-code' };
    const result = await dispatchHandoff(payload);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('dispatch-error');
  });

  test('network error (fetch throws) → dispatch-error with detail', async () => {
    serverFetch = async () => {
      throw new Error('NetworkError when attempting to fetch resource.');
    };
    const payload: HandoffPayload = { ...BASE_PAYLOAD, target: 'codex' };
    const result = await dispatchHandoff(payload);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('dispatch-error');
    expect(result.detail).toContain('NetworkError');
  });

  test('no local server → dispatch-error without a request', async () => {
    const payload: HandoffPayload = { ...BASE_PAYLOAD, target: 'codex' };
    const result = await dispatchHandoff(payload);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('dispatch-error');
  });
});

describe('dispatchHandoff — no local server on desktop', () => {
  const cloudServer = parseCloudServer('https://ok.example.com') ?? expect.unreachable('server');
  const cloudBrainId =
    parseCloudBrainId('0195ca00-0000-7000-8000-0000000000d1') ?? expect.unreachable('brain id');
  const deviceBrainId =
    parseDeviceBrainId('5f3b2a1c-0d9e-4c8b-a7f6-1e2d3c4b5a69') ?? expect.unreachable('brain id');

  beforeEach(async () => {
    const actual =
      await vi.importActual<typeof import('@/lib/local-api-client')>('@/lib/local-api-client');
    connectLocalApi.mockImplementation(actual.connectLocalApi);
  });

  function onDesktop() {
    const openExternal = vi.fn(async (_url: string) => {});
    vi.stubGlobal('window', { okDesktop: { shell: { openExternal } } });
    onTestFinished(() => {
      switchBrainScope({ brainPath: null });
      vi.unstubAllGlobals();
    });
    return openExternal;
  }

  test('a Cloud brain opens the app link through the desktop shell', async () => {
    const openExternal = onDesktop();
    enterBrain({
      brain: {
        host: 'cloud',
        account: { server: cloudServer, accountId: 'account' },
        workspaceId: 'workspace',
        brainId: cloudBrainId,
      },
      name: 'Field notes',
    });

    const result = await dispatchHandoff({ ...BASE_PAYLOAD, projectDir: '', target: 'codex' });

    expect(result).toEqual({ ok: true });
    expect(openExternal).toHaveBeenCalledTimes(1);
    expect(String(openExternal.mock.calls[0]?.[0])).toMatch(/^codex:\/\/new\?prompt=/);
  });

  test('a local brain whose server is held gets dispatch-error and never reaches the shell', async () => {
    const openExternal = onDesktop();
    enterListedBrain({
      brain: { host: 'device', brainId: deviceBrainId },
      server: LOCAL_ORIGIN,
      name: 'Atlas',
      folder: BASE_PAYLOAD.projectDir,
    });
    holdShownLocalBrainServer();

    const result = await dispatchHandoff({ ...BASE_PAYLOAD, target: 'codex' });

    expect(result).toEqual({
      ok: false,
      reason: 'dispatch-error',
      detail: 'no local server to hand off through',
    });
    expect(openExternal).not.toHaveBeenCalled();
  });
});

describe('dispatchHandoff — runtime exhaustiveness guard', () => {
  test('unknown target (cast to HandoffTarget) produces invalid-payload at runtime', async () => {
    const payload = { ...BASE_PAYLOAD, target: 'zed' as HandoffTarget };
    const result = await dispatchHandoff(payload);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe('invalid-payload');
    expect(result.detail ?? '').toContain('zed');
  });

  test.each(['copilot', 'opencode', 'pi', 'antigravity'] as const)(
    'terminal-only target %s is refused by the deep-link dispatcher (defensive)',
    async (target) => {
      const result = await dispatchHandoff({ ...BASE_PAYLOAD, target });
      expect(result.ok).toBe(false);
      if (result.ok) return;
      expect(result.reason).toBe('invalid-payload');
      expect(result.detail ?? '').toContain('terminal-only');
    },
  );
});
