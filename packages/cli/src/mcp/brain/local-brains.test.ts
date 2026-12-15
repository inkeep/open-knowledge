import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import {
  acquireServerLock,
  markServerLockDraining,
  readServerLock,
  releaseServerLock,
  resolveLockDir,
  updateServerLockPort,
} from '@inkeep/openknowledge-server';
import { listFederatedBrains } from '@inkeep/openknowledge-server/brain-forwarding';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { writeSyncedFolderRegistry } from '../../brain/synced-folder-registry.test-helper.ts';
import { createFederatedLocalBrains } from './federated-brains.ts';
import { createLocalBrains, probeBrainHost } from './local-brains.ts';
import { findStartupFolder } from './starting-place.ts';

describe('MCP startup folder discovery', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(resolve(tmpdir(), 'ok-mcp-startup-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  test('a synced folder holding a project config is not offered as a folder, in any spelling of its path', async () => {
    const folder = resolve(tmpDir, 'Synced');
    mkdirSync(resolve(folder, '.openknowledge'), { recursive: true });
    writeFileSync(resolve(folder, '.openknowledge', 'config.yml'), '', 'utf-8');
    const stateRoot = resolve(tmpDir, 'state');
    writeSyncedFolderRegistry(stateRoot, [
      { folder, projectUrl: 'https://cloud.invalid/projects/cloud-id' },
    ]);
    expect(findStartupFolder(folder, stateRoot)).toBeUndefined();
    const respelled = resolve(tmpDir, 'SYNCED');
    if (existsSync(respelled)) expect(findStartupFolder(respelled, stateRoot)).toBeUndefined();
  });

  test.each([
    ['a host serving its first open', 4321, false, undefined],
    ['no host', undefined, false, 'folder'],
    ['a host that is stopping', 4321, true, 'folder'],
    ['a host not yet listening', 0, false, 'folder'],
  ] as const)(
    'a brain folder with %s is offered as a folder to add only when no host serves it',
    async (_state, port, draining, offered) => {
      const folder = resolve(tmpDir, 'Handbook');
      mkdirSync(resolve(folder, '.openknowledge'), { recursive: true });
      writeFileSync(resolve(folder, '.openknowledge', 'config.yml'), '', 'utf-8');
      const lockDir = resolveLockDir(folder);
      if (port !== undefined) {
        acquireServerLock(lockDir, { port: 0, worktreeRoot: folder });
        if (port > 0) updateServerLockPort(lockDir, port, `http://127.0.0.1:${port}`);
        if (draining) markServerLockDraining(lockDir);
      }
      try {
        expect(findStartupFolder(folder, resolve(tmpDir, 'state'))).toBe(
          offered === 'folder' ? await realpath(folder) : undefined,
        );
      } finally {
        if (port !== undefined) releaseServerLock(lockDir);
      }
    },
  );

  test.each(['project.json', 'brain.json'])(
    'a brain folder whose locator is saved as %s is an imported brain, not a folder to add',
    (locator) => {
      const folder = resolve(tmpDir, 'Handbook');
      mkdirSync(resolve(folder, '.openknowledge', 'local'), { recursive: true });
      writeFileSync(resolve(folder, '.openknowledge', 'config.yml'), '', 'utf-8');
      writeFileSync(resolve(folder, '.openknowledge', 'local', locator), '{}', 'utf-8');
      expect(findStartupFolder(folder, resolve(tmpDir, 'state'))).toBeUndefined();
    },
  );

  test('a brain on a branch without its settings file is still recognised by its saved copy, not offered or passed over for a folder above it', () => {
    mkdirSync(resolve(tmpDir, '.openknowledge'), { recursive: true });
    writeFileSync(resolve(tmpDir, '.openknowledge', 'config.yml'), '', 'utf-8');
    const brain = resolve(tmpDir, 'Handbook');
    mkdirSync(resolve(brain, '.openknowledge', 'local'), { recursive: true });
    writeFileSync(resolve(brain, '.openknowledge', 'local', 'brain-settings.yml'), '', 'utf-8');
    writeFileSync(resolve(brain, '.openknowledge', 'local', 'brain.json'), '{}', 'utf-8');
    expect(findStartupFolder(brain, resolve(tmpDir, 'state'))).toBeUndefined();
  });

  test('a folder inside a brain starts from that brain', async () => {
    mkdirSync(resolve(tmpDir, '.openknowledge'), { recursive: true });
    writeFileSync(resolve(tmpDir, '.openknowledge', 'config.yml'), '', 'utf-8');
    const inner = resolve(tmpDir, 'notes');
    mkdirSync(inner);
    expect(findStartupFolder(inner)).toBe(await realpath(tmpDir));
  });
});

function localEntry() {
  return {
    kind: 'imported' as const,
    scope: 'this-device' as const,
    alias: 'notes',
    projectId: 'notes-id',
    directory: '/tmp/notes',
    databasePath: '/tmp/notes/project.sqlite',
    contentRoot: '/tmp/notes',
    projectRoot: '/tmp/notes',
    lockDir: '/tmp/notes/.openknowledge/local',
  };
}

function cloudEntry() {
  return {
    id: 'cloud:projects/cloud-notes',
    scope: 'this-device' as const,
    name: 'cloud-notes',
  };
}

test('a dropped view starts no starting-place question, even after the folder bindings change', async () => {
  const dir = await mkdtemp(resolve(tmpdir(), 'ok-mcp-dropped-'));
  let generation = 'first';
  const asked: string[] = [];
  const brains = createFederatedLocalBrains({
    startupCwd: dir,
    stateRoot: resolve(dir, 'state'),
    discover: () => [],
    startingPlace: {
      ask: async (cwd) => {
        asked.push(cwd);
        return { cwd };
      },
      generation: () => generation,
    },
  });
  try {
    await brains.current();
    const before = asked.length;
    await brains.close();
    generation = 'second';

    await brains.current();

    expect(asked).toHaveLength(before);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a starting-place question that did not answer is asked again, so the next call finds the brain at the working directory', async () => {
  const dir = await realpath(await mkdtemp(resolve(tmpdir(), 'ok-mcp-unanswered-')));
  const answers: (string | undefined)[] = [undefined];
  const brains = createFederatedLocalBrains({
    startupCwd: dir,
    stateRoot: resolve(dir, 'state'),
    discover: () => [{ ...localEntry(), directory: dir, contentRoot: dir, projectRoot: dir }],
    startingPlace: {
      ask: async (cwd) => {
        const answer = answers.length > 0 ? answers.shift() : cwd;
        return answer === undefined ? undefined : { cwd: answer };
      },
      generation: () => 'unchanged',
    },
  });
  try {
    expect(await brains.current()).toMatchObject({ id: 'notes-id', name: 'notes' });
  } finally {
    await brains.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('local brain listing does not wait for an unavailable Cloud catalog', async () => {
  const refresh = Promise.withResolvers<readonly never[]>();
  const refreshSettled = Promise.withResolvers<void>();
  const calls: { readonly signIn?: string }[] = [];
  const localReady = Promise.withResolvers<void>();
  const brains = createFederatedLocalBrains({
    deferRemoteCatalog: true,
    discover: () => {
      localReady.resolve();
      return [localEntry()];
    },
    cloud: {
      owns: () => false,
      list: (options) => {
        calls.push(options ?? {});
        return refresh.promise.finally(() => refreshSettled.resolve()).then(() => []);
      },
      notice: () => undefined,
      complete: () => false,
      settled: () => undefined,
      outcomeId: () => 0,
      committed: () => [],
      bound: () => undefined,
      snapshot: () => ({
        reach: 'unknown' as const,
        listedAt: 1,
        origin: null,
        brains: [],
      }),
      call: async () => undefined,
    },
  });
  try {
    const first = brains.list({ fresh: true });
    const second = brains.list({ fresh: true });
    await localReady.promise;
    expect(await first).toEqual([
      expect.objectContaining({ id: 'notes-id', name: 'notes', scope: 'this-device' }),
    ]);
    expect(await second).toEqual([
      expect.objectContaining({ id: 'notes-id', name: 'notes', scope: 'this-device' }),
    ]);
    await Promise.resolve();
    expect(calls).toEqual([{ signIn: 'ask-again' }]);
    expect(brains.notices?.()).toContain(
      'Cloud brains are not listed yet: the catalog is still loading. Call `brains` again to include them.',
    );
    refresh.resolve([]);
    await refreshSettled.promise;
    await vi.waitFor(() =>
      expect(brains.notices?.()).not.toContain(
        'Cloud brains are not listed yet: the catalog is still loading. Call `brains` again to include them.',
      ),
    );
  } finally {
    await brains.close();
  }
});

test('deferred local listing does not expose cached Cloud brains after an unavailable refresh', async () => {
  const refresh = Promise.withResolvers<readonly never[]>();
  const localReady = Promise.withResolvers<void>();
  const brains = createFederatedLocalBrains({
    deferRemoteCatalog: true,
    discover: () => {
      localReady.resolve();
      return [localEntry()];
    },
    cloud: {
      owns: () => false,
      list: () => refresh.promise,
      notice: () => undefined,
      complete: () => false,
      settled: () => ({ reach: 'unavailable' as const, retryable: true }),
      outcomeId: () => 0,
      bound: () => undefined,
      committed: () => [],
      snapshot: () => ({
        reach: 'unavailable' as const,
        listedAt: 1,
        origin: null,
        brains: [{ backendId: 'cloud-notes', brain: cloudEntry() }],
      }),
      call: async () => undefined,
    },
  });
  try {
    const listing = brains.list({ fresh: false });
    await localReady.promise;
    expect(await listing).toEqual([
      expect.objectContaining({ id: 'notes-id', name: 'notes', scope: 'this-device' }),
    ]);
    refresh.resolve([]);
  } finally {
    await brains.close();
  }
});

test('deferred local listing uses Cloud committed names for an offline cache', async () => {
  const refresh = Promise.withResolvers<readonly never[]>();
  const localReady = Promise.withResolvers<void>();
  const brains = createFederatedLocalBrains({
    deferRemoteCatalog: true,
    discover: () => {
      localReady.resolve();
      return [localEntry()];
    },
    cloud: {
      owns: () => false,
      list: () => refresh.promise,
      notice: () => undefined,
      complete: () => false,
      bound: () => undefined,
      settled: () => ({ reach: 'offline' as const }),
      outcomeId: () => 0,
      committed: () => [cloudEntry()],
      snapshot: () => ({
        reach: 'signed-out' as const,
        listedAt: 1,
        origin: null,
        brains: [],
      }),
      call: async () => undefined,
    },
  });
  try {
    const listing = brains.list({ fresh: false });
    await localReady.promise;
    expect(await listing).toEqual([
      expect.objectContaining({ name: 'notes' }),
      expect.objectContaining({ name: 'cloud-notes' }),
    ]);
    expect(brains.notices?.()).not.toContain(
      'Cloud brains are not listed yet: the catalog is still loading. Call `brains` again to include them.',
    );
    refresh.resolve([]);
  } finally {
    await brains.close();
  }
});

test('deferred catalog failures remain visible until a later refresh succeeds', async () => {
  const retry = Promise.withResolvers<readonly never[]>();
  const localReady = Promise.withResolvers<void>();
  let attempts = 0;
  const brains = createFederatedLocalBrains({
    deferRemoteCatalog: true,
    discover: () => {
      localReady.resolve();
      return [localEntry()];
    },
    cloud: {
      owns: () => false,
      list: () => {
        attempts++;
        return attempts === 1 ? Promise.reject(new Error('catalog unavailable')) : retry.promise;
      },
      notice: () => undefined,
      complete: () => false,
      settled: () => undefined,
      outcomeId: () => 0,
      committed: () => [],
      bound: () => undefined,
      snapshot: () => ({
        reach: 'unknown' as const,
        listedAt: null,
        origin: null,
        brains: [],
      }),
      call: async () => undefined,
    },
  });
  try {
    const first = brains.list({ fresh: true });
    await localReady.promise;
    await first;
    await vi.waitFor(() =>
      expect(brains.notices?.()).toContain(
        'Cloud brains are not listed: the catalog refresh failed. Call `brains` again to retry.',
      ),
    );
    await brains.list({ fresh: true });
    expect(brains.notices?.()).toContain(
      'Cloud brains are not listed: the catalog refresh failed. Call `brains` again to retry.',
    );
    expect(brains.notices?.()).not.toContain(
      'Cloud brains are not listed yet: the catalog is still loading. Call `brains` again to include them.',
    );
    expect(attempts).toBe(2);
    retry.resolve([]);
    await vi.waitFor(() =>
      expect(brains.notices?.()).not.toContain(
        'Cloud brains are not listed: the catalog refresh failed. Call `brains` again to retry.',
      ),
    );
  } finally {
    await brains.close();
  }
});

test('deferred catalog failure is hidden after a later Cloud outcome replaces it', async () => {
  const localReady = Promise.withResolvers<void>();
  const afterForget = Promise.withResolvers<readonly never[]>();
  let complete = false;
  let settled: { readonly reach: 'online' | 'offline' } | undefined;
  let outcomeId = 0;
  let calls = 0;
  let firstRefreshDone = false;
  const forget = () => {
    complete = false;
    settled = undefined;
    outcomeId++;
  };
  const cloud = {
    forget,
    owns: () => false,
    list: () => {
      calls++;
      if (calls === 1)
        return Promise.reject(new Error('catalog unavailable')).finally(() => {
          firstRefreshDone = true;
        });
      if (calls === 2) {
        complete = true;
        settled = { reach: 'online' };
        outcomeId++;
        return Promise.resolve([cloudEntry()]);
      }
      return afterForget.promise.then(() => {
        complete = false;
        settled = { reach: 'offline' };
        outcomeId++;
        return [];
      });
    },
    notice: () => undefined,
    complete: () => complete,
    settled: () => settled,
    outcomeId: () => outcomeId,
    committed: () => [],
    bound: () => undefined,
    call: async () => undefined,
  };
  const brains = createFederatedLocalBrains({
    deferRemoteCatalog: true,
    discover: () => {
      localReady.resolve();
      return [localEntry()];
    },
    cloud,
  });
  try {
    const first = brains.list({ fresh: true });
    await localReady.promise;
    expect(await first).toEqual([expect.objectContaining({ name: 'notes' })]);
    await vi.waitFor(() =>
      expect(brains.notices?.()).toContain(
        'Cloud brains are not listed: the catalog refresh failed. Call `brains` again to retry.',
      ),
    );
    await vi.waitFor(() => expect(firstRefreshDone).toBe(true));
    await Promise.resolve();
    await Promise.resolve();

    await cloud.list({ signIn: 'never' });
    expect(brains.notices?.()).not.toContain(
      'Cloud brains are not listed: the catalog refresh failed. Call `brains` again to retry.',
    );

    cloud.forget();
    expect(await brains.list({ fresh: false })).toEqual([
      expect.objectContaining({ name: 'notes' }),
    ]);
    expect(calls).toBe(3);
    expect(complete).toBe(false);
    expect(settled).toBeUndefined();
    expect(brains.notices?.()).toContain(
      'Cloud brains are not listed yet: the catalog is still loading. Call `brains` again to include them.',
    );
    expect(brains.notices?.()).not.toContain(
      'Cloud brains are not listed: the catalog refresh failed. Call `brains` again to retry.',
    );

    afterForget.resolve([]);
    await vi.waitFor(() =>
      expect(brains.notices?.()).not.toContain(
        'Cloud brains are not listed: the catalog refresh failed. Call `brains` again to retry.',
      ),
    );
  } finally {
    afterForget.resolve([]);
    await brains.close();
  }
});

test('a fresh deferred listing queues ask-again behind an if-needed refresh', async () => {
  const firstRefresh = Promise.withResolvers<readonly never[]>();
  const secondRefresh = Promise.withResolvers<readonly never[]>();
  const localReady = Promise.withResolvers<void>();
  const calls: { readonly signIn?: string }[] = [];
  const brains = createFederatedLocalBrains({
    deferRemoteCatalog: true,
    discover: () => {
      localReady.resolve();
      return [localEntry()];
    },
    cloud: {
      owns: () => false,
      list: (options) => {
        calls.push(options ?? {});
        return calls.length === 1 ? firstRefresh.promise : secondRefresh.promise;
      },
      notice: () => undefined,
      complete: () => false,
      settled: () => undefined,
      outcomeId: () => 0,
      committed: () => [],
      bound: () => undefined,
      snapshot: () => ({
        reach: 'unknown' as const,
        listedAt: null,
        origin: null,
        brains: [],
      }),
      call: async () => undefined,
    },
  });
  try {
    await brains.list({ fresh: false });
    await localReady.promise;
    await vi.waitFor(() => expect(calls).toEqual([{ signIn: 'if-needed' }]));
    await brains.list({ fresh: true });
    expect(calls).toEqual([{ signIn: 'if-needed' }]);
    firstRefresh.resolve([]);
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toEqual({ signIn: 'ask-again' });
    await brains.list({ fresh: true });
    secondRefresh.resolve([]);
    await vi.waitFor(() =>
      expect(brains.notices?.()).not.toContain(
        'Cloud brains are not listed yet: the catalog is still loading. Call `brains` again to include them.',
      ),
    );
    expect(calls).toHaveLength(2);
  } finally {
    await brains.close();
  }
});

test('a complete Cloud catalog remains on the synchronous listing path', async () => {
  const refresh = Promise.withResolvers<readonly never[]>();
  const localReady = Promise.withResolvers<void>();
  let settled = false;
  const brains = createFederatedLocalBrains({
    deferRemoteCatalog: true,
    discover: () => {
      localReady.resolve();
      return [localEntry()];
    },
    cloud: {
      owns: () => false,
      list: () => refresh.promise.then(() => [cloudEntry()]),
      notice: () => undefined,
      complete: () => true,
      settled: () => ({ reach: 'online' as const }),
      outcomeId: () => 0,
      committed: () => [],
      bound: () => undefined,
      call: async () => undefined,
    },
  });
  try {
    const listing = brains.list({ fresh: true }).then((result) => {
      settled = true;
      return result;
    });
    await localReady.promise;
    await Promise.resolve();
    expect(settled).toBe(false);
    refresh.resolve([]);
    expect(await listing).toEqual([
      expect.objectContaining({ name: 'notes' }),
      expect.objectContaining({ name: 'cloud-notes' }),
    ]);
  } finally {
    await brains.close();
  }
});

describe('local brain errors', () => {
  test('foreground readiness retries a matching temporary 503 before accepting the host', async () => {
    const brainId = '12345678-1234-4234-8234-123456789012';
    let requests = 0;
    const send = (async () => {
      requests++;
      return new Response('{}', {
        status: requests === 1 ? 503 : 200,
        headers: { 'openknowledge-brain-contract': '1', 'openknowledge-brain-id': brainId },
      });
    }) as typeof fetch;
    expect(await probeBrainHost(send, 'http://127.0.0.1:1234/mcp', brainId)).toBe('ready');
    expect(requests).toBe(2);
  });

  test('a host that answers with the brain contract headers is ready, one naming another brain is not, and one naming itself only under the earlier headers is older', async () => {
    const brainId = '12345678-1234-4234-8234-123456789012';
    const answer = (id: string) =>
      (async () =>
        new Response('{}', {
          headers: { 'openknowledge-brain-contract': '1', 'openknowledge-brain-id': id },
        })) as typeof fetch;
    expect(await probeBrainHost(answer(brainId), 'http://127.0.0.1:1234/brain-mcp', brainId)).toBe(
      'ready',
    );
    expect(
      await probeBrainHost(
        answer('22345678-1234-4234-8234-123456789012'),
        'http://127.0.0.1:1234/brain-mcp',
        brainId,
      ),
    ).toBe('other-project');
    const earlier = (async () =>
      new Response('{}', {
        headers: { 'ok-project-contract': '1', 'ok-project-id': brainId },
      })) as typeof fetch;
    expect(await probeBrainHost(earlier, 'http://127.0.0.1:1234/brain-mcp', brainId)).toBe(
      'outdated',
    );
  });

  test('a host from before the openknowledge- header names, answering ok-brain-contract and ok-brain-id, is ready for its own brain and another brain for any other', async () => {
    const brainId = '12345678-1234-4234-8234-123456789012';
    const earlierNamed = (id: string) =>
      (async () =>
        new Response('{}', {
          headers: { 'ok-brain-contract': '1', 'ok-brain-id': id },
        })) as typeof fetch;
    expect(
      await probeBrainHost(earlierNamed(brainId), 'http://127.0.0.1:1234/brain-mcp', brainId),
    ).toBe('ready');
    expect(
      await probeBrainHost(
        earlierNamed('22345678-1234-4234-8234-123456789012'),
        'http://127.0.0.1:1234/brain-mcp',
        brainId,
      ),
    ).toBe('other-project');
  });

  test('a refused host logs brain readiness without its secret-bearing endpoint', async () => {
    const brainId = '22345678-1234-4234-8234-123456789012';
    const logs: string[] = [];
    const local = createLocalBrains({
      discover: () => [
        {
          kind: 'imported',
          scope: 'this-device',
          alias: 'notes',
          projectId: brainId,
          directory: '/state/notes',
          databasePath: '/state/notes/project.sqlite',
          contentRoot: '/work/notes',
          projectRoot: '/work/notes',
          lockDir: '/work/notes/.openknowledge/local',
        },
      ],
      startFolder: async () => 'http://127.0.0.1:1234/private?token=secret-value',
      fetch: (async () =>
        new Response('{}', {
          headers: {
            'openknowledge-brain-contract': '1',
            'openknowledge-brain-id': 'different-project',
          },
        })) as typeof fetch,
      keepalive: false,
      log: (message) => logs.push(message),
    });
    const [target] = await local.list();
    try {
      expect(
        await local.call(target, {
          tool: 'exec',
          readOnly: true,
          arguments: { command: 'pwd' },
          signal: new AbortController().signal,
        }),
      ).toHaveProperty('isError', true);
      expect(logs.map((message) => JSON.parse(message))).toContainEqual({
        source: 'brain-mcp',
        brainId,
        event: 'host-readiness',
        kind: 'folder',
        readiness: 'other-project',
      });
      expect(JSON.stringify(logs)).not.toContain('secret-value');
    } finally {
      await local.close();
    }
  });

  test('a brain server without the called tool answers as an older server that ran nothing', async () => {
    const brains = createLocalBrains({
      keepalive: false,
      log: () => undefined,
      discover: () => [
        {
          kind: 'imported',
          scope: 'this-device',
          alias: 'notes',
          projectId: 'notes-id',
          directory: '/state/notes',
          databasePath: '/state/notes/project.sqlite',
          contentRoot: '/work/notes',
          projectRoot: '/work/notes',
          lockDir: '/work/notes/.openknowledge/local',
        },
      ],
      startFolder: async () => 'http://127.0.0.1:10001',
      fetch: async (_request, init) =>
        init
          ? new Response('{}', {
              headers: {
                'openknowledge-brain-contract': '1',
                'openknowledge-brain-id': 'notes-id',
              },
            })
          : new Response(
              JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                error: {
                  code: -32602,
                  message: 'Tool brains not found',
                  data: { code: 'unknown-tool', retryable: false, appliedNothing: true },
                },
              }),
            ),
    });
    const [target] = await brains.list();
    try {
      const result = await brains.call(target, {
        tool: 'brains',
        readOnly: true,
        arguments: { op: { kind: 'get_space' } },
        client: undefined,
        signal: new AbortController().signal,
      });
      expect(result.structuredContent).toMatchObject({ error: { code: 'server-outdated' } });
    } finally {
      await brains.close();
    }
  });

  test('an old endpoint failure does not invalidate a newer shared host acquisition', async () => {
    const { promise: oldEntered, resolve: enterOld } = Promise.withResolvers<void>();
    const { promise: oldHeld, resolve: releaseOld } = Promise.withResolvers<void>();
    const { promise: newEntered, resolve: enterNew } = Promise.withResolvers<void>();
    const { promise: newHeld, resolve: releaseNew } = Promise.withResolvers<void>();
    let starts = 0;
    let warmed = false;
    const brains = createLocalBrains({
      keepalive: false,
      log: () => undefined,
      discover: () => [
        {
          kind: 'imported',
          scope: 'this-device',
          alias: 'notes',
          projectId: 'notes-id',
          directory: '/state/notes',
          databasePath: '/state/notes/project.sqlite',
          contentRoot: '/work/notes',
          projectRoot: '/work/notes',
          lockDir: '/work/notes/.openknowledge/local',
        },
      ],
      startFolder: async () => {
        starts++;
        if (starts === 1) return 'http://127.0.0.1:10001';
        enterNew();
        await newHeld;
        return 'http://127.0.0.1:10002';
      },
      fetch: async (request, init) => {
        if (init)
          return new Response('{}', {
            headers: { 'openknowledge-brain-contract': '1', 'openknowledge-brain-id': 'notes-id' },
          });
        if (!(request instanceof Request)) throw new Error('Expected a forwarded request');
        if (new URL(request.url).port === '10001') {
          if (!warmed) warmed = true;
          else {
            if (request.headers.get('openknowledge-session-id') === 'b') {
              enterOld();
              await oldHeld;
            }
            throw new Error('Old host stopped');
          }
        }
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [] } }), {
          headers: { 'openknowledge-brain-contract': '1', 'openknowledge-brain-id': 'notes-id' },
        });
      },
    });
    const [target] = await brains.list();
    const call = (connectionId: string) =>
      brains.call(target, {
        tool: 'exec',
        readOnly: true,
        arguments: { command: 'pwd' },
        client: undefined,
        identity: { connectionId },
        signal: new AbortController().signal,
      });
    try {
      expect(await call('warm')).not.toHaveProperty('isError', true);
      const old = call('b');
      await oldEntered;
      const current = call('a');
      await newEntered;
      releaseOld();
      releaseNew();
      expect(await old).not.toHaveProperty('isError', true);
      expect(await current).not.toHaveProperty('isError', true);
      expect(starts).toBe(2);
    } finally {
      releaseOld();
      releaseNew();
      await brains.close();
    }
  });

  test.each([
    { earlier: 'without the app', answer: () => new Response('not found', { status: 404 }) },
    {
      earlier: 'with the app',
      answer: () =>
        new Response('<!doctype html><div id="root"></div>', {
          headers: { 'content-type': 'text/html' },
        }),
    },
  ])(
    'a write to a host that restarts on the same port as an earlier build without /brain-mcp, $earlier, is refused as an older OpenKnowledge and never runs',
    async ({ answer }) => {
      const folder = await mkdtemp(resolve(tmpdir(), 'ok-same-port-'));
      const lockDir = resolveLockDir(folder);
      const brainId = 'notes-id';
      const port = 10003;
      const base = `http://127.0.0.1:${port}`;
      const takeLock = (capabilities: string[]) => {
        acquireServerLock(lockDir, { port: 0, worktreeRoot: folder, capabilities });
        updateServerLockPort(lockDir, port, base);
      };
      takeLock(['http', 'v1-brain-families']);
      const dialed: string[] = [];
      const brains = createLocalBrains({
        keepalive: false,
        log: () => undefined,
        discover: () => [
          {
            kind: 'imported',
            scope: 'this-device',
            alias: 'notes',
            projectId: brainId,
            directory: '/state/notes',
            databasePath: '/state/notes/project.sqlite',
            contentRoot: folder,
            projectRoot: folder,
            lockDir,
          },
        ],
        startFolder: async () => base,
        fetch: async (request, init) => {
          const url = typeof request === 'string' ? request : request.url;
          dialed.push(new URL(url).pathname);
          if (
            new URL(url).pathname === '/brain-mcp' &&
            readServerLock(lockDir)?.capabilities?.includes('v1-brain-families') !== true
          )
            return answer();
          if (init)
            return new Response('{}', {
              headers: { 'openknowledge-brain-contract': '1', 'openknowledge-brain-id': brainId },
            });
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [] } }));
        },
      });
      const [target] = await brains.list();
      const call = () =>
        brains.call(target, {
          tool: 'exec',
          readOnly: false,
          arguments: { command: 'touch notes.md' },
          client: undefined,
          identity: {},
          signal: new AbortController().signal,
        });
      try {
        expect(await call()).not.toHaveProperty('isError', true);
        expect(dialed.at(-1)).toBe('/brain-mcp');
        releaseServerLock(lockDir);
        takeLock(['http', 'v1-project-families']);
        dialed.length = 0;
        const refused = await call();
        expect(refused).toMatchObject({ isError: true });
        expect(JSON.stringify(refused.content)).toContain('server-outdated');
        expect(dialed).toEqual(['/brain-mcp', '/brain-mcp']);
      } finally {
        await brains.close();
        releaseServerLock(lockDir);
        await rm(folder, { recursive: true, force: true });
      }
    },
  );

  test('a write whose /brain-mcp answer names the brain is not sent again, even when the answer breaks off', async () => {
    const folder = await mkdtemp(resolve(tmpdir(), 'ok-named-answer-'));
    const lockDir = resolveLockDir(folder);
    const brainId = 'notes-id';
    const port = 10004;
    const base = `http://127.0.0.1:${port}`;
    acquireServerLock(lockDir, {
      port: 0,
      worktreeRoot: folder,
      capabilities: ['http', 'v1-brain-families'],
    });
    updateServerLockPort(lockDir, port, base);
    const named = { 'openknowledge-brain-contract': '1', 'openknowledge-brain-id': brainId };
    const sent: string[] = [];
    const brains = createLocalBrains({
      keepalive: false,
      log: () => undefined,
      discover: () => [
        {
          kind: 'imported',
          scope: 'this-device',
          alias: 'notes',
          projectId: brainId,
          directory: '/state/notes',
          databasePath: '/state/notes/project.sqlite',
          contentRoot: folder,
          projectRoot: folder,
          lockDir,
        },
      ],
      startFolder: async () => base,
      fetch: async (request, init) => {
        if (init) return new Response('{}', { headers: named });
        if (!(request instanceof Request)) throw new Error('Expected a forwarded request');
        sent.push(new URL(request.url).pathname);
        return new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new Error('Connection reset'));
            },
          }),
          { headers: named },
        );
      },
    });
    const [target] = await brains.list();
    try {
      const result = await brains.call(target, {
        tool: 'exec',
        readOnly: false,
        arguments: { command: 'touch notes.md' },
        client: undefined,
        identity: {},
        signal: new AbortController().signal,
      });
      expect(result.structuredContent).toMatchObject({
        error: { code: 'brain-error', retryable: false },
      });
      expect(sent).toEqual(['/brain-mcp']);
    } finally {
      await brains.close();
      releaseServerLock(lockDir);
      await rm(folder, { recursive: true, force: true });
    }
  });

  test.each(['release', 'project-release', 'close', 'abort'] as const)(
    'a late host start cannot reopen a %s connection',
    async (ending) => {
      const { promise: starting, resolve: started } = Promise.withResolvers<void>();
      const { promise: host, resolve: ready } = Promise.withResolvers<string>();
      const methods: string[] = [];
      const brains = createLocalBrains({
        log: () => undefined,
        discover: () => [
          {
            kind: 'imported',
            scope: 'this-device',
            alias: 'notes',
            projectId: 'notes-id',
            directory: '/state/notes',
            databasePath: '/state/notes/project.sqlite',
            contentRoot: '/work/notes',
            projectRoot: '/work/notes',
            lockDir: '/work/notes/.openknowledge/local',
          },
        ],
        startFolder: () => {
          started();
          return host;
        },
        fetch: async (request, init) => {
          const body = init?.body ?? (request instanceof Request ? await request.text() : '{}');
          methods.push(JSON.parse(String(body)).method);
          return new Response('{}', {
            headers: { 'openknowledge-brain-contract': '1', 'openknowledge-brain-id': 'notes-id' },
          });
        },
      });
      const [target] = await brains.list();
      const controller = new AbortController();
      const pending = brains.call(target, {
        tool: 'exec',
        arguments: { command: 'echo hello > note.md' },
        readOnly: false,
        client: { name: 'claude-code' },
        identity: { connectionId: 'pipe' },
        signal: controller.signal,
      });
      await starting;
      if (ending === 'release') brains.release('pipe');
      else if (ending === 'project-release') brains.release('pipe', 'notes-id');
      else if (ending === 'abort') controller.abort();
      else await brains.close();
      ready('http://127.0.0.1:1');
      expect(await pending).toHaveProperty('isError', true);
      expect(methods).toEqual(['tools/list']);
      await brains.close();
    },
  );

  test.each(['starts', 'fails to start'] as const)(
    'a write cancelled while its brain host %s is not sent and says nothing ran',
    async (outcome) => {
      const { promise: starting, resolve: started } = Promise.withResolvers<void>();
      const { promise: host, resolve: ready, reject: refuse } = Promise.withResolvers<string>();
      const methods: string[] = [];
      const brains = createLocalBrains({
        keepalive: false,
        log: () => undefined,
        discover: () => [
          {
            kind: 'imported',
            scope: 'this-device',
            alias: 'notes',
            projectId: 'notes-id',
            directory: '/state/notes',
            databasePath: '/state/notes/project.sqlite',
            contentRoot: '/work/notes',
            projectRoot: '/work/notes',
            lockDir: '/work/notes/.openknowledge/local',
          },
        ],
        startFolder: () => {
          started();
          return host;
        },
        fetch: async (request, init) => {
          const body = init?.body ?? (request instanceof Request ? await request.text() : '{}');
          methods.push(JSON.parse(String(body)).method);
          return new Response('{}', {
            headers: { 'openknowledge-brain-contract': '1', 'openknowledge-brain-id': 'notes-id' },
          });
        },
      });
      onTestFinished(() => brains.close());
      const [target] = await brains.list();
      const controller = new AbortController();
      const pending = brains.call(target, {
        tool: 'exec',
        arguments: { command: 'echo hello > note.md' },
        readOnly: false,
        client: { name: 'claude-code' },
        signal: controller.signal,
      });
      await starting;
      controller.abort();
      if (outcome === 'starts') ready('http://127.0.0.1:1');
      else refuse(new Error('The brain host did not start.'));
      expect((await pending).structuredContent).toEqual({
        error: {
          code: 'api-cancelled',
          message: 'The request was cancelled before it was sent, so nothing ran.',
          retryable: true,
          data: { appliedNothing: true },
        },
      });
      expect(methods).not.toContain('tools/call');
    },
  );

  test.each([
    { sent: 'cli', recorded: 'cli' },
    { sent: 'desktop_acp_mcp', recorded: 'desktop_acp_mcp' },
    { sent: undefined, recorded: null },
  ])(
    'a relayed call sent as $sent reaches the folder host as $recorded',
    async ({ sent, recorded }) => {
      const types: (string | null)[] = [];
      const brains = createLocalBrains({
        keepalive: false,
        log: () => undefined,
        discover: () => [
          {
            kind: 'imported',
            scope: 'this-device',
            alias: 'notes',
            projectId: 'notes-id',
            directory: '/state/notes',
            databasePath: '/state/notes/project.sqlite',
            contentRoot: '/work/notes',
            projectRoot: '/work/notes',
            lockDir: '/work/notes/.openknowledge/local',
          },
        ],
        startFolder: async () => 'http://127.0.0.1:10005',
        fetch: async (request) => {
          if (request instanceof Request && (await request.clone().text()).includes('tools/call'))
            types.push(request.headers.get('openknowledge-connection-type'));
          return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [] } }), {
            headers: { 'openknowledge-brain-contract': '1', 'openknowledge-brain-id': 'notes-id' },
          });
        },
      });
      try {
        const [target] = await brains.list();
        const result = await brains.call(target, {
          tool: 'exec',
          arguments: { command: 'echo hello > note.md' },
          readOnly: false,
          client: undefined,
          identity: {
            connectionId: 'pipe',
            ...(sent === undefined ? {} : { connectionType: sent }),
          },
          signal: new AbortController().signal,
        });
        expect(result).not.toHaveProperty('isError', true);
        expect(types).toEqual([recorded]);
      } finally {
        await brains.close();
      }
    },
  );

  test('a folder brain that cannot be reached answers with its error in the text content only', async () => {
    const brains = createLocalBrains({
      keepalive: false,
      log: () => undefined,
      discover: () => [
        {
          kind: 'imported',
          scope: 'this-device',
          alias: 'notes',
          projectId: 'notes-id',
          directory: '/state/projects/notes-id',
          databasePath: '/state/projects/notes-id/project.db',
          contentRoot: '/work/notes',
        },
      ],
    });
    const [brain] = await brains.list();
    expect(brain?.name).toBe('notes');
    const result = await brains.call(brain, {
      tool: 'search',
      readOnly: true,
      arguments: {},
      client: undefined,
      signal: new AbortController().signal,
    });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toBeUndefined();
    const first = result.content[0];
    expect(JSON.parse(first?.type === 'text' ? first.text : '')).toEqual({
      error: { code: 'brain-root-unknown', message: expect.any(String), retryable: false },
    });
  });
});

test("a Cloud brain's notices leave out local folder notices, which other selectors keep", async () => {
  const folderNotice = 'The folder at /tmp/hi is no longer the imported brain.';
  const cloudNotice = 'Cloud brains are not listed: OpenKnowledge Cloud answered: Update the app.';
  const brains = createFederatedLocalBrains({
    discover: () => [
      {
        kind: 'unavailable',
        directory: '/tmp/hi',
        reason: 'folder-changed',
        message: folderNotice,
      },
    ],
    cloud: {
      owns: () => false,
      list: async () => [],
      notice: () => cloudNotice,
      complete: () => false,
      settled: () => ({ reach: 'unavailable' as const, retryable: false }),
      outcomeId: () => 0,
      bound: () => undefined,
      committed: () => [],
      call: async () => undefined,
    },
  });
  try {
    await brains.list({ fresh: true });
    expect(brains.notices?.('acme/wine')).toEqual([cloudNotice]);
    expect(brains.notices?.('/wine')).toEqual([cloudNotice]);
    expect(brains.notices?.('hi')).toEqual([folderNotice, cloudNotice]);
    expect(brains.notices?.('projects/hi')).toEqual([folderNotice, cloudNotice]);
    expect(brains.notices?.()).toEqual([folderNotice, cloudNotice]);
  } finally {
    await brains.close();
  }
});

test('a local brain is listed with its stored display name, and one without a stored name with its alias', async () => {
  const imported = (alias: string, name?: string) => ({
    kind: 'imported' as const,
    scope: 'this-device' as const,
    alias,
    projectId: `${alias}-id`,
    directory: `/state/projects/${alias}-id`,
    databasePath: `/state/projects/${alias}-id/project.db`,
    contentRoot: `/work/${alias}`,
    ...(name === undefined ? {} : { name }),
  });
  const brains = createLocalBrains({
    keepalive: false,
    log: () => undefined,
    discover: () => [imported('notes', 'My notes'), imported('drafts')],
  });
  const listed = (await listFederatedBrains(brains)).structuredContent as {
    readonly brains: readonly { readonly name: string; readonly displayName?: string }[];
  };
  expect(listed.brains.map(({ name, displayName }) => ({ name, displayName }))).toEqual([
    { name: 'drafts', displayName: 'drafts' },
    { name: 'notes', displayName: 'My notes' },
  ]);
  await brains.close();
});

test('a local brain with a description is listed with it, and one with an empty description without one', async () => {
  const imported = (alias: string, description?: string) => ({
    kind: 'imported' as const,
    scope: 'this-device' as const,
    alias,
    projectId: `${alias}-id`,
    directory: `/state/projects/${alias}-id`,
    databasePath: `/state/projects/${alias}-id/project.db`,
    contentRoot: `/work/${alias}`,
    ...(description === undefined ? {} : { description }),
  });
  const brains = createLocalBrains({
    keepalive: false,
    log: () => undefined,
    discover: () => [
      imported('notes', 'Runbooks for the payments team'),
      imported('drafts', ''),
      imported('scratch'),
    ],
  });
  const listed = (await listFederatedBrains(brains)).structuredContent as {
    readonly brains: readonly { readonly name: string; readonly description?: string }[];
  };
  expect(listed.brains.map(({ name, description }) => ({ name, description }))).toEqual([
    { name: 'drafts', description: undefined },
    { name: 'notes', description: 'Runbooks for the payments team' },
    { name: 'scratch', description: undefined },
  ]);
  expect(listed.brains.find(({ name }) => name === 'drafts')).not.toHaveProperty('description');
  await brains.close();
});

test('the listing reads the brains again after any brains call forwarded to a local brain that is not read-only', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  let name = 'My notes';
  let reads = 0;
  const brains = createLocalBrains({
    keepalive: false,
    log: () => undefined,
    discover: () => {
      reads++;
      return [
        {
          kind: 'imported',
          scope: 'this-device',
          alias: 'notes',
          projectId: 'notes-id',
          directory: '/state/projects/notes-id',
          databasePath: '/state/projects/notes-id/project.db',
          contentRoot: '/work/notes',
          name,
        },
      ];
    },
  });
  const call = (readOnly: boolean) => ({
    tool: 'brains',
    readOnly,
    arguments: {},
    client: undefined,
    signal: new AbortController().signal,
  });
  const [brain] = await brains.list();
  if (!brain) throw new Error('Expected the local brain');
  await brains.call(brain, call(true));
  expect((await brains.list())[0]?.displayName).toBe('My notes');
  expect(reads).toBe(1);
  name = 'Team notes';
  await brains.call(brain, call(false));
  expect((await brains.list())[0]?.displayName).toBe('Team notes');
  expect(reads).toBe(2);
  await brains.close();
});

test('a former alias leads to the brain that holds its claim, and a current alias wins over it', async () => {
  const imported = (alias: string, brainId: string) => ({
    kind: 'imported' as const,
    scope: 'this-device' as const,
    alias,
    projectId: brainId,
    directory: `/state/projects/${brainId}`,
    databasePath: `/state/projects/${brainId}/project.db`,
    contentRoot: `/work/${alias}`,
  });
  const claims: Record<string, string> = { notes: 'journal-id', drafts: 'journal-id' };
  const brains = createLocalBrains({
    keepalive: false,
    log: () => undefined,
    discover: () => [imported('journal', 'journal-id'), imported('drafts', 'drafts-id')],
    aliasOwner: (alias) => claims[alias],
  });
  expect((await brains.pinnedFor('projects/notes'))?.name).toBe('journal');
  expect((await brains.pinnedFor('notes'))?.id).toBe('journal-id');
  expect((await brains.pinnedFor('projects/drafts'))?.id).toBe('drafts-id');
  claims.notes = 'gone-id';
  expect(await brains.pinnedFor('projects/notes')).toBeUndefined();
  expect(await brains.pinnedFor('projects/unknown')).toBeUndefined();
  await brains.close();
});

test('a pin under this-device/, brains/ or projects/ selects the same local brain', async () => {
  const brains = createLocalBrains({
    keepalive: false,
    log: () => undefined,
    discover: () => [
      {
        kind: 'imported' as const,
        scope: 'this-device' as const,
        alias: 'drafts',
        projectId: 'drafts-id',
        directory: '/state/brains/drafts-id',
        databasePath: '/state/brains/drafts-id/project.db',
        contentRoot: '/work/drafts',
      },
    ],
  });
  for (const selector of ['this-device/drafts', 'brains/drafts', 'projects/drafts'])
    expect(await brains.pinnedFor(selector), selector).toMatchObject({
      id: 'drafts-id',
      scope: 'this-device',
    });
  expect(await brains.pinnedFor('acme/drafts')).toBeUndefined();
  await brains.close();
});
