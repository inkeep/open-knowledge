import { execFile } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import { cloudOriginSchema, compile } from '@inkeep/openknowledge-core/desktop-build';
import {
  backgroundHostPaths,
  ControlError,
  ensurePrivateRunDir,
  folderBindingsRegistryPath,
  GATEWAY_DISCOVERY_VERSION,
  readGatewayToken,
  serveControlSocket,
} from '@inkeep/openknowledge-core/server';
import { expect, onTestFinished, test, vi } from 'vitest';
import { testHomeEnvironment } from '../../../../test-support/test-home-environment.test-helper.ts';
import { runBackgroundHost } from '../background-host/host/run-host.ts';
import { readRegistry } from '../background-host/sync/sync.ts';
import { createHostHome } from '../background-host/testing/host-process.test-helper.ts';
import * as install from '../brain/cli-install-kind.ts';
import * as routing from '../brain/routing.ts';
import { inProcessHost } from '../brain-checks/brain-checks.test-helper.ts';
import { runBrainCli } from '../brain-cli.ts';
import * as folderSyncWatch from './folder-sync-watch.ts';
import { loadFolderSyncControl, loadHostControl } from './host-control.ts';
import { runRemoval } from './removal-plan.ts';
import { stopBackgroundHostForRemoval } from './stop-background-host-for-removal.ts';

const origin = 'https://first.example';
const projectUrl = `${origin}/brains/55555555-5555-4555-8555-555555555555`;

function ossInstall() {
  const { home, remove } = createHostHome();
  onTestFinished(remove);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'oss');
  const resources = join(home, 'resources');
  const cli = join(resources, 'cli');
  mkdirSync(resources);
  writeFileSync(join(resources, 'app.asar'), 'app');
  const manifest = (buildId: string) => {
    const build = compile('self', {
      command: 'build',
      sourceVersion: '0.0.0-unknown',
      purpose: 'local',
      buildId,
    });
    if (build.kind !== 'checked') throw new Error(build.message);
    writeFileSync(join(resources, 'desktop-build.json'), build.bytes);
  };
  manifest('a'.repeat(64));
  const paths = backgroundHostPaths(DESKTOP_PRODUCTS.oss, home);
  const folder = join(home, 'Notes');
  mkdirSync(folder);
  return { home, resources, cli, manifest, paths, folder };
}

async function ossHost(signal: AbortSignal) {
  const { home, cli, manifest, paths, folder } = ossInstall();
  const source = resolve(import.meta.dirname, '../..');
  cpSync(join(source, 'project'), join(cli, 'project'), { recursive: true });
  cpSync(join(source, 'dist/native'), join(cli, 'dist/native'), { recursive: true });
  const registry = folderBindingsRegistryPath(paths.dataDir);
  mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    registry,
    JSON.stringify({
      version: 1,
      imported: true,
      carried: true,
      bindings: [{ projectUrl, folder, principalId: null }],
      retired: [],
    }),
  );
  const inputs = inProcessHost(home);
  const startHost = async () => {
    const host = await runBackgroundHost({
      ...inputs,
      env: { ...inputs.env, OK_CLOUD_ORIGIN: origin },
      home,
      kind: 'cli',
      channel: 'oss',
      cliEntry: join(cli, 'dist/cli.mjs'),
      trigger: 'cli',
      port: 0,
    });
    if (typeof host === 'string') throw new Error(host);
    onTestFinished(() => host.stop('stop'));
    return host;
  };
  const host = await startHost();
  const run = (args: string[], override?: string) =>
    new Promise<{ code: number; out: string; err: string }>((done, reject) => {
      execFile(
        process.execPath,
        [join(cli, 'project/openknowledge.mjs'), ...args],
        {
          cwd: home,
          signal,
          env: testHomeEnvironment({
            home,
            environment: {
              SystemRoot: process.env.SystemRoot,
              PATH: process.env.PATH,
              OPENKNOWLEDGE_CHANNEL: 'oss',
              OK_CLOUD_ORIGIN: override,
              NO_COLOR: '1',
            },
          }),
        },
        (error, out, err) => {
          if (error === null) done({ code: 0, out, err });
          else if (typeof error.code === 'number' && !error.signal)
            done({ code: error.code, out, err });
          else reject(error);
        },
      );
    });
  return { host, startHost, run, paths, manifest, registry };
}

function ossControl() {
  const fixture = ossInstall();
  const { paths, resources, folder } = fixture;
  ensurePrivateRunDir(paths);
  const root = vi.spyOn(install, 'packagedAppRoot').mockReturnValue(resources);
  onTestFinished(() => {
    root.mockRestore();
  });
  const serve = async (buildId: string, server?: string, bound = true) => {
    const port = 24821;
    const requests: string[] = [];
    const control = await serveControlSocket(paths, {
      hello: () => ({
        host: 'app',
        version: '0.0.0-unknown',
        pid: process.pid,
        port,
        slot: 'oss',
        instance: 'current',
        service:
          server === undefined
            ? { kind: 'device' }
            : { kind: 'configured', server: cloudOriginSchema.parse(server) },
        buildId,
      }),
      handlers: {
        stop: () => {
          requests.push('stop');
          throw new ControlError('busy', 'Unsaved edits remain.');
        },
        'folder-states': () => {
          requests.push('folder-states');
          return bound ? [{ folder, projectUrl }] : [];
        },
        'folder-sync-release': () => {
          requests.push('folder-sync-release');
          return { syncing: false, released: true };
        },
        'folder-sync-hold': () => {
          requests.push('folder-sync-hold');
          return { running: true };
        },
      },
    });
    onTestFinished(async () => {
      if (control.server.listening) await control.close();
    });
    writeFileSync(
      paths.discoveryPath,
      JSON.stringify({
        discoveryVersion: GATEWAY_DISCOVERY_VERSION,
        pid: process.pid,
        port,
        url: `http://127.0.0.1:${port}`,
        startedAt: new Date().toISOString(),
        host: 'app',
        tokenPath: paths.tokenPath,
        controlSocket: paths.controlSocketPath,
      }),
      { mode: 0o600 },
    );
    return { requests, close: control.close };
  };
  return { ...fixture, serve };
}

function uninstallHost(home: string, env: NodeJS.ProcessEnv) {
  return runRemoval(
    {
      ops: [{ kind: 'stop-background-host', group: 'Running servers', label: 'Stop host', home }],
    },
    { env },
  );
}

test.for([
  { conflict: 'explicit origin', override: 'https://other.example' },
  { conflict: 'build', override: undefined },
])('OSS removal keeps its state and fails on a different $conflict', async ({ override }) => {
  const { home, paths, serve, manifest } = ossControl();
  const incumbent = await serve('a'.repeat(64), origin);
  if (!override) manifest('b'.repeat(64));
  const stateRoot = join(home, DESKTOP_PRODUCTS.oss.userHomeDirName);
  const removal = await runRemoval(
    {
      ops: [
        { kind: 'stop-background-host', group: 'Running servers', label: 'Stop host', home },
        {
          kind: 'remove-path',
          group: 'Global directory',
          requiresSuccessfulCleanup: true,
          label: 'Clear state',
          path: stateRoot,
        },
      ],
    },
    { env: { OK_CLOUD_ORIGIN: override } },
  );
  expect.soft(removal.results.map((result) => result.status)).toEqual(['failed', 'blocked']);
  expect
    .soft(removal.results[0]?.detail)
    .toContain(
      'Its files and saved sign-ins were kept; quit that running OpenKnowledge-OSS build first, then run uninstall again',
    );
  expect.soft(readFileSync(paths.discoveryPath, 'utf8')).toContain(String(process.pid));
  expect.soft(incumbent.requests).toEqual([]);

  manifest('a'.repeat(64));
  expect(await stopBackgroundHostForRemoval(home)).toEqual({
    kind: 'refused',
    pid: process.pid,
    cause: 'Unsaved edits remain.',
  });
  expect(incumbent.requests).toEqual(['stop']);
});

test('OSS removal keeps unreadable discovery separate from an absent host', async () => {
  const { home, paths } = ossControl();
  writeFileSync(paths.discoveryPath, '{', { mode: 0o600 });
  const result = await uninstallHost(home, {});
  expect(result.results[0]).toMatchObject({
    status: 'failed',
    detail: expect.stringContaining(paths.discoveryPath),
  });
  expect(readFileSync(paths.discoveryPath, 'utf8')).toBe('{');
});

test('OSS ps reports unreadable discovery without starting or changing the host', async ({
  signal,
}) => {
  const { run, paths } = await ossHost(signal);
  const before = readFileSync(paths.discoveryPath);
  try {
    writeFileSync(paths.discoveryPath, '{');
    const result = await run(['ps', '--json']);
    expect(result.code, result.err).toBe(69);
    expect(JSON.parse(result.out).error).toMatchObject({
      code: 'discovery-unreadable',
      message: expect.stringContaining(paths.discoveryPath),
    });
    expect(readFileSync(paths.discoveryPath, 'utf8')).toBe('{');
  } finally {
    writeFileSync(paths.discoveryPath, before);
  }
});

test('OSS controls leave unreadable discovery alone even when allowed to start a host', async () => {
  const { home, paths } = ossControl();
  writeFileSync(paths.discoveryPath, '{', { mode: 0o600 });
  const start = vi.fn(async () => {
    throw new Error('Unexpected host start');
  });
  const folders = await loadFolderSyncControl(home, '1', start, {});
  await expect(folders.folders()).resolves.toMatchObject({
    unavailable: 'unverified',
    message: expect.stringContaining(paths.discoveryPath),
  });
  const host = await loadHostControl(home, '1', start, {});
  expect(await host.rotateToken()).toHaveProperty('failed');
  expect(start).not.toHaveBeenCalled();
});

function ossWatch() {
  const { home, paths, folder, manifest, serve } = ossControl();
  const dispatch = vi.spyOn(routing, 'createBrainDispatcher').mockReturnValue(async () => ({
    content: [],
    structuredContent: { folder },
  }));
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
    dispatch.mockRestore();
  });
  let out = '';
  let err = '';
  const run = (override?: string) => {
    const stop = new AbortController();
    const { watchFolderSync } = folderSyncWatch;
    const watcher = vi.spyOn(folderSyncWatch, 'watchFolderSync').mockImplementation((deps) =>
      watchFolderSync({
        ...deps,
        onSignal(listener) {
          const off = deps.onSignal(listener);
          const interrupt = () => listener('SIGINT');
          if (stop.signal.aborted) interrupt();
          else stop.signal.addEventListener('abort', interrupt);
          return () => {
            stop.signal.removeEventListener('abort', interrupt);
            off();
          };
        },
      }),
    );
    let output = Promise.withResolvers<void>();
    const done = runBrainCli(['brains', 'sync_folder', '--op.folder', folder, '--watch'], {
      home,
      cwd: home,
      installKind: 'app',
      env: { OK_CLOUD_ORIGIN: override },
      io: {
        out: (text) => {
          out += text;
          output.resolve();
          output = Promise.withResolvers<void>();
        },
        err: (text) => {
          err += text;
        },
      },
    });
    onTestFinished(async () => {
      try {
        stop.abort();
        await done;
      } finally {
        watcher.mockRestore();
      }
    });
    const waitForOutput = async (matches: (text: string) => boolean) => {
      while (!matches(out)) {
        const code = await Promise.race([output.promise, done]);
        if (code !== undefined)
          throw new Error(`Watch exited with ${code} before expected output: ${out}${err}`);
      }
    };
    return { done, waitForOutput };
  };
  return { run, serve, paths, manifest, err: () => err };
}

test.for([
  { change: 'an in-place build replacement', override: undefined, nextBuild: 'b'.repeat(64) },
  { change: 'a different explicit service', override: origin, nextBuild: 'a'.repeat(64) },
])(
  'an OSS watch reconnects to its own build and refuses $change before asking about folders',
  async ({ override, nextBuild }) => {
    const watch = ossWatch();
    const build = 'a'.repeat(64);
    const first = await watch.serve(build, override);
    const { done, waitForOutput } = watch.run(override);
    await waitForOutput((text) => text.includes('Press Ctrl-C to stop'));
    expect(first.requests).toEqual(['folder-states', 'folder-sync-hold']);

    await first.close();
    await waitForOutput((text) => text.includes('reconnecting'));
    const restarted = await watch.serve(build, origin);
    await vi.advanceTimersByTimeAsync(folderSyncWatch.RECONNECT_DELAYS_MS[0]);
    await waitForOutput((text) => text.includes('reconnected'));
    expect(restarted.requests).toEqual(['folder-states', 'folder-sync-hold']);

    watch.manifest(nextBuild);
    await restarted.close();
    await waitForOutput((text) => text.match(/reconnecting/g)?.length === 2);
    const replaced = await watch.serve(
      nextBuild,
      override ? 'https://other.example' : origin,
      false,
    );
    await vi.advanceTimersByTimeAsync(folderSyncWatch.RECONNECT_DELAYS_MS[0]);
    const code = await done;
    expect.soft(replaced.requests).toEqual([]);
    expect.soft(code).toBe(69);
    expect(watch.err()).toContain('OK_CLOUD_ORIGIN');
  },
);

test('ending an OSS watch test while attached releases the hold and signal listeners', async () => {
  const interrupts = process.listeners('SIGINT');
  const terminations = process.listeners('SIGTERM');
  const watch = ossWatch();
  const host = await watch.serve('a'.repeat(64));
  onTestFinished(async () => {
    expect(process.listeners('SIGINT')).toEqual(interrupts);
    expect(process.listeners('SIGTERM')).toEqual(terminations);
    expect(host.requests).toEqual(['folder-states', 'folder-sync-hold', 'folder-sync-release']);
    expect(await done).toBe(0);
  });
  const { done, waitForOutput } = watch.run();
  await waitForOutput((text) => text.includes('Press Ctrl-C to stop'));
  expect(host.requests).toEqual(['folder-states', 'folder-sync-hold']);
});

test('an OSS watch exits cleanly when initial discovery is unreadable', async () => {
  const watch = ossWatch();
  writeFileSync(watch.paths.discoveryPath, '{', { mode: 0o600 });
  expect(await watch.run().done, watch.err()).toBe(69);
  expect(watch.err()).toContain(watch.paths.discoveryPath);
});

test('an OSS watch exits cleanly on unreadable discovery during reconnect', async () => {
  const watch = ossWatch();
  const first = await watch.serve('a'.repeat(64));
  const { done, waitForOutput } = watch.run();
  await waitForOutput((text) => text.includes('Press Ctrl-C to stop'));
  expect(first.requests).toEqual(['folder-states', 'folder-sync-hold']);
  writeFileSync(watch.paths.discoveryPath, '{');
  await first.close();
  await waitForOutput((text) => text.includes('reconnecting'));
  await vi.advanceTimersByTimeAsync(folderSyncWatch.RECONNECT_DELAYS_MS[0]);
  expect(await done).toBe(69);
  expect(watch.err()).toContain(watch.paths.discoveryPath);
});

test.for([
  { problem: 'conflicting explicit origin', override: 'https://other.example' },
  { problem: 'different build', override: undefined },
])(
  'OSS refuses control for a $problem without changing the running host',
  async ({ override }, { signal }) => {
    const { run, paths, manifest, registry } = await ossHost(signal);
    const token = readGatewayToken(paths.tokenPath);
    expect(token !== null).toBe(true);
    expect(readRegistry(paths).bindings).toMatchObject([{ projectUrl }]);
    const bindings = readFileSync(registry);
    if (!override) manifest('b'.repeat(64));
    for (const args of [['folder-sync', 'off'], ['rotate-token']]) {
      const result = await run([...args, '--format', 'json'], override);
      expect.soft(result.code, result.err).toBe(69);
      expect.soft(JSON.parse(result.out).error).toMatchObject({
        code: 'host-unverified',
        message: expect.stringContaining('OK_CLOUD_ORIGIN'),
      });
    }
    expect.soft(readFileSync(registry).equals(bindings)).toBe(true);
    expect.soft(readGatewayToken(paths.tokenPath) === token).toBe(true);
    if (!override) manifest('a'.repeat(64));
    const off = await run(['folder-sync', 'off', '--format', 'json']);
    expect(off.code, off.err).toBe(0);
    expect(JSON.parse(off.out)).toMatchObject({ brainUrl: projectUrl, sync: 'off' });
    expect(readRegistry(paths).bindings).toEqual([]);
    const rotated = await run(['rotate-token', '--format', 'json']);
    expect(rotated.code, rotated.err).toBe(0);
    const after = readGatewayToken(paths.tokenPath);
    expect(after !== null && after !== token).toBe(true);
  },
);

test('OSS prints credentials for the current gateway in JSON and text', async ({ signal }) => {
  const { host, startHost, run, paths } = await ossHost(signal);
  const call = async (url: string, credential: string) => {
    const response = await fetch(new URL('/mcp', url), {
      signal,
      method: 'POST',
      headers: {
        authorization: `Bearer ${credential}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    return { status: response.status, body: await response.text() };
  };
  const json = await run(['rotate-token', '--format', 'json'], origin);
  expect(json.code, json.err).toBe(0);
  const first = JSON.parse(json.out).token;
  expect(typeof first).toBe('string');
  expect.soft((await call(host.url, first)).status).toBe(200);
  const text = await run(['rotate-token']);
  expect(text.code, text.err).toBe(0);
  const second = /new token: (\S+)\s*$/.exec(text.out)?.[1];
  if (!second) throw new Error('Missing rotated credential');
  expect.soft((await call(host.url, second)).status).toBe(200);
  const refused = await call(host.url, first);
  expect(refused.status).toBe(401);
  expect.soft(refused.body).toContain('openknowledge-oss rotate-token');
  expect.soft(refused.body).not.toContain('gateway.token');
  const stored = readGatewayToken(paths.tokenPath);
  if (!stored) throw new Error('Missing persisted token');
  expect((await call(host.url, stored)).status).toBe(401);
  await host.stop('stop');
  const successor = await startHost();
  expect(readGatewayToken(paths.tokenPath) === stored).toBe(true);
  expect((await call(successor.url, second)).status).toBe(401);
  const current = await run(['rotate-token', '--format', 'json']);
  expect(current.code, current.err).toBe(0);
  expect((await call(successor.url, JSON.parse(current.out).token)).status).toBe(200);
});
