import { brainCapabilities } from '@inkeep/openknowledge-core/public-api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { takePagesCreatedHere } from '@/editor/pages-created-here';
import { installWebStorageInNode } from '@/editor/stored-names.test-helper';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from './brain-capabilities';
import { brainPrincipalOverStorageLimit } from './brain-role-principal.test-helper';
import { getBrainScope, switchBrainScope } from './brain-scope';
import { installClientFetchWrapper } from './client-fetch';
import { createPageRequest } from './create-page-request';
import { noteServerLost } from './server-reachability';

const transportMode = vi.hoisted(() => ({ real: false }));

vi.mock('./brain-api-fetch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./brain-api-fetch')>();
  const { callBrainFilesByFetch } = await import('@/test-utils/brain-api-fetch.test-helper');
  return {
    ...actual,
    callBrainFiles: ((...args) =>
      transportMode.real
        ? actual.callBrainFiles(...args)
        : callBrainFilesByFetch(...args)) satisfies typeof actual.callBrainFiles,
  };
});

beforeEach(() => {
  transportMode.real = false;
  installWebStorageInNode();
});
afterEach(() => vi.unstubAllGlobals());

describe('createPageRequest', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function stubFetch(impl: () => Promise<Response>) {
    vi.stubGlobal('fetch', vi.fn(impl));
  }

  it('returns the server path on a 2xx success body', async () => {
    stubFetch(
      async () => new Response(JSON.stringify({ documentPath: 'untitled.md' }), { status: 200 }),
    );
    const result = await createPageRequest({ path: 'untitled.md' });
    expect(result).toEqual({ ok: true, path: 'untitled.md' });
  });

  it('recognizes a 503 that confirms a commit even with a retry delay', async () => {
    stubFetch(async () =>
      Response.json({ committed: true }, { status: 503, headers: { 'Retry-After': '20' } }),
    );
    expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
      ok: false,
      error: { kind: 'unconfirmed', committed: true },
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it('surfaces the RFC 9457 title on a server rejection', async () => {
    stubFetch(
      async () =>
        new Response(
          JSON.stringify({
            type: 'urn:openknowledge:error:document-already-exists',
            title: 'A file named untitled already exists',
          }),
          { status: 409, headers: { 'content-type': 'application/problem+json' } },
        ),
    );
    const result = await createPageRequest({ path: 'untitled.md' });
    expect(result).toEqual({
      ok: false,
      error: {
        kind: 'http',
        status: 409,
        title: 'A file named untitled already exists',
        nameTaken: true,
      },
    });
  });

  it.each([null, {}, { documentPath: '' }, { documentPath: 42 }, ['doc'], 'doc'])(
    'rejects malformed success %j without retrying',
    async (body) => {
      stubFetch(async () => Response.json(body));
      expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
        ok: false,
        error: { kind: 'unconfirmed' },
      });
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['', '<html>success</html>'])(
    'rejects non-JSON success without retrying',
    async (body) => {
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      stubFetch(async () => new Response(body));
      expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
        ok: false,
        error: { kind: 'unconfirmed' },
      });
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it('treats an unreadable successful response as invalid without retrying', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const aborted = new DOMException('Aborted', 'AbortError');
    const response = Response.json({ documentPath: 'committed.md' });
    vi.spyOn(response, 'json').mockRejectedValue(aborted);
    stubFetch(async () => response);
    expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
      ok: false,
      error: { kind: 'unconfirmed' },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^\[create-page-request\]/), aborted);
  });

  it('leaves the HTTP title absent when the rejection names none', async () => {
    stubFetch(async () => Response.json({}, { status: 500 }));
    expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
      ok: false,
      error: { kind: 'http', status: 500 },
    });
  });

  it.each([
    ['a request timeout', () => new Response(null, { status: 408 })],
    ['a bad gateway', () => new Response('not json', { status: 502 })],
    [
      'a problem body',
      () =>
        Response.json(
          {
            type: 'urn:openknowledge:error:api-timeout',
            title: 'Could not confirm the change. Check Files before trying again.',
            status: 504,
          },
          { status: 504, headers: { 'content-type': 'application/problem+json' } },
        ),
    ],
    [
      'a body that is not JSON',
      () => new Response('<html>Gateway Timeout</html>', { status: 504 }),
    ],
  ])(
    'keeps a create the server could not confirm, answered with %s, uncertain once its retries are used',
    async (_name, answer) => {
      vi.useFakeTimers();
      stubFetch(async () => answer());
      const created = createPageRequest({ path: 'untitled.md' });
      await vi.runAllTimersAsync();
      expect(await created).toEqual({ ok: false, error: { kind: 'unconfirmed' } });
      expect(fetch).toHaveBeenCalledTimes(4);
    },
  );

  it('resends a standalone create whose answer was lost with the same key', async () => {
    vi.useFakeTimers();
    const sent: unknown[] = [];
    const queue = [
      () => new Response('<html>Gateway Timeout</html>', { status: 504 }),
      () => Response.json({ documentPath: 'untitled.md' }),
    ];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_path: string, init?: RequestInit) => {
        sent.push(JSON.parse(String(init?.body)));
        return (queue.shift() ?? (() => Response.json({ documentPath: 'untitled 2.md' })))();
      }),
    );
    const created = createPageRequest({ path: 'untitled.md' });
    await vi.runAllTimersAsync();
    expect(await created).toEqual({ ok: true, path: 'untitled.md' });
    expect(sent[0]).toEqual({ path: 'untitled.md', idempotencyKey: expect.any(String) });
    expect(sent).toEqual([sent[0], sent[0]]);
  });

  it.each([{}, { madeDuringSetup: true } as const])(
    'lets a caller managing retries %j see a timeout before a later name collision',
    async (options) => {
      vi.useFakeTimers();
      const send = vi
        .fn<typeof fetch>()
        .mockResolvedValueOnce(new Response(null, { status: 504 }))
        .mockResolvedValueOnce(
          Response.json(
            {
              type: 'urn:openknowledge:error:document-already-exists',
              title: 'Taken',
            },
            { status: 409 },
          ),
        );
      vi.stubGlobal('fetch', send);
      const attempt = { ...options, callerManagedKey: 'key-of-this-new-page' };
      const first = createPageRequest({ path: 'untitled.md' }, undefined, attempt);

      await vi.runAllTimersAsync();
      expect(await first).toEqual({ ok: false, error: { kind: 'unconfirmed' } });
      expect(send).toHaveBeenCalledTimes(1);
      expect(await createPageRequest({ path: 'untitled.md' }, undefined, attempt)).toMatchObject({
        ok: false,
        error: { kind: 'http', status: 409, nameTaken: true },
      });
      for (const [, request] of send.mock.calls)
        expect(JSON.parse(String(request?.body))).toEqual({
          path: 'untitled.md',
          idempotencyKey: attempt.callerManagedKey,
        });
    },
  );

  it.each([429, 503])(
    'passes on how long a %i answer asks to wait before sending again',
    async (status) => {
      stubFetch(
        async () =>
          new Response(JSON.stringify({ title: 'Busy' }), {
            status,
            headers: { 'content-type': 'application/problem+json', 'Retry-After': '20' },
          }),
      );
      const result = await createPageRequest({ path: 'untitled.md' });
      expect(result).toEqual({
        ok: false,
        error: { kind: 'http', status, title: 'Busy', retryAfterMs: 20_000 },
      });
    },
  );

  it("cuts off an attempt that stalls once the caller's signal fires, as an answer that may have been applied", async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_path: string, init?: RequestInit) =>
          new Promise<Response>((_resolve, reject) => {
            const stop = () => reject(init?.signal?.reason);
            if (init?.signal?.aborted) stop();
            init?.signal?.addEventListener('abort', stop, { once: true });
          }),
      ),
    );
    const attempt = new AbortController();
    const created = createPageRequest({ path: 'untitled.md' }, undefined, {
      signal: attempt.signal,
    });
    attempt.abort(new DOMException('The attempt took too long', 'TimeoutError'));
    await vi.runAllTimersAsync();
    expect(await created).toEqual({ ok: false, error: { kind: 'network' } });
  });

  it('logs schema failure without exposing response content', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    stubFetch(async () => Response.json({ documentPath: { secret: 'private content' } }));
    expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
      ok: false,
      error: { kind: 'unconfirmed' },
    });
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      '[create-page-request] invalid success response:',
      { bodyType: 'object', issues: [{ code: 'invalid_type', path: ['documentPath'] }] },
    );
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('sends the path and trusts the server name', async () => {
    stubFetch(async () => Response.json({ documentPath: 'server/chosen.mdx', extra: true }));
    expect(await createPageRequest({ path: 'requested.mdx' })).toEqual({
      ok: true,
      path: 'server/chosen.mdx',
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith('brain:createPage', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: expect.any(String),
      signal: undefined,
    });
    const [, init] = vi.mocked(fetch).mock.calls[0] ?? [];
    expect(JSON.parse(String(init?.body))).toEqual({
      path: 'requested.mdx',
      idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
  });

  it('keeps HTTP rejection distinct when its body is malformed', async () => {
    stubFetch(async () => new Response('not json', { status: 400 }));
    expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
      ok: false,
      error: { kind: 'http', status: 400, title: expect.stringContaining('HTTP 400') },
    });
  });

  it('comes back as a result rather than throwing when fetch rejects, as a create that may have been applied', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.useFakeTimers();
    vi.stubGlobal('navigator', { onLine: true });
    stubFetch(async () => {
      throw new TypeError('Failed to fetch');
    });
    const result = createPageRequest({ path: 'untitled.md' });
    await vi.runAllTimersAsync();
    expect(await result).toEqual({ ok: false, error: { kind: 'network' } });
  });

  it('says a create was not sent when the browser was offline as it tried', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal('navigator', { onLine: false });
    noteServerLost();
    stubFetch(async () => {
      throw new TypeError('Failed to fetch');
    });
    expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
      ok: false,
      error: { kind: 'network', notSent: true },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('page creation through brain authorization', () => {
  afterEach(() => {
    setBrowserBrainId(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function brainFetch(response: Response) {
    transportMode.real = true;
    const transport = vi.fn<typeof fetch>().mockImplementation(async () => response.clone());
    vi.stubGlobal('window', {
      Event: globalThis.Event,
      fetch: transport,
      dispatchEvent: vi.fn(() => true),
      location: { origin: 'https://cloud.example', pathname: '/my-workspace/my-project/' },
    });
    setBrowserBrainId('12345678-1234-4234-8234-123456789012');
    bindBrowserBrainPrincipal({
      id: 'account-a',
      display_name: 'A',
      display_email: '',
      source: 'synthesized',
      createdAt: '2026-09-21T00:00:00.000Z',
      ...brainCapabilities({ kind: 'role', role: 'editor', workspaceReadOnly: false }),
    });
    const onBrainUnauthorized = vi.fn();
    const onBrainAuthorized = vi.fn();
    const onBrainAccountChanged = vi.fn();
    installClientFetchWrapper({
      onBrainUnauthorized,
      onBrainAuthorized,
      onBrainAccountChanged,
    });
    vi.stubGlobal('fetch', window.fetch);
    return {
      transport,
      onBrainUnauthorized,
      onBrainAuthorized,
      onBrainAccountChanged,
    };
  }

  it('scopes creation with the bound account', async () => {
    const { transport, onBrainAuthorized } = brainFetch(
      Response.json({ document: { path: 'server/chosen.mdx' } }),
    );
    expect(await createPageRequest({ path: 'notes/requested.mdx' })).toEqual({
      ok: true,
      path: 'server/chosen.mdx',
    });
    expect(transport).toHaveBeenCalledExactlyOnceWith(
      'https://cloud.example/my-workspace/my-project/v1/brains/12345678-1234-4234-8234-123456789012/documents',
      expect.objectContaining({
        method: 'POST',
        headers: expect.any(Headers),
        body: expect.any(String),
      }),
    );
    expect(JSON.parse(String(transport.mock.calls[0]?.[1]?.body))).toEqual({
      content: '',
      path: 'notes/requested.mdx',
      idempotencyKey: expect.any(String),
    });
    const headers = new Headers(transport.mock.calls[0]?.[1]?.headers);
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('openknowledge-expected-principal-id')).toBe('account-a');
    expect(headers.get('openknowledge-client-protocol')).toBe('2');
    expect(onBrainAuthorized).not.toHaveBeenCalled();
  });

  it('keeps authorized malformed success uncertain without retrying', async () => {
    const { transport, onBrainAuthorized } = brainFetch(Response.json({}));
    expect(await createPageRequest({ path: 'notes/new.md' })).toEqual({
      ok: false,
      error: { kind: 'unconfirmed' },
    });
    expect(transport).toHaveBeenCalledOnce();
    expect(onBrainAuthorized).not.toHaveBeenCalled();
  });

  it.each([
    { status: 401, title: 'Sign in required', authError: '' },
    { status: 403, title: 'Project access denied', authError: '' },
    { status: 409, title: 'Account changed', authError: 'principal_mismatch' },
  ])(
    'preserves authorization rejection $status without retrying',
    async ({ status, title, authError }) => {
      const { transport, onBrainUnauthorized, onBrainAuthorized, onBrainAccountChanged } =
        brainFetch(
          Response.json(
            {
              code: status === 401 ? 'UNAUTHORIZED' : status === 403 ? 'FORBIDDEN' : 'CONFLICT',
              message: title,
            },
            { status, headers: { 'openknowledge-auth-error': authError } },
          ),
        );
      expect(await createPageRequest({ path: 'notes/new.md' })).toEqual({
        ok: false,
        error: { kind: 'http', status, title },
      });
      expect(transport).toHaveBeenCalledOnce();
      expect(onBrainAuthorized).not.toHaveBeenCalled();
      expect(onBrainUnauthorized.mock.calls).toEqual(
        status === 401 ? [['/my-workspace/my-project']] : [],
      );
      expect(onBrainAccountChanged).toHaveBeenCalledTimes(status === 409 ? 1 : 0);
    },
  );
});

describe('page creation while the workspace is over a storage limit', () => {
  afterEach(() => {
    setBrowserBrainId(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function createRequestsSent() {
    return vi
      .mocked(fetch)
      .mock.calls.filter(([input]) => String(input).endsWith('brain:createPage')).length;
  }

  it('refuses an Editor out of storage for documents without asking the server', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ documentPath: 'untitled.md' })),
    );
    setBrowserBrainId('12345678-1234-4234-8234-123456789012');
    bindBrowserBrainPrincipal(brainPrincipalOverStorageLimit('editor', 'documentStorage'));

    expect(await createPageRequest({ path: 'untitled.md' })).toEqual({
      ok: false,
      error: { kind: 'http', status: 507, outOfStorage: true },
    });
    expect(createRequestsSent()).toBe(0);
  });
});

describe('pages created here', () => {
  beforeEach(() => {
    takePagesCreatedHere();
  });

  afterEach(() => {
    takePagesCreatedHere();
    vi.unstubAllGlobals();
  });

  function stubFetch(impl: () => Promise<Response>) {
    vi.stubGlobal('fetch', vi.fn(impl));
  }

  it('records a created page so an open tab under its name stays on the page', async () => {
    stubFetch(async () => Response.json({ documentPath: 'guide/README.md' }));
    await createPageRequest({ path: 'guide/README.md' });
    expect(takePagesCreatedHere()).toEqual(new Set(['guide/README.md']));
  });

  async function freshCreate() {
    vi.resetModules();
    return {
      ...(await import('./create-page-request')),
      ...(await import('./proactive-cards-store')),
    };
  }

  it('counts a created page', async () => {
    const fresh = await freshCreate();
    stubFetch(async () => Response.json({ documentPath: 'guide/created-here.md' }));
    await fresh.createPageRequest({ path: 'guide/created-here.md' });
    expect(fresh.proactiveCardsStore.getSnapshot().filesCreated).toBe(1);
  });

  it('counts a created text file', async () => {
    const fresh = await freshCreate();
    stubFetch(async () => Response.json({ documentPath: 'notes/run.sh' }));
    await fresh.createPageRequest({ path: 'notes/run.sh' });
    expect(fresh.proactiveCardsStore.getSnapshot().filesCreated).toBe(1);
  });

  it('counts every create, including one that reuses the name of a file renamed since', async () => {
    const fresh = await freshCreate();
    stubFetch(async () => Response.json({ documentPath: 'untitled.md' }));
    await fresh.createPageRequest({ path: 'untitled.md' });
    await fresh.createPageRequest({ path: 'untitled.md' });
    expect(fresh.proactiveCardsStore.getSnapshot().filesCreated).toBe(2);
  });

  it('does not record notes/run.sh, which the server creates as a text document', async () => {
    stubFetch(async () => Response.json({ documentPath: 'notes/run.sh' }));
    await createPageRequest({ path: 'notes/run.sh' });
    expect(takePagesCreatedHere()).toEqual(new Set());
  });

  it('does not record a page whose create finished after a brain switch', async () => {
    const scopeBefore = getBrainScope();
    stubFetch(async () => {
      switchBrainScope({ brainPath: '/other/project' });
      return Response.json({ documentPath: 'guide/README.md' });
    });
    await createPageRequest({ path: 'guide/README.md' });
    const recorded = takePagesCreatedHere();
    switchBrainScope(scopeBefore);
    expect(recorded).toEqual(new Set());
  });
});
