import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SlidevPluginStatus } from '@inkeep/openknowledge-core/desktop-bridge';
import {
  ensureManagedRuntime,
  type InstallLog,
  RuntimeInstallError,
} from '@inkeep/openknowledge-server';
import { afterEach, expect, test, vi } from 'vitest';
import type {
  CommandResult,
  RunCommand,
  SlidevPlugin,
  SlidevPluginOptions,
} from './slidev-plugin.ts';

const logged = vi.hoisted(() => ({ warn: vi.fn() }));

vi.mock('../desktop-logger.ts', () => ({
  getLogger: () => ({ info: vi.fn(), warn: logged.warn, error: vi.fn(), debug: vi.fn() }),
}));

import {
  excludeWorkingDirectoryFromProgramLookup,
  isProgramLookupSwitch,
} from '@inkeep/openknowledge-core/util/windows-program-lookup';
import { createAppWindowRegistry } from '../app-windows/registry.ts';
import { pageWindow } from '../landing/landing.test-helper.ts';
import { cloudBrain, localBrain } from '../landing/references.test-helper.ts';
import { createSlidevPlugin, installForSender, runCommand } from './slidev-plugin.ts';

const roots: string[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const SILENT: InstallLog = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };

interface Call {
  readonly file: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly env: NodeJS.ProcessEnv;
  readonly signal: AbortSignal;
}

type Step = (call: Call) => Promise<CommandResult> | CommandResult;

const PASS: CommandResult = { exitCode: 0, signal: null, stderr: '' };
const SIZE = { downloadMB: 119, installedMB: 531 };

function fixture(lock = '{"lockfileVersion":3}', declared: object = SIZE) {
  const base = mkdtempSync(join(tmpdir(), 'ok-slidev-plugin-'));
  roots.push(base);
  const shipped = join(base, 'shipped');
  mkdirSync(shipped);
  const manifest = {
    packageJson: join(shipped, 'package.json'),
    lockfile: join(shipped, 'package-lock.json'),
    payload: join(shipped, 'payload.mjs'),
  };
  writeFileSync(
    manifest.packageJson,
    JSON.stringify({ name: 'ok-slidev-plugin', openKnowledge: declared }),
  );
  writeFileSync(manifest.lockfile, lock);
  writeFileSync(manifest.payload, "export * from '@slidev/cli';");
  return { base, manifest, root: join(base, 'home', 'plugins', 'slidev') };
}

const KILLED: CommandResult = { exitCode: null, signal: 'SIGTERM', stderr: '' };

function untilAborted(call: Call): Promise<CommandResult> {
  if (call.signal.aborted) return Promise.resolve(KILLED);
  return new Promise((resolve) => {
    call.signal.addEventListener('abort', () => resolve(KILLED), { once: true });
  });
}

async function settled(plugin: SlidevPlugin): Promise<SlidevPluginStatus> {
  for (;;) {
    const current = await plugin.status();
    if (current.state !== 'installing') return current;
    await new Promise((resolve) => setImmediate(resolve));
  }
}

async function installed(plugin: SlidevPlugin): Promise<SlidevPluginStatus> {
  await plugin.requestInstall();
  return settled(plugin);
}

function harness(
  overrides: Partial<SlidevPluginOptions> & { npm?: Step; verify?: Step } = {},
  setup = fixture(),
) {
  const { npm = () => PASS, verify = () => PASS, ...rest } = overrides;
  const calls: Call[] = [];
  const run: RunCommand = async (file, args, { cwd, env, signal }) => {
    const call = { file, args, cwd, env, signal };
    calls.push(call);
    if (args.includes('ci')) {
      const cache = args.find((arg) => arg.startsWith('--cache='))?.slice('--cache='.length);
      if (cache) mkdirSync(cache, { recursive: true });
      const result = await npm(call);
      if (result.exitCode === 0)
        mkdirSync(join(cwd, 'node_modules', '@slidev', 'cli'), { recursive: true });
      return result;
    }
    return verify(call);
  };
  const binDir = join(setup.base, 'runtime', 'bin');
  const options: SlidevPluginOptions = {
    manifest: setup.manifest,
    root: setup.root,
    verifier: { executable: '/Applications/OK.app/Contents/MacOS/OK', script: '/res/verify.mjs' },
    runtimeSupported: () => true,
    ensureRuntime: async () => ({ binDir }),
    runtimeDownloadMB: async () => 45,
    env: {
      PATH: '/usr/bin',
      HOME: '/home/u',
      npm_config_registry: 'https://evil.example/',
      HTTPS_PROXY: 'http://proxy:8080',
    },
    platform: 'darwin',
    pid: 4242,
    networkRetryDelaysMs: [],
    run,
    ...rest,
  };
  const npmCalls = () => calls.filter((call) => call.args.includes('ci'));
  return { plugin: createSlidevPlugin(options), calls, npmCalls, binDir, ...setup };
}

const rootEntries = (root: string) => (existsSync(root) ? readdirSync(root).sort() : []);

test('a fresh install moves from absent through installing to a ready payload directory', async () => {
  const npmRun = Promise.withResolvers<CommandResult>();
  const { plugin, calls, binDir, root } = harness({ npm: () => npmRun.promise });
  await expect(plugin.status()).resolves.toEqual({ state: 'absent' });

  await expect(plugin.requestInstall()).resolves.toEqual({ state: 'installing' });
  await expect(plugin.status()).resolves.toEqual({ state: 'installing' });
  await vi.waitFor(() => expect(calls).toHaveLength(1));
  npmRun.resolve(PASS);
  await expect(settled(plugin)).resolves.toEqual({ state: 'ready' });

  const payloadRoot = await plugin.payloadRoot();
  expect(payloadRoot.startsWith(join(root, ''))).toBe(true);
  expect(readdirSync(payloadRoot).sort()).toEqual([
    'node_modules',
    'package-lock.json',
    'package.json',
    'payload.mjs',
  ]);
  await expect(plugin.status()).resolves.toEqual({ state: 'ready' });

  const [npm, verify] = calls;
  expect(npm?.file).toBe(join(binDir, 'node'));
  expect(npm?.args[0]).toBe(join(binDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  expect(npm?.args).toEqual(
    expect.arrayContaining([
      'ci',
      '--ignore-scripts',
      '--omit=dev',
      '--registry=https://registry.npmjs.org/',
      expect.stringMatching(/^--userconfig=.+user\.npmrc$/),
      expect.stringMatching(/^--globalconfig=.+global\.npmrc$/),
      expect.stringMatching(/^--cache=/),
    ]),
  );
  expect(npm?.env).toEqual({
    PATH: `${binDir}:/usr/bin`,
    HOME: '/home/u',
    HTTPS_PROXY: 'http://proxy:8080',
  });
  expect(verify).toMatchObject({
    file: '/Applications/OK.app/Contents/MacOS/OK',
    args: ['/res/verify.mjs', npm?.cwd, '--natives'],
    env: { ELECTRON_RUN_AS_NODE: '1' },
  });
  expect(rootEntries(root)).toEqual([payloadRoot.slice(root.length + 1)]);
});

test('a later app session reads readiness from disk without running anything', async () => {
  const setup = fixture();
  await installed(harness({}, setup).plugin);
  const next = harness({}, setup);
  await expect(next.plugin.status()).resolves.toEqual({ state: 'ready' });
  expect(next.calls).toEqual([]);
});

test('an install request for a tree already on disk reports ready and runs nothing', async () => {
  const setup = fixture();
  await installed(harness({}, setup).plugin);
  const next = harness({}, setup);
  await expect(next.plugin.requestInstall()).resolves.toEqual({ state: 'ready' });
  await expect(next.plugin.status()).resolves.toEqual({ state: 'ready' });
  expect(next.calls).toEqual([]);
});

test.each([
  { source: 'main window', kind: 'main', noteBrain: undefined, isMainFrame: true, refusal: null },
  {
    source: 'Cloud brain note',
    kind: 'note',
    noteBrain: cloudBrain(1),
    isMainFrame: true,
    refusal: null,
  },
  {
    source: 'device brain note',
    kind: 'note',
    noteBrain: localBrain(1),
    isMainFrame: true,
    refusal: null,
  },
  {
    source: 'main window sub-frame',
    kind: 'main',
    noteBrain: undefined,
    isMainFrame: false,
    refusal: 'not-main-frame',
  },
  {
    source: 'device brain note sub-frame',
    kind: 'note',
    noteBrain: localBrain(1),
    isMainFrame: false,
    refusal: 'not-main-frame',
  },
  {
    source: 'note whose brain is unknown',
    kind: 'note',
    noteBrain: undefined,
    isMainFrame: true,
    refusal: 'not-brain-window',
  },
  {
    source: 'lone-file window',
    kind: 'lone-file',
    noteBrain: undefined,
    isMainFrame: true,
    refusal: 'not-brain-window',
  },
  {
    source: 'lone-file window reported with a Cloud brain',
    kind: 'lone-file',
    noteBrain: cloudBrain(1),
    isMainFrame: true,
    refusal: 'not-brain-window',
  },
  {
    source: 'lone-file window reported with a device brain',
    kind: 'lone-file',
    noteBrain: localBrain(1),
    isMainFrame: true,
    refusal: 'not-brain-window',
  },
  {
    source: 'terminal window',
    kind: 'terminal',
    noteBrain: localBrain(1),
    isMainFrame: true,
    refusal: 'not-brain-window',
  },
  {
    source: 'webContents that is not an app window',
    kind: null,
    noteBrain: undefined,
    isMainFrame: true,
    refusal: 'not-brain-window',
  },
] as const)(
  'Slidev download admission for a $source',
  async ({ kind, noteBrain, isMainFrame, refusal }) => {
    const { registry, add } = createAppWindowRegistry();
    const window = kind === null ? null : add(pageWindow(1, []), kind, null);
    const { plugin, npmCalls } = harness();
    const refusals: string[] = [];
    const status = await installForSender(
      { webContentsId: window?.webContentsId ?? pageWindow(2, []).webContents.id, isMainFrame },
      {
        plugin,
        windowByContents: registry.byWebContents,
        noteBrain: (id) => (id === window?.id ? noteBrain : undefined),
        refused: (reason) => refusals.push(reason),
      },
    );
    if (refusal === null) {
      expect(status).toEqual({ state: 'installing' });
      await expect(settled(plugin)).resolves.toEqual({ state: 'ready' });
      expect(npmCalls()).toHaveLength(1);
      expect(refusals).toEqual([]);
    } else {
      expect(status).toEqual({ state: 'absent' });
      await expect(plugin.status()).resolves.toEqual({ state: 'absent' });
      expect(npmCalls()).toEqual([]);
      expect(refusals).toEqual([refusal]);
    }
  },
);

test('repeated install requests for an absent tree report installing at once and share one npm run', async () => {
  const npmRun = Promise.withResolvers<CommandResult>();
  const { plugin, npmCalls } = harness({ npm: () => npmRun.promise });
  await expect(plugin.requestInstall()).resolves.toEqual({ state: 'installing' });
  await expect(plugin.requestInstall()).resolves.toEqual({ state: 'installing' });
  await vi.waitFor(() => expect(npmCalls()).toHaveLength(1));
  npmRun.resolve(PASS);
  await expect(settled(plugin)).resolves.toEqual({ state: 'ready' });
  expect(npmCalls()).toHaveLength(1);
});

test.each([
  ['a platform with no managed Node.js', 'unsupported', { runtimeSupported: () => false }],
  [
    'a Node.js download that cannot reach its server',
    'network',
    {
      ensureRuntime: (signal: AbortSignal) => {
        const runtimeRoot = mkdtempSync(join(tmpdir(), 'ok-slidev-runtime-'));
        roots.push(runtimeRoot);
        return ensureManagedRuntime('node', SILENT, {
          signal,
          root: runtimeRoot,
          fetchImpl: (_url, init) => fetch('http://127.0.0.1:1/', init),
        });
      },
    },
  ],
  [
    'a Node.js archive with the wrong checksum',
    'verify',
    {
      ensureRuntime: () =>
        Promise.reject(new RuntimeInstallError('checksum mismatch for node.tar.gz')),
    },
  ],
  [
    'a full disk while installing Node.js',
    'internal',
    {
      ensureRuntime: () =>
        Promise.reject(
          new RuntimeInstallError('installing node v24 failed: could not write node.tar.gz', {
            cause: new Error('could not write node.tar.gz: no space', {
              cause: Object.assign(new Error('no space'), { code: 'ENOSPC' }),
            }),
          }),
        ),
    },
  ],
  [
    'an npm network error',
    'network',
    { npm: () => ({ exitCode: 1, signal: null, stderr: 'npm error code ECONNRESET\n' }) },
  ],
  [
    'a registry outage',
    'network',
    { npm: () => ({ exitCode: 1, signal: null, stderr: 'npm error code E503\n' }) },
  ],
  [
    'a tarball whose bytes do not match the lock',
    'verify',
    { npm: () => ({ exitCode: 1, signal: null, stderr: 'npm error code EINTEGRITY\n' }) },
  ],
  [
    'a full disk under npm',
    'internal',
    {
      npm: () => ({
        exitCode: 1,
        signal: null,
        stderr: 'npm error code ENOSPC\nnpm error network write failed\n',
      }),
    },
  ],
  [
    'a verifier refusal',
    'verify',
    {
      verify: () => ({ exitCode: 2, signal: null, stderr: 'Slidev toolchain version mismatch\n' }),
    },
  ],
  [
    'a verifier crash',
    'internal',
    { verify: () => ({ exitCode: 1, signal: null, stderr: 'TypeError\n' }) },
  ],
] as const)(
  '%s fails the install as %s and leaves no payload, staging tree or cache behind',
  async (_cause, reason, overrides) => {
    const { plugin, root } = harness(overrides);
    await expect(installed(plugin)).resolves.toEqual({ state: 'failed', reason });
    await expect(plugin.status()).resolves.toEqual({ state: 'failed', reason });
    expect(existsSync(await plugin.payloadRoot())).toBe(false);
    const id = (await plugin.payloadRoot()).slice(root.length + 1);
    expect(rootEntries(root)).toEqual([`${id}.failed`]);
  },
);

const NPM_RESET: CommandResult = {
  exitCode: 1,
  signal: null,
  stderr: 'npm error code ECONNRESET\n',
};

function runtimeFailing(failures: number, failure: () => Error, setup = fixture()) {
  const binDir = join(setup.base, 'runtime', 'bin');
  let calls = 0;
  return {
    setup,
    runtimeCalls: () => calls,
    ensureRuntime: async () => {
      calls += 1;
      if (calls <= failures) throw failure();
      return { binDir };
    },
  };
}

const runtimeUnreachable = () =>
  new RuntimeInstallError('installing node v24 failed: fetch failed', {
    cause: new TypeError('fetch failed', {
      cause: Object.assign(new Error('connect ETIMEDOUT 104.16.213.131:443'), {
        code: 'ETIMEDOUT',
      }),
    }),
  });

test('a Node.js download that fails to connect is retried and the install becomes ready without recording a failure', async () => {
  const runtime = runtimeFailing(1, runtimeUnreachable);
  const { plugin, npmCalls, root } = harness(
    { networkRetryDelaysMs: [0, 0], ensureRuntime: runtime.ensureRuntime },
    runtime.setup,
  );
  await expect(installed(plugin)).resolves.toEqual({ state: 'ready' });
  expect(runtime.runtimeCalls()).toBe(2);
  expect(npmCalls()).toHaveLength(1);
  expect(rootEntries(root).filter((entry) => entry.endsWith('.failed'))).toEqual([]);
});

test('a Node.js download that fails to connect on every attempt fails as network after the retries run out', async () => {
  const runtime = runtimeFailing(Number.POSITIVE_INFINITY, runtimeUnreachable);
  const { plugin, npmCalls } = harness(
    { networkRetryDelaysMs: [0, 0], ensureRuntime: runtime.ensureRuntime },
    runtime.setup,
  );
  await expect(installed(plugin)).resolves.toEqual({ state: 'failed', reason: 'network' });
  expect(runtime.runtimeCalls()).toBe(3);
  expect(npmCalls()).toEqual([]);
});

test('a Node.js download failure that is not a network failure is not retried', async () => {
  const runtime = runtimeFailing(
    Number.POSITIVE_INFINITY,
    () => new RuntimeInstallError('checksum mismatch for node.tar.gz'),
  );
  const { plugin } = harness(
    { networkRetryDelaysMs: [0, 0], ensureRuntime: runtime.ensureRuntime },
    runtime.setup,
  );
  await expect(installed(plugin)).resolves.toEqual({ state: 'failed', reason: 'verify' });
  expect(runtime.runtimeCalls()).toBe(1);
});

test('an npm network failure is not downloaded again, since npm retries its own requests', async () => {
  const { plugin, npmCalls } = harness({ networkRetryDelaysMs: [0, 0], npm: () => NPM_RESET });
  await expect(installed(plugin)).resolves.toEqual({ state: 'failed', reason: 'network' });
  expect(npmCalls()).toHaveLength(1);
});

test('quitting while waiting to retry stops the install without recording a failure', async () => {
  const runtime = runtimeFailing(Number.POSITIVE_INFINITY, runtimeUnreachable);
  const { plugin, root } = harness(
    { networkRetryDelaysMs: [60_000], ensureRuntime: runtime.ensureRuntime },
    runtime.setup,
  );
  logged.warn.mockClear();
  await plugin.requestInstall();
  await vi.waitFor(() =>
    expect(logged.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'slidev.plugin.install.retry', delayMs: 60_000 }),
      expect.any(String),
    ),
  );
  plugin.stop();
  await expect(settled(plugin)).resolves.toEqual({ state: 'absent' });
  expect(runtime.runtimeCalls()).toBe(1);
  expect(rootEntries(root).filter((entry) => entry.endsWith('.failed'))).toEqual([]);
});

test('a failure survives a relaunch until the user tries again', async () => {
  const setup = fixture();
  const outcomes: CommandResult[] = [
    { exitCode: 1, signal: null, stderr: 'npm error code ETIMEDOUT' },
  ];
  const npm = () => outcomes.shift() ?? PASS;
  await expect(installed(harness({ npm }, setup).plugin)).resolves.toEqual({
    state: 'failed',
    reason: 'network',
  });

  const relaunched = harness({ npm }, setup);
  await expect(relaunched.plugin.status()).resolves.toEqual({ state: 'failed', reason: 'network' });
  expect(relaunched.calls).toEqual([]);

  await expect(installed(relaunched.plugin)).resolves.toEqual({ state: 'ready' });
  await expect(harness({ npm }, setup).plugin.status()).resolves.toEqual({ state: 'ready' });
});

test('an app update with a new lockfile forgets the failure recorded for the old one', async () => {
  const setup = fixture('{"lockfileVersion":3,"v":1}');
  await installed(harness({ runtimeSupported: () => false }, setup).plugin);
  writeFileSync(setup.manifest.lockfile, '{"lockfileVersion":3,"v":2}');
  const updated = harness({}, setup);
  await expect(updated.plugin.status()).resolves.toEqual({ state: 'absent' });
  await updated.plugin.removeOutdatedInstalls();
  expect(rootEntries(setup.root)).toEqual([]);
});

const DEADLINE_MS = 1000;

test.each([
  ['downloading Node.js', 'network', [DEADLINE_MS, 0, 0]],
  ['running npm', 'network', [600, 400, 0]],
  [
    'verifying, with only what npm and Node.js left of one shared deadline',
    'internal',
    [600, 300, 100],
  ],
] as const)(
  'a deadline that runs out while %s stops that step, fails as %s and frees the slot',
  async (_stage, reason, [runtimeMs, npmMs, verifyMs]) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const spend = (ms: number, call: Call) => {
      vi.advanceTimersByTime(ms);
      return call.signal.aborted ? KILLED : PASS;
    };
    const { plugin, root, calls, binDir } = harness({
      installDeadlineMs: DEADLINE_MS,
      ensureRuntime: async (signal) => {
        vi.advanceTimersByTime(runtimeMs);
        if (signal.aborted) throw signal.reason;
        return { binDir };
      },
      npm: (call) => spend(npmMs, call),
      verify: (call) => spend(verifyMs, call),
    });
    await expect(installed(plugin)).resolves.toEqual({ state: 'failed', reason });
    for (const call of calls) expect(call.signal.aborted).toBe(true);
    const id = (await plugin.payloadRoot()).slice(root.length + 1);
    expect(rootEntries(root)).toEqual([`${id}.failed`]);
  },
);

test('quitting mid-install stops npm, records no failure and leaves nothing behind', async () => {
  const setup = fixture();
  const { plugin, npmCalls } = harness({ npm: untilAborted }, setup);
  await plugin.requestInstall();
  await vi.waitFor(() => expect(npmCalls()).toHaveLength(1));
  plugin.stop();
  await expect(settled(plugin)).resolves.toEqual({ state: 'absent' });
  expect(npmCalls()[0]?.signal.aborted).toBe(true);
  expect(rootEntries(setup.root)).toEqual([]);
  await expect(harness({}, setup).plugin.status()).resolves.toEqual({ state: 'absent' });
});

test('startup removes outdated installs, their failure records and abandoned staging trees', async () => {
  const setup = fixture('{"lockfileVersion":3,"v":1}');
  const before = harness({}, setup);
  await installed(before.plugin);
  const outdated = (await before.plugin.payloadRoot()).slice(setup.root.length + 1);
  for (const dir of ['unrelated', '.install-abandoned-1111-x', '.install-live-4242-y'])
    mkdirSync(join(setup.root, dir));
  writeFileSync(join(setup.root, `${outdated}.failed`), 'verify\n');

  writeFileSync(setup.manifest.lockfile, '{"lockfileVersion":3,"v":2}');
  const after = harness({}, setup);
  await after.plugin.removeOutdatedInstalls();
  expect(rootEntries(setup.root)).toEqual(['.install-live-4242-y', 'unrelated']);
  await expect(installed(after.plugin)).resolves.toEqual({ state: 'ready' });
  expect(await after.plugin.payloadRoot()).not.toBe(join(setup.root, outdated));
});

test('an unreadable plugin folder is logged, not fatal, and a failed manifest read is retried', async () => {
  const setup = fixture();
  mkdirSync(join(setup.base, 'home', 'plugins'), { recursive: true });
  writeFileSync(setup.root, 'not a folder');
  const blocked = harness({}, setup);
  await expect(blocked.plugin.removeOutdatedInstalls()).resolves.toBeUndefined();
  await expect(blocked.plugin.status()).resolves.toEqual({ state: 'absent' });

  const missingPayload = fixture();
  rmSync(missingPayload.manifest.payload);
  const retried = harness({}, missingPayload);
  await expect(retried.plugin.status()).rejects.toThrow();
  writeFileSync(missingPayload.manifest.payload, "export * from '@slidev/cli';");
  await expect(retried.plugin.status()).resolves.toEqual({ state: 'absent' });
});

test('a damaged install found after an early compiler exit is removed once, so it can be reinstalled', async () => {
  const setup = fixture();
  await installed(harness({}, setup).plugin);
  const verdicts: CommandResult[] = [{ exitCode: 2, signal: null, stderr: 'missing native' }];
  const session = harness({ verify: () => verdicts.shift() ?? PASS }, setup);

  await session.plugin.suspect();
  await expect(session.plugin.status()).resolves.toEqual({ state: 'absent' });
  expect(rootEntries(setup.root)).toEqual([]);

  await expect(installed(session.plugin)).resolves.toEqual({ state: 'ready' });
  const runsAfterReinstall = session.calls.length;
  await session.plugin.suspect();
  expect(session.calls).toHaveLength(runsAfterReinstall);
  await expect(session.plugin.status()).resolves.toEqual({ state: 'ready' });
});

test.each([
  ['passes', { verify: () => PASS }],
  ['crashes', { verify: () => ({ exitCode: 1, signal: null, stderr: 'TypeError: boom\n' }) }],
  ['is killed', { verify: () => ({ exitCode: null, signal: 'SIGKILL', stderr: '' }) }],
  ['runs out of time', { verify: untilAborted, suspectVerifyDeadlineMs: 20 }],
  [
    'cannot be started',
    {
      verify: () => Promise.reject(Object.assign(new Error('spawn EACCES'), { code: 'EACCES' })),
    },
  ],
] as const)(
  'an early compiler exit keeps the install when the re-check %s, and re-checks it only once',
  async (_outcome, overrides) => {
    const setup = fixture();
    await installed(harness({}, setup).plugin);
    const session = harness(overrides, setup);
    await expect(session.plugin.suspect()).resolves.toBeUndefined();
    await session.plugin.suspect();
    expect(session.calls.map((call) => call.args.at(-1))).toEqual(['--natives']);
    await expect(session.plugin.status()).resolves.toEqual({ state: 'ready' });
  },
);

test('the reported download includes Node.js only while the managed copy is missing', async () => {
  const missing = harness({ runtimeDownloadMB: async () => 45 });
  await expect(missing.plugin.size()).resolves.toEqual({ downloadMB: 164, installedMB: 531 });
  const present = harness({ runtimeDownloadMB: async () => 0 });
  await expect(present.plugin.size()).resolves.toEqual(SIZE);
});

test('the download size stays the same for a whole install after Node.js arrives', async () => {
  const npmRun = Promise.withResolvers<CommandResult>();
  let nodeMissing = true;
  const { plugin, npmCalls, binDir } = harness({
    runtimeDownloadMB: async () => (nodeMissing ? 45 : 0),
    ensureRuntime: async () => {
      nodeMissing = false;
      return { binDir };
    },
    npm: () => npmRun.promise,
  });
  await plugin.requestInstall();
  await expect(plugin.size()).resolves.toEqual({ downloadMB: 164, installedMB: 531 });
  await vi.waitFor(() => expect(npmCalls()).toHaveLength(1));
  await expect(plugin.size()).resolves.toEqual({ downloadMB: 164, installedMB: 531 });
  npmRun.resolve(PASS);
  await expect(settled(plugin)).resolves.toEqual({ state: 'ready' });
  await expect(plugin.size()).resolves.toEqual(SIZE);
});

test('re-measured size metadata keeps the installed tree, and missing metadata fails only the size', async () => {
  const setup = fixture('{"lockfileVersion":3}', SIZE);
  const first = harness({}, setup);
  await installed(first.plugin);
  const payloadRoot = await first.plugin.payloadRoot();

  writeFileSync(
    setup.manifest.packageJson,
    JSON.stringify({
      name: 'ok-slidev-plugin',
      openKnowledge: { downloadMB: 120, installedMB: 540 },
    }),
  );
  const remeasured = harness({}, setup);
  await expect(remeasured.plugin.payloadRoot()).resolves.toBe(payloadRoot);
  await expect(remeasured.plugin.status()).resolves.toEqual({ state: 'ready' });
  await expect(remeasured.plugin.size()).resolves.toEqual({ downloadMB: 165, installedMB: 540 });

  writeFileSync(setup.manifest.packageJson, JSON.stringify({ name: 'ok-slidev-plugin' }));
  const unmeasured = harness({}, setup);
  await expect(unmeasured.plugin.status()).resolves.toEqual({ state: 'ready' });
  await expect(unmeasured.plugin.payloadRoot()).resolves.toBe(payloadRoot);
  await expect(unmeasured.plugin.size()).rejects.toThrow('openKnowledge');
});

test('on Windows npm runs from node.exe with the managed folder first on the Path key the parent uses', async () => {
  const { plugin, npmCalls, binDir } = harness({
    platform: 'win32',
    env: { Path: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows', npm_config_cache: 'X' },
  });
  await expect(installed(plugin)).resolves.toEqual({ state: 'ready' });
  const [npm] = npmCalls();
  expect(npm?.file).toBe(join(binDir, 'node.exe'));
  expect(npm?.args[0]).toBe(join(binDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  expect(npm?.env).toEqual({ Path: `${binDir};C:\\Windows\\System32`, SystemRoot: 'C:\\Windows' });
});

test('on Windows npm and the verifier keep the program lookup switch the app set', async () => {
  const env: NodeJS.ProcessEnv = { Path: 'C:\\Windows\\System32', SystemRoot: 'C:\\Windows' };
  excludeWorkingDirectoryFromProgramLookup(env, 'win32');
  const { plugin, calls } = harness({ platform: 'win32', env });
  await expect(installed(plugin)).resolves.toEqual({ state: 'ready' });
  expect(calls).toHaveLength(2);
  for (const call of calls) {
    expect(Object.keys(call.env).filter(isProgramLookupSwitch)).toHaveLength(1);
  }
});

test('aborting a running command terminates the child through its handle and reports how it ended', async () => {
  const controller = new AbortController();
  const running = runCommand(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    cwd: tmpdir(),
    env: { ELECTRON_RUN_AS_NODE: '1' },
    signal: controller.signal,
  });
  controller.abort();
  const result = await running;
  expect(result.exitCode).toBeNull();
  expect(result.signal).toBe('SIGTERM');
});
