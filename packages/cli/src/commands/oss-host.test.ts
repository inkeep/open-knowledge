import { execFile } from 'node:child_process';
import { cpSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core';
import { cloudOriginSchema, compile } from '@inkeep/openknowledge-core/desktop-build';
import {
  answerGatewayOwnerProof,
  backgroundHostPaths,
  CONTROL_PROTOCOL_VERSION,
  ControlError,
  ensureGatewayToken,
  ensurePrivateRunDir,
  folderBindingsRegistryPath,
  GATEWAY_DISCOVERY_VERSION,
  GATEWAY_OWNER_PROOF_PATH,
  readGatewayToken,
  serveControlSocket,
} from '@inkeep/openknowledge-core/server';
import { expect, onTestFinished, test, vi } from 'vitest';
import { testHomeEnvironment } from '../../../../test-support/test-home-environment.test-helper.ts';
import { runBackgroundHost } from '../background-host/host/run-host.ts';
import { readRegistry } from '../background-host/sync/sync.ts';
import { createHostHome } from '../background-host/testing/host-process.test-helper.ts';
import * as routing from '../brain/routing.ts';
import { DEVICE_ADVICE } from '../brain/running-product.ts';
import { inProcessHost } from '../brain-checks/brain-checks.test-helper.ts';
import { runBrainCli } from '../brain-cli.ts';
import * as folderSyncWatch from './folder-sync-watch.ts';
import { controlTarget, loadFolderSyncControl, loadHostControl } from './host-control.ts';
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
  const previous = process.argv;
  onTestFinished(() => {
    process.argv = previous;
  });
  process.argv = [process.execPath, join(cli, 'dist', 'cli.mjs')];
  vi.stubEnv('OK_CLOUD_ORIGIN', undefined);
  vi.stubEnv('OK_DESKTOP_HOST_DEVICE', undefined);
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
  return { home, cli, manifest, paths, folder };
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
  const { paths, folder } = fixture;
  ensurePrivateRunDir(paths);
  ensureGatewayToken(paths);
  const serve = async (buildId: string, server?: string, linked = true) => {
    let bound = linked;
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
        'folder-sync-running': () => {
          requests.push('folder-sync-running');
          return { running: false };
        },
        folder: ({ method }) => {
          requests.push('folder');
          if (method === 'unbind') bound = false;
          return { value: null };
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

test('OSS controls use a device restart pin only when explicitly requested', () => {
  vi.stubEnv('OK_DESKTOP_HOST_DEVICE', '1');
  const { home } = ossInstall();
  const expectation = (env: NodeJS.ProcessEnv) => controlTarget(home, '1', env).options.expectation;
  expect.soft(expectation(process.env)).toMatchObject({ slot: 'oss', explicitOrigin: undefined });

  vi.stubEnv('OK_DESKTOP_HOST_DEVICE', '1');
  expect(expectation(process.env)).toMatchObject({ slot: 'oss', explicitOrigin: null });
  const child = createHostHome();
  onTestFinished(child.remove);
  expect.soft(child.env.OK_DESKTOP_HOST_DEVICE).toBeUndefined();
  const { env } = inProcessHost(home);
  expect.soft(expectation(env)).toMatchObject({ slot: 'oss', explicitOrigin: undefined });
  const retry = { ...env, OK_DESKTOP_HOST_DEVICE: '1' };
  expect(expectation(retry)).toMatchObject({ slot: 'oss', explicitOrigin: null });
  expect(() => expectation({ ...retry, OK_CLOUD_ORIGIN: origin })).toThrow(
    'A device host cannot select a Cloud server.',
  );
});

test('checkout controls require the serving manifest and retain the requested OSS service', async () => {
  const { home, paths } = ossInstall();
  const main = join(home, 'packages', 'desktop', 'out', 'main');
  mkdirSync(main, { recursive: true });
  process.argv = [process.execPath, join(home, 'packages', 'cli', 'dist', 'cli.mjs')];
  const buildId = 'c'.repeat(64);
  const manifest = join(main, 'desktop-build.json');
  const write = (command: 'serve' | 'build') => {
    const build = compile('self', {
      command,
      purpose: 'local',
      buildId,
      sourceVersion: '0.0.0-unknown',
    });
    if (build.kind !== 'checked') throw new Error(build.message);
    writeFileSync(manifest, build.bytes);
  };
  write('serve');
  const env = { OK_CLOUD_ORIGIN: origin };
  expect(controlTarget(home, '1', env)).toMatchObject({
    paths: { discoveryPath: paths.discoveryPath },
    options: { expectation: { slot: 'oss', buildId, explicitOrigin: origin } },
  });
  expect(await stopBackgroundHostForRemoval(home, undefined, env)).toEqual({ kind: 'not-running' });
  write('build');
  expect(() => controlTarget(home, '1', env)).toThrow(/different installation/);
});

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
    for (const flag of ['--json', '--format=json']) {
      const result = await run(['ps', flag]);
      expect(result.code, result.err).toBe(69);
      expect(result.err).toBe('');
      expect(JSON.parse(result.out).error).toMatchObject({
        code: 'discovery-unreadable',
        message: expect.stringContaining(paths.discoveryPath),
      });
    }
    const plain = await run(['ps']);
    expect(plain.code).toBe(69);
    expect(plain.out).toBe('');
    expect(plain.err).toContain(paths.discoveryPath);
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
      expect(result.err).toBe('');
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

function unresolvedRun(home: string) {
  let out = '';
  let err = '';
  return {
    run: async (args: string[]) => {
      out = '';
      err = '';
      const code = await runBrainCli(args, {
        home,
        cwd: home,
        installKind: 'cli',
        gateway: true,
        admission: 'unresolved',
        env: { OPENKNOWLEDGE_CHANNEL: 'oss' },
        io: {
          out: (text) => {
            out += text;
          },
          err: (text) => {
            err += text;
          },
        },
      });
      return { code, out, err };
    },
  };
}

test.for([
  { form: 'folder-sync', args: ['folder-sync', 'off', '--format', 'json'] },
  { form: 'status', args: ['status', '--json'] },
  {
    form: 'brains by name',
    args: ['brains', 'sync_folder', '--op.folder', 'Notes', '--format', 'json'],
  },
  {
    form: 'brains --args',
    args: [
      'brains',
      '--args',
      JSON.stringify({ op: { kind: 'bind_folder', folder: 'Notes' } }),
      '--format',
      'json',
    ],
  },
])(
  'an unresolved OSS $form command that reaches a verified device host answers that Cloud is unavailable',
  async ({ args }) => {
    const { home, serve } = ossControl();
    const host = await serve('a'.repeat(64));
    const result = await unresolvedRun(home).run(args);
    expect.soft(result.code, result.err).toBe(69);
    expect.soft(result.out + result.err).toContain('cloud-unavailable');
    expect.soft(result.out + result.err).toContain(DEVICE_ADVICE);
    expect(host.requests).toEqual([]);
  },
);

test('an unresolved OSS folder-sync command that reaches a verified Cloud host adopts its origin for folder lookup and control', async () => {
  const { home, paths, folder, serve } = ossControl();
  mkdirSync(paths.dataDir, { recursive: true, mode: 0o700 });
  writeFileSync(
    folderBindingsRegistryPath(paths.dataDir),
    JSON.stringify({
      version: 1,
      imported: true,
      carried: true,
      bindings: [{ projectUrl, folder, principalId: null }],
      retired: [],
    }),
  );
  const host = await serve('a'.repeat(64), origin, true);
  let out = '';
  let err = '';
  const code = await runBrainCli(['folder-sync', 'off', '--format', 'json'], {
    home,
    cwd: folder,
    installKind: 'cli',
    gateway: true,
    admission: 'unresolved',
    env: { OPENKNOWLEDGE_CHANNEL: 'oss' },
    io: {
      out: (text) => {
        out += text;
      },
      err: (text) => {
        err += text;
      },
    },
  });
  expect.soft(code, err).toBe(0);
  expect.soft(out + err).not.toContain('cloud-unavailable');
  expect.soft(out + err).not.toContain('brain-required');
  expect.soft(host.requests).toContain('folder-states');
  expect(JSON.parse(out)).toMatchObject({ brainUrl: projectUrl, sync: 'off' });
});

test('an unresolved OSS version command adopts a verified Cloud host instead of falling back to device advice', async () => {
  const { home, serve } = ossControl();
  const localCloud = 'http://127.0.0.1:1';
  await serve('a'.repeat(64), localCloud);
  const result = await unresolvedRun(home).run(['version', '--json']);
  expect.soft(result.code, result.err).toBe(0);
  const parsed = JSON.parse(result.out);
  expect.soft(parsed.cloud.origin).toBe(localCloud);
  expect(parsed.message).not.toBe(DEVICE_ADVICE);
});

test('an unresolved OSS status command refuses an unavailable host instead of falling through', async () => {
  const { home, paths } = ossControl();
  writeFileSync(paths.discoveryPath, '{', { mode: 0o600 });
  const result = await unresolvedRun(home).run(['status', '--json']);
  expect.soft(result.code, result.err).toBe(69);
  expect(JSON.parse(result.out).error).toMatchObject({
    code: 'host-unverified',
    message: expect.stringContaining(paths.discoveryPath),
  });
});

test('an unresolved OSS folder-sync reconnect refuses a draining host without starting a replacement wait', async () => {
  const { home, paths, serve } = ossControl();
  await serve('a'.repeat(64), origin);
  const current = JSON.parse(readFileSync(paths.discoveryPath, 'utf8'));
  writeFileSync(paths.discoveryPath, JSON.stringify({ ...current, draining: true }), {
    mode: 0o600,
  });
  const result = await unresolvedRun(home).run([
    'folder-sync',
    'reconnect',
    '--brain',
    projectUrl,
    '--format',
    'json',
  ]);
  expect.soft(result.code, result.err).toBe(69);
  expect(JSON.parse(result.out).error).toMatchObject({
    code: 'host-stopping',
    message: expect.stringContaining('is stopping.'),
  });
});

test('an unresolved OSS folder-sync command refuses a host that restarts on another service after verification', async () => {
  const { home, paths, folder } = ossControl();
  const port = 24821;
  const requests: string[] = [];
  let handshakes = 0;
  const control = await serveControlSocket(paths, {
    hello: () => {
      handshakes += 1;
      return {
        host: 'app',
        version: '0.0.0-unknown',
        pid: process.pid,
        port,
        slot: 'oss',
        instance: 'current',
        service:
          handshakes === 1
            ? { kind: 'configured', server: cloudOriginSchema.parse(origin) }
            : { kind: 'device' },
        buildId: 'a'.repeat(64),
      };
    },
    handlers: {
      'folder-states': () => {
        requests.push('folder-states');
        return [{ folder, projectUrl }];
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
  const result = await unresolvedRun(home).run(['folder-sync', 'off', '--format', 'json']);
  expect.soft(result.code, result.err).toBe(69);
  expect.soft(JSON.parse(result.out).error.code).toBe('host-unverified');
  expect(requests).toEqual([]);
});

test('an unresolved OSS command accepts a host verified over HTTP owner proof when its control socket is unavailable', async () => {
  const { createServer } = await import('node:http');
  const { home, paths } = ossControl();
  const token = readGatewayToken(paths.tokenPath);
  if (!token) throw new Error('Missing gateway token');
  const localCloud = 'http://127.0.0.1:1';
  const server = createServer((req, res) => {
    if (!req.url?.startsWith(GATEWAY_OWNER_PROOF_PATH)) {
      res.writeHead(404).end();
      return;
    }
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      res.writeHead(500).end();
      return;
    }
    const proof = answerGatewayOwnerProof(req.url, {
      token,
      pid: process.pid,
      port: addr.port,
      protocol: CONTROL_PROTOCOL_VERSION,
      slot: 'oss',
      buildId: 'a'.repeat(64),
      instance: 'current',
      service: { kind: 'configured', server: cloudOriginSchema.parse(localCloud) },
    });
    res.writeHead(proof ? 200 : 400, { 'content-type': 'application/json' }).end(proof ?? '');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Missing bound address');
  writeFileSync(
    paths.discoveryPath,
    JSON.stringify({
      discoveryVersion: GATEWAY_DISCOVERY_VERSION,
      pid: process.pid,
      port: addr.port,
      url: `http://127.0.0.1:${addr.port}`,
      startedAt: new Date().toISOString(),
      host: 'app',
      tokenPath: paths.tokenPath,
      controlSocket: paths.controlSocketPath,
    }),
    { mode: 0o600 },
  );
  const result = await unresolvedRun(home).run(['version', '--json']);
  expect.soft(result.code, result.err).toBe(0);
  const parsed = JSON.parse(result.out);
  expect.soft(parsed.cloud.origin).toBe(localCloud);
  expect(parsed.message).not.toBe(DEVICE_ADVICE);
});

test('an unresolved OSS upload --json refusal includes retryable and a retired OK_PROJECT pin rejects before host resolution', async () => {
  const { home, paths } = ossControl();
  writeFileSync(paths.discoveryPath, '{', { mode: 0o600 });
  const uploadResult = await unresolvedRun(home).run(['upload', 'note.md', '--json']);
  expect.soft(uploadResult.code, uploadResult.err).toBe(69);
  expect.soft(JSON.parse(uploadResult.out).error).toMatchObject({
    code: 'host-unverified',
    retryable: false,
  });
  let out = '';
  let err = '';
  const code = await runBrainCli(['exec', '--json', 'ls'], {
    home,
    cwd: home,
    installKind: 'cli',
    gateway: true,
    admission: 'unresolved',
    env: { OPENKNOWLEDGE_CHANNEL: 'oss', OK_PROJECT: 'alpha' },
    io: {
      out: (text) => {
        out += text;
      },
      err: (text) => {
        err += text;
      },
    },
  });
  expect.soft(code, err).toBe(64);
  expect(JSON.parse(out)).toMatchObject({
    error: { code: 'invalid-brain' },
  });
});

test('an unresolved OSS upload --json reports retryable true while draining and status reports host-too-new for a newer discovery format', async () => {
  const { home, paths, serve } = ossControl();
  await serve('a'.repeat(64), origin);
  const current = JSON.parse(readFileSync(paths.discoveryPath, 'utf8'));
  writeFileSync(paths.discoveryPath, JSON.stringify({ ...current, draining: true }), {
    mode: 0o600,
  });
  const draining = await unresolvedRun(home).run(['upload', 'note.md', '--json']);
  expect.soft(draining.code, draining.err).toBe(69);
  expect.soft(JSON.parse(draining.out).error).toMatchObject({
    code: 'host-stopping',
    retryable: true,
  });
  writeFileSync(
    paths.discoveryPath,
    JSON.stringify({ ...current, discoveryVersion: GATEWAY_DISCOVERY_VERSION + 1 }),
    { mode: 0o600 },
  );
  const newer = await unresolvedRun(home).run(['status', '--json']);
  expect.soft(newer.code, newer.err).toBe(69);
  const newerError = JSON.parse(newer.out).error;
  expect.soft(newerError).toMatchObject({
    code: 'host-too-new',
  });
  expect.soft(newerError.message).toContain('Update OpenKnowledge-OSS');
  expect(newerError.message).not.toContain('agent session');
});
