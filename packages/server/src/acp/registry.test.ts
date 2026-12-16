import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { stdSerializers } from 'pino';
import type { Dispatcher } from 'undici';
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { getLogger } from '../logger.ts';
import {
  expectTunnelledThrough,
  startTunnelRecorder,
  stubProxyEnv,
} from './env-proxy.test-helper.ts';
import {
  ACP_AGENT_EDITOR_IDS,
  AcpRegistry,
  FEATURED_AGENT_IDS,
  loadTestAgents,
  normalizeAgentDisplayName,
  registryPlatformKey,
  testAgentsFileFromEnv,
  testRegistryFileFromEnv,
} from './registry.ts';

const log = getLogger('acp-registry-test');

describe('per-agent tables', () => {
  test('features the same six agents in the same display order', () => {
    expect(FEATURED_AGENT_IDS).toEqual([
      'claude-acp',
      'codex-acp',
      'gemini',
      'cursor',
      'github-copilot-cli',
      'opencode',
    ]);
  });

  test('maps the same four agents to the editor wiring their harness loads', () => {
    expect(ACP_AGENT_EDITOR_IDS).toEqual({
      'claude-acp': 'claude',
      'codex-acp': 'codex',
      opencode: 'opencode',
      'pi-acp': 'pi',
    });
  });

  test('leaves cursor unmapped, so session setup keeps injecting for it', () => {
    expect(ACP_AGENT_EDITOR_IDS.cursor).toBeUndefined();
  });
});

const GEMINI = {
  id: 'gemini',
  name: 'Gemini CLI',
  version: '1.0.0',
  license: 'Apache-2.0',
  distribution: { npx: { package: '@google/gemini-cli@1.0.0', args: ['--acp'] } },
};

const READABLE_CATALOG = JSON.stringify({ version: 1, agents: [GEMINI] });

const CATALOG = JSON.stringify({
  version: 1,
  agents: [
    GEMINI,
    { id: 'broken' },
    {
      id: 'string-args',
      name: 'String Args',
      version: '1.0.0',
      distribution: { npx: { package: 'string-args@1.0.0', args: '--acp' } },
    },
  ],
});

let dirs: string[] = [];
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), 'acp-registry-test-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

async function catalogDispatcher(): Promise<Dispatcher | undefined> {
  const dispatchers: (Dispatcher | undefined)[] = [];
  await new AcpRegistry({
    localDir: tmp(),
    log,
    fetchImpl: async (_url, init?: RequestInit & { dispatcher?: Dispatcher }) => {
      dispatchers.push(init?.dispatcher);
      return new Response(READABLE_CATALOG, { status: 200 });
    },
  }).getCatalog();
  expect(dispatchers).toHaveLength(1);
  return dispatchers[0];
}

describe('AcpRegistry', () => {
  test('parses the catalog, drops malformed entries and logs their ids, writes the disk cache', async () => {
    const warn = vi.spyOn(log, 'warn');
    onTestFinished(() => warn.mockRestore());
    const localDir = tmp();
    const registry = new AcpRegistry({
      localDir,
      log,
      fetchImpl: (async () => new Response(CATALOG, { status: 200 })) as typeof fetch,
    });
    const result = await registry.getCatalog();
    expect(result.stale).toBe(false);
    expect(result.agents.map((a) => a.id)).toEqual(['gemini']);
    expect(warn).toHaveBeenCalledWith(
      { source: expect.stringMatching(/^https:\/\//), skipped: ['broken', 'string-args'] },
      expect.stringContaining('skipped registry agents'),
    );
    const cached = await Bun.file(join(localDir, 'acp-registry-cache.json')).text();
    expect(cached).toBe(CATALOG);
  });

  test('a catalog in which no agent is readable keeps the saved copy, and each warning names its catalog', async () => {
    const warn = vi.spyOn(log, 'warn');
    onTestFinished(() => warn.mockRestore());
    const localDir = tmp();
    writeFileSync(join(localDir, 'acp-registry-cache.json'), CATALOG);
    const unreadable = JSON.stringify({ version: 1, agents: [{ id: 'broken' }] });
    const registry = new AcpRegistry({
      localDir,
      log,
      fetchImpl: (async () => new Response(unreadable, { status: 200 })) as typeof fetch,
    });
    const result = await registry.getCatalog();
    expect(result).toMatchObject({ stale: true, agents: [{ id: 'gemini' }] });
    expect(readFileSync(join(localDir, 'acp-registry-cache.json'), 'utf8')).toBe(CATALOG);
    expect(warn).toHaveBeenCalledWith(
      { source: join(localDir, 'acp-registry-cache.json'), skipped: ['broken', 'string-args'] },
      expect.stringContaining('skipped registry agents'),
    );
  });

  test('uses the Claude display name in the catalog while keeping other names', async () => {
    const catalog = {
      agents: [
        { id: 'claude-acp', name: 'Claude Agent', version: '1.0.0', distribution: {} },
        { id: 'codex-acp', name: 'Codex', version: '1.0.0', distribution: {} },
      ],
    };
    const registry = new AcpRegistry({
      localDir: tmp(),
      log,
      fetchImpl: async () => Response.json(catalog),
    });
    const { agents } = await registry.getCatalog();
    expect(agents.map(({ id, name }) => [id, name])).toEqual([
      ['claude-acp', 'Claude'],
      ['codex-acp', 'Codex'],
    ]);
    expect(await registry.getAgent('claude-acp')).toMatchObject({ name: 'Claude' });
  });

  test('serves the disk cache when the CDN is unreachable', async () => {
    const localDir = tmp();
    writeFileSync(join(localDir, 'acp-registry-cache.json'), CATALOG);
    const registry = new AcpRegistry({
      localDir,
      log,
      fetchImpl: (async () => {
        throw new Error('offline');
      }) as typeof fetch,
    });
    const result = await registry.getCatalog();
    expect(result.stale).toBe(true);
    expect(result.agents[0]?.id).toBe('gemini');
  });

  test('with a shared cache dir, writes the copy there instead of the brain', async () => {
    const localDir = tmp();
    const sharedCacheDir = join(tmp(), 'agents');
    const registry = new AcpRegistry({
      localDir,
      sharedCacheDir,
      log,
      fetchImpl: (async () => new Response(CATALOG, { status: 200 })) as typeof fetch,
    });
    await registry.getCatalog();
    expect(readFileSync(join(sharedCacheDir, 'acp-registry-cache.json'), 'utf8')).toBe(CATALOG);
    expect(existsSync(join(localDir, 'acp-registry-cache.json'))).toBe(false);
  });

  test('a brain never fetched online serves the copy another brain saved', async () => {
    const sharedCacheDir = tmp();
    const offline = (async () => {
      throw new Error('offline');
    }) as typeof fetch;
    await new AcpRegistry({
      localDir: tmp(),
      sharedCacheDir,
      log,
      fetchImpl: (async () => new Response(CATALOG, { status: 200 })) as typeof fetch,
    }).getCatalog();
    const result = await new AcpRegistry({
      localDir: tmp(),
      sharedCacheDir,
      log,
      fetchImpl: offline,
    }).getCatalog();
    expect(result.stale).toBe(true);
    expect(result.agents.map((a) => a.id)).toEqual(['gemini']);
  });

  test('offline, answers from the saved copy for a minute before trying the registry again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const localDir = tmp();
    writeFileSync(join(localDir, 'acp-registry-cache.json'), CATALOG);
    const fetchImpl = vi.fn(async () => {
      throw new Error('offline');
    });
    const registry = new AcpRegistry({ localDir, log, fetchImpl: fetchImpl as typeof fetch });

    await registry.getCatalog();
    await registry.getAgent('gemini');
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(61_000);
    const result = await registry.getCatalog();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ stale: true, agents: [{ id: 'gemini' }] });
  });

  test('a read that accepts an expired copy gets it at once, and a read that needs a fresh copy joins the same refresh', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const refreshed = JSON.stringify({
      version: 1,
      agents: [{ ...JSON.parse(CATALOG).agents[0], version: '2.0.0' }],
    });
    const heldFetch = Promise.withResolvers<Response>();
    const fetchStarted = Promise.withResolvers<void>();
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async () => new Response(CATALOG, { status: 200 }))
      .mockImplementationOnce(() => {
        fetchStarted.resolve();
        return heldFetch.promise;
      });
    const registry = new AcpRegistry({ localDir: tmp(), log, fetchImpl });
    await registry.getCatalog();

    vi.advanceTimersByTime(61 * 60_000);
    let answered: string | undefined;
    void registry.getAgent('gemini', { serveExpired: true }).then((agent) => {
      answered = agent?.version;
    });
    await fetchStarted.promise;
    await new Promise((resolve) => setImmediate(resolve));
    expect(answered).toBe('1.0.0');
    const fresh = registry.getAgent('gemini');
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    heldFetch.resolve(new Response(refreshed, { status: 200 }));
    await expect(fresh).resolves.toMatchObject({ version: '2.0.0' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  test('an expired copy whose background refresh fails keeps answering, and the registry is not asked again for a minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementationOnce(async () => new Response(CATALOG, { status: 200 }))
      .mockImplementation(async () => {
        throw new Error('offline');
      });
    const registry = new AcpRegistry({ localDir: tmp(), log, fetchImpl });
    await registry.getCatalog();

    vi.advanceTimersByTime(61 * 60_000);
    await expect(registry.getAgent('gemini', { serveExpired: true })).resolves.toMatchObject({
      id: 'gemini',
    });
    await expect.poll(async () => (await registry.getCatalog()).stale).toBe(true);
    vi.advanceTimersByTime(59_000);
    await expect(registry.getAgent('gemini')).resolves.toMatchObject({ id: 'gemini' });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  test('with a shared cache dir, offline reads the saved copy only from the shared cache dir', async () => {
    const localDir = tmp();
    const sharedCacheDir = tmp();
    writeFileSync(join(localDir, 'acp-registry-cache.json'), CATALOG);
    const registry = new AcpRegistry({
      localDir,
      sharedCacheDir,
      log,
      fetchImpl: (async () => {
        throw new Error('offline');
      }) as typeof fetch,
    });

    await expect(registry.getCatalog()).rejects.toThrow('offline');
    await expect(registry.getAgent('gemini', { ignoreCachedFailure: true })).rejects.toThrow(
      'offline',
    );

    writeFileSync(join(sharedCacheDir, 'acp-registry-cache.json'), CATALOG);
    await expect(registry.getAgent('gemini', { ignoreCachedFailure: true })).resolves.toMatchObject(
      { id: 'gemini' },
    );
  });

  test('offline with no saved copy, fails fast for a minute before trying the registry again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new Error('offline');
    });
    const registry = new AcpRegistry({ localDir: tmp(), log, fetchImpl });

    await expect(registry.getCatalog()).rejects.toThrow('offline');
    vi.advanceTimersByTime(59_000);
    await expect(registry.getAgent('gemini')).rejects.toThrow('offline');
    await expect(registry.getCatalog()).rejects.toThrow('offline');
    expect(fetchImpl).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(2_000);
    fetchImpl.mockImplementation(async () => new Response(CATALOG, { status: 200 }));
    const result = await registry.getCatalog();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ stale: false, agents: [{ id: 'gemini' }] });
  });

  test('a request that ignores the cached failure asks the registry again within the minute', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const fetchImpl = vi.fn<typeof fetch>(async () => {
      throw new Error('offline');
    });
    const registry = new AcpRegistry({ localDir: tmp(), log, fetchImpl });

    await expect(registry.getCatalog()).rejects.toThrow('offline');
    await expect(registry.getAgent('gemini', { ignoreCachedFailure: true })).rejects.toThrow(
      'offline',
    );
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    await expect(registry.getCatalog()).rejects.toThrow('offline');
    expect(fetchImpl).toHaveBeenCalledTimes(2);

    fetchImpl.mockImplementation(async () => new Response(CATALOG, { status: 200 }));
    const agent = await registry.getAgent('gemini', { ignoreCachedFailure: true });
    expect(agent?.id).toBe('gemini');
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    await expect(registry.getCatalog()).resolves.toMatchObject({ stale: false });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  test('throws when offline with no cache', async () => {
    const registry = new AcpRegistry({
      localDir: tmp(),
      log,
      fetchImpl: (async () => {
        throw new Error('offline');
      }) as typeof fetch,
    });
    await expect(registry.getCatalog()).rejects.toThrow('offline');
  });

  test('dispatches the catalog request through the proxy the environment names', async () => {
    const proxy = await startTunnelRecorder();
    stubProxyEnv(proxy.url);

    await expectTunnelledThrough(await catalogDispatcher(), proxy);
  });

  test('an unusable http_proxy does not disable a usable HTTPS_PROXY', async () => {
    const proxy = await startTunnelRecorder();
    stubProxyEnv(proxy.url);
    vi.stubEnv('http_proxy', 'socks5://proxy.corp:1080');
    vi.stubEnv('HTTP_PROXY', 'socks5://proxy.corp:1080');

    await expectTunnelledThrough(await catalogDispatcher(), proxy);
  });

  test('treats a proxy value without a scheme as an http:// proxy', async () => {
    const proxy = await startTunnelRecorder();
    stubProxyEnv(proxy.url.replace('http://', ''));

    await expectTunnelledThrough(await catalogDispatcher(), proxy);
  });

  test('falls back to HTTP_PROXY when no HTTPS proxy is set', async () => {
    const proxy = await startTunnelRecorder();
    stubProxyEnv(proxy.url);
    for (const name of ['https_proxy', 'HTTPS_PROXY', 'http_proxy']) vi.stubEnv(name, undefined);

    await expectTunnelledThrough(await catalogDispatcher(), proxy);
  });

  test.each(['0', 'false'])(
    'NODE_USE_ENV_PROXY=%s keeps the catalog request off the proxy',
    async (mode) => {
      stubProxyEnv('http://127.0.0.1:9');
      vi.stubEnv('NODE_USE_ENV_PROXY', mode);

      expect(await catalogDispatcher()).toBeUndefined();
    },
  );

  test.each(['socks5://proxy.corp:1080', 'ftp://proxy.corp:21'])(
    'a proxy value %s leaves the catalog request direct and names the variable',
    async (value) => {
      stubProxyEnv(value);
      const warn = vi.spyOn(log, 'warn');
      onTestFinished(() => warn.mockRestore());
      const fetchImpl = vi.fn<typeof fetch>(
        async () => new Response(READABLE_CATALOG, { status: 200 }),
      );

      const result = await new AcpRegistry({ localDir: tmp(), log, fetchImpl }).getCatalog();

      expect(result).toMatchObject({ stale: false, agents: [{ id: 'gemini' }] });
      expect(fetchImpl).toHaveBeenCalledTimes(1);
      expect(fetchImpl.mock.calls[0]?.[1]).toMatchObject({ dispatcher: undefined });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[1]).toContain('https_proxy');
    },
  );

  test('an unusable proxy value is not written to the log', async () => {
    stubProxyEnv('http://user:s3cr#t@proxy.corp:3128');
    const warn = vi.spyOn(log, 'warn');
    onTestFinished(() => warn.mockRestore());

    await new AcpRegistry({
      localDir: tmp(),
      log,
      fetchImpl: async () => new Response(READABLE_CATALOG),
    }).getCatalog();

    const logged = warn.mock.calls
      .map(
        ([data, message]) =>
          `${JSON.stringify(data, (_key, value) =>
            value instanceof Error ? stdSerializers.err(value) : value,
          )} ${message}`,
      )
      .join('\n');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(logged).toContain('https_proxy is not a usable proxy URL');
    expect(logged).not.toContain('s3cr');
  });
});

describe('normalizeAgentDisplayName', () => {
  test('title-cases a fully lowercase name', () => {
    expect(normalizeAgentDisplayName('cursor', 'cursor')).toBe('Cursor');
    expect(normalizeAgentDisplayName('qwen-code', 'qwen code')).toBe('Qwen Code');
  });

  test('keeps branded capitalization verbatim', () => {
    expect(normalizeAgentDisplayName('github-copilot-cli', 'GitHub Copilot')).toBe(
      'GitHub Copilot',
    );
    expect(normalizeAgentDisplayName('vtcode', 'VT Code')).toBe('VT Code');
    expect(normalizeAgentDisplayName('sigit', 'siGit Code')).toBe('siGit Code');
    expect(normalizeAgentDisplayName('pi-acp', 'pi ACP')).toBe('pi ACP');
  });

  test('leaves intentionally-lowercase brands alone', () => {
    expect(normalizeAgentDisplayName('goose', 'goose')).toBe('goose');
    expect(normalizeAgentDisplayName('fast-agent', 'fast-agent')).toBe('fast-agent');
    expect(normalizeAgentDisplayName('crow-cli', 'crow-cli')).toBe('crow-cli');
  });

  test('falls back to the id for an empty name', () => {
    expect(normalizeAgentDisplayName('cursor', '   ')).toBe('cursor');
  });

  test('applies at catalog ingest so every consumer sees one spelling', async () => {
    const payload = JSON.stringify({
      agents: [
        { id: 'cursor', name: 'cursor', version: '1.0.0', distribution: {} },
        { id: 'github-copilot-cli', name: 'GitHub Copilot', version: '1.0.0', distribution: {} },
        { id: 'goose', name: 'goose', version: '1.0.0', distribution: {} },
      ],
    });
    const registry = new AcpRegistry({
      localDir: tmp(),
      log,
      fetchImpl: (async () => new Response(payload, { status: 200 })) as typeof fetch,
    });
    const { agents } = await registry.getCatalog();
    expect(agents.map((a) => a.name)).toEqual(['Cursor', 'GitHub Copilot', 'goose']);
  });
});

describe('test registry file', () => {
  const catalog = (id: string) =>
    JSON.stringify({ agents: [{ id, name: id, version: '1.0.0', distribution: {} }] });

  test('a network refresh that ends after the file is read leaves the file agents known', async () => {
    const dir = tmp();
    const file = join(dir, 'registry.json');
    const firstFetch = Promise.withResolvers<Response>();
    const firstFetchStarted = Promise.withResolvers<void>();
    let fetches = 0;
    const registry = new AcpRegistry({
      localDir: dir,
      log,
      catalogFile: file,
      fetchImpl: (async () => {
        fetches += 1;
        firstFetchStarted.resolve();
        return fetches > 1 ? new Response(catalog('cdn-agent')) : firstFetch.promise;
      }) as typeof fetch,
    });

    const fromNetwork = registry.getCatalog();
    await firstFetchStarted.promise;
    writeFileSync(file, catalog('file-agent'));
    expect((await registry.getCatalog()).agents.map(({ id }) => id)).toEqual(['file-agent']);
    firstFetch.resolve(new Response(catalog('cdn-agent')));
    await fromNetwork;
    expect(registry.knownAgent('file-agent')?.id).toBe('file-agent');

    rmSync(file);
    expect((await registry.getCatalog()).agents.map(({ id }) => id)).toEqual(['cdn-agent']);
    expect(registry.knownAgent('file-agent')).toBeUndefined();
  });
});

describe('new agent versions', () => {
  const entry = (id: string, version: string) => ({ id, name: id, version, distribution: {} });
  const fileRegistry = () => {
    const dir = tmp();
    const file = join(dir, 'registry.json');
    const registry = new AcpRegistry({ localDir: dir, log, catalogFile: file });
    const reported: string[][] = [];
    registry.onNewVersions((agents) =>
      reported.push(agents.map(({ id, version }) => `${id}@${version}`)),
    );
    const publish = (...agents: ReturnType<typeof entry>[]) =>
      writeFileSync(file, JSON.stringify({ agents }));
    return { registry, reported, publish };
  };

  test('reports a version that changed since an earlier catalog, once', async () => {
    const { registry, reported, publish } = fileRegistry();
    publish(entry('a', '1.0.0'), entry('b', '1.0.0'));
    await registry.getCatalog();
    publish(entry('a', '1.1.0'), entry('b', '1.0.0'), entry('c', '1.0.0'));
    await registry.getCatalog();
    await registry.getCatalog();

    expect(reported).toEqual([['a@1.1.0']]);
  });

  test('reads only the first entry of an agent listed twice', async () => {
    const { registry, reported, publish } = fileRegistry();
    publish(entry('a', '1.0.0'), entry('a', '2.0.0'));
    await registry.getCatalog();
    await registry.getCatalog();
    publish(entry('a', '1.1.0'), entry('a', '2.0.0'));
    await registry.getCatalog();

    expect(reported).toEqual([['a@1.1.0']]);
  });
});

describe('test agents', () => {
  test.each([
    ['OK_TEST_ACP_AGENTS_FILE', testAgentsFileFromEnv],
    ['OK_TEST_ACP_REGISTRY_FILE', testRegistryFileFromEnv],
  ])('the %s env file is honored only inside a marked test sandbox', (name, fromEnv) => {
    const outside = join(tmp(), 'agents.json');
    expect(fromEnv({ [name]: outside })).toBeUndefined();
    const sandbox = tmp();
    writeFileSync(join(sandbox, LOCAL_HOST_SANDBOX_MARKER), '');
    const inside = join(sandbox, 'local', 'agents.json');
    expect(fromEnv({ [name]: inside })).toBe(inside);
    expect(fromEnv({})).toBeUndefined();
  });

  test('a missing file holds no agents and a malformed one names itself', async () => {
    const dir = tmp();
    expect(await loadTestAgents(join(dir, 'absent.json'))).toEqual([]);
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, JSON.stringify([{ id: 'x' }]));
    await expect(loadTestAgents(bad)).rejects.toThrow(bad);
  });
});

describe('registryPlatformKey', () => {
  test('returns a supported key on this host', () => {
    expect(registryPlatformKey()).toMatch(/^(darwin|linux|windows)-(aarch64|x86_64)$/);
  });
});
