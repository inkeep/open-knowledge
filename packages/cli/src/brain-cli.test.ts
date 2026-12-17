import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  CLI_IDENTITIES,
  MACHINE_ID_FILENAME,
  OPENKNOWLEDGE_DIR,
} from '@inkeep/openknowledge-core/brain-discovery';
import { makeLocalEndpointCertificate } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { startLocalFolderHost } from '@inkeep/openknowledge-node-sqlite-host/local-folder';
import { markServerLockDraining } from '@inkeep/openknowledge-server';
import { brainToolDefinitions } from '@inkeep/openknowledge-server/brain-tool-definitions';
import { afterEach, expect, test, vi } from 'vitest';
import { testAuthorityRegistryPath } from '../../../test-support/server-authority-registry.test-helper.ts';
import {
  createLocalFolderBrain,
  startFolderBrainHost,
} from './background-host/testing/local-folder-brain.test-helper.ts';
import { ossInstall } from './brain/oss-install.test-helper.ts';
import { DEVICE_ADVICE } from './brain/running-product.ts';
import { brainCliSubprocesses } from './brain/subprocess.test-helper.ts';
import { runBrainCli } from './brain-cli.ts';
import { cliCloudPointerPath, cliCloudStateDirectory } from './commands/pointer.ts';

const { runBrainCliProcess: run, startBrainCliProcess } = brainCliSubprocesses();

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.unstubAllEnvs();
});

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'ok-c-'));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  vi.stubEnv('HOME', home);
  await mkdir(join(home, OPENKNOWLEDGE_DIR), { recursive: true });
  await writeFile(join(home, OPENKNOWLEDGE_DIR, MACHINE_ID_FILENAME), 'us008-fixture-machine\n');
  const stateRoot = join(home, CLI_IDENTITIES.stable.stateDirectory);
  const alpha = await createLocalFolderBrain('alpha', {
    stateRoot,
    channel: 'stable',
    files: {},
  });
  const beta = await createLocalFolderBrain('beta', {
    stateRoot,
    channel: 'stable',
    files: {},
  });
  for (const brain of [alpha, beta]) {
    const host = await startFolderBrainHost(brain, { stateRoot });
    cleanups.push(() => host.close());
  }
  return { home, alpha, beta };
}

test('a reader that closes early ends the CLI with no stack', async () => {
  const { home } = await fixture();
  const { child, exited } = startBrainCliProcess(home, ['ps']);
  child.stdout?.destroy();
  expect(await exited).toMatchObject({ code: 0, err: '' });
});

test('a failing command keeps its own exit status when its reader closes early', async () => {
  const { home } = await fixture();
  const { child, exited } = startBrainCliProcess(home, [
    'exec',
    '--brain',
    'projects/alpha',
    'echo shown; false',
  ]);
  child.stdout?.destroy();
  expect(await exited).toMatchObject({ code: 1 });
});

test('spawned production entry preserves exact stdout and stderr', async () => {
  const { home } = await fixture();
  const raw = await run(home, ['exec', '--brain', 'projects/alpha', "printf 'one\\n\\ntwo'"]);
  expect(raw).toEqual({
    code: 0,
    out: 'one\n\ntwo',
    err: '',
  });
  const provided = await run(home, [
    'exec',
    '--brain',
    'projects/alpha',
    '--args',
    JSON.stringify({ stdin: 'caller text é\n' }),
    'cat',
  ]);
  expect(provided).toEqual({
    code: 0,
    out: 'caller text é\n',
    err: '',
  });
});

test('spawned production entry accepts a long summary without output', async () => {
  const { home } = await fixture();
  const longSummary = await run(home, [
    'exec',
    '--brain',
    'projects/alpha',
    '--summary',
    'x'.repeat(81),
    'true',
  ]);
  expect(longSummary).toEqual({ code: 0, out: '', err: '' });
});

test('spawned production entry keeps the shell status and saves completed writes', async () => {
  const { home } = await fixture();
  const write = await run(home, [
    'exec',
    '--brain',
    'projects/alpha',
    '--json',
    'echo saved > note.md; false',
  ]);
  expect(write.code, write.err).toBe(1);
  const body = JSON.parse(write.out);
  expect(
    brainToolDefinitions()
      .find((entry) => entry.name === 'exec')
      ?.config.outputSchema.safeParse(body).success,
  ).toBe(true);
  expect(body.wrote).toContainEqual(expect.objectContaining({ path: '/brain/note.md' }));
  expect((await run(home, ['exec', '--brain', 'projects/alpha', 'cat note.md'])).out).toBe(
    'saved\n',
  );
});

test('spawned production entry refuses the whole write when one path is blocked', async () => {
  const { home } = await fixture();
  const refused = await run(home, [
    'exec',
    '--brain',
    'projects/alpha',
    `echo new > untouched.md; echo bad > ${OPENKNOWLEDGE_DIR}/blocked`,
  ]);
  expect(refused.code, refused.err).toBe(65);
  expect(refused.err).toContain(`${OPENKNOWLEDGE_DIR}/blocked`);
  expect(refused.err).toContain('Nothing was applied');
  expect(
    (await run(home, ['exec', '--brain', 'projects/alpha', 'test ! -f untouched.md'])).code,
  ).toBe(0);
});

test('spawned explicit and app pins beat cwd and remote workdir never changes invocation context', async () => {
  const { home, alpha, beta } = await fixture();
  const seeded = await Promise.all(
    ['alpha', 'beta'].map((name) =>
      run(home, [
        'exec',
        '--brain',
        `projects/${name}`,
        `echo ${name} > identity.md; mkdir -p nested`,
      ]),
    ),
  );
  for (const result of seeded) expect(result.code, result.err).toBe(0);
  const [explicit, appPinned, fromDirectory, remoteWorkdir] = await Promise.all([
    run(
      home,
      ['exec', '--brain', 'projects/alpha', 'cat identity.md'],
      { OK_BRAIN: 'projects/beta' },
      beta.contentRoot,
    ),
    run(home, ['exec', 'cat identity.md'], { OK_BRAIN: 'projects/beta' }, alpha.contentRoot),
    run(home, ['exec', 'cat identity.md'], {}, alpha.contentRoot),
    run(home, ['exec', '-w', 'nested', 'pwd'], { OK_BRAIN_ID: alpha.projectId }),
  ]);
  expect(explicit.out).toBe('alpha\n');
  expect(appPinned.out).toBe('beta\n');
  expect(fromDirectory.out).toBe('alpha\n');
  expect(remoteWorkdir.out).toBe('/brain/nested\n');
  const invalid = await run(home, ['exec', '--brain', '../wrong', 'pwd'], {
    OK_BRAIN: 'projects/alpha',
  });
  expect(invalid.code).toBe(64);
  expect(invalid.out).toBe('');
  expect((await run(home, ['--brain', '../wrong', 'brains'])).code).toBe(64);
  const listed = await run(home, ['--brain', 'projects/beta', 'brains', '--json']);
  expect(listed.code, listed.err).toBe(0);
  expect(
    JSON.parse(listed.out).brains.filter((brain: { pinned?: boolean }) => brain.pinned),
  ).toEqual([expect.objectContaining({ qualifiedName: 'this-device/beta' })]);
});

test('a spawned CLI refuses the earlier OK_PROJECT pin, naming the brain spellings', async () => {
  const home = await mkdtemp(join(tmpdir(), 'ok-earlier-names-'));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const [pin, openStdin] = await Promise.all([
    run(home, ['exec', 'pwd'], { OK_PROJECT: 'projects/beta' }),
    run(home, ['exec', '--stdin', 'cat'], { OK_PROJECT: 'projects/beta' }),
  ]);
  expect(pin.code).toBe(64);
  expect(pin.err).toContain('Pin the brain with OK_BRAIN or OK_BRAIN_ID instead');
  expect(openStdin.code, openStdin.err).toBe(64);
  expect(openStdin.err).toContain('Pin the brain with OK_BRAIN or OK_BRAIN_ID instead');
});

test('brain invocations keep their supplied brain selection when the caller reuses its environment', async () => {
  const home = await mkdtemp(join(tmpdir(), 'ok-c-'));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  vi.stubEnv('HOME', home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  const stateRoot = join(home, CLI_IDENTITIES.cloud.stateDirectory);
  await createLocalFolderBrain('alpha', { stateRoot, home, channel: 'cloud' });
  await createLocalFolderBrain('beta', { stateRoot, home, channel: 'cloud' });
  const env = { OK_BRAIN: 'projects/beta' };
  const listPinned = async () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runBrainCli(['brains', 'list', '--json'], {
      cwd: home,
      home,
      env,
      gateway: false,
      io: { out: (text) => out.push(text), err: (text) => err.push(text) },
    });
    expect(code, err.join('')).toBe(0);
    return JSON.parse(out.join('')).brains.filter((brain: { pinned?: boolean }) => brain.pinned);
  };
  const first = listPinned();
  env.OK_BRAIN = 'projects/alpha';
  const firstPinned = await first;
  expect(await listPinned()).toEqual([
    expect.objectContaining({ qualifiedName: 'this-device/alpha' }),
  ]);
  expect(firstPinned).toEqual([expect.objectContaining({ qualifiedName: 'this-device/beta' })]);
});

test('a brain invocation reads its brain pin from the live environment the way the platform looks names up', async () => {
  const home = await mkdtemp(join(tmpdir(), 'ok-c-'));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  vi.stubEnv('HOME', home);
  vi.stubEnv('OPENKNOWLEDGE_CHANNEL', 'cloud');
  vi.stubEnv('OK_BRAIN', undefined);
  vi.stubEnv('OK_BRAIN_ID', undefined);
  const stateRoot = join(home, CLI_IDENTITIES.cloud.stateDirectory);
  await createLocalFolderBrain('alpha', { stateRoot, home, channel: 'cloud' });
  await createLocalFolderBrain('beta', { stateRoot, home, channel: 'cloud' });
  const stored: NodeJS.ProcessEnv = { ...process.env, ok_brain: 'projects/beta' };
  const storedName = (name: string | symbol) =>
    typeof name === 'string'
      ? Object.keys(stored).find((key) => key.toUpperCase() === name.toUpperCase())
      : undefined;
  const insensitive = new Proxy(stored, {
    get: (target, name) => {
      const key = storedName(name);
      return key === undefined ? Reflect.get(target, name) : target[key];
    },
    has: (target, name) => storedName(name) !== undefined || Reflect.has(target, name),
  });
  const original = process.env;
  process.env = insensitive;
  cleanups.push(async () => {
    process.env = original;
  });
  const out: string[] = [];
  const err: string[] = [];
  const code = await runBrainCli(['brains', 'list', '--json'], {
    cwd: home,
    home,
    gateway: false,
    io: { out: (text) => out.push(text), err: (text) => err.push(text) },
  });
  process.env = original;
  expect(insensitive.OK_BRAIN).toBe('projects/beta');
  expect(code, err.join('')).toBe(0);
  expect(
    JSON.parse(out.join('')).brains.filter((brain: { pinned?: boolean }) => brain.pinned),
  ).toEqual([expect.objectContaining({ qualifiedName: 'this-device/beta' })]);
});

const SYSTEM_STORE_PROBE = `
import { readFileSync, writeFileSync } from 'node:fs';
import tls from 'node:tls';
const systemOnly = readFileSync(process.env.PROBE_SYSTEM_CA, 'utf8');
const read = tls.getCACertificates;
tls.getCACertificates = (type) => (type === 'system' ? [systemOnly] : read(type));
const send = globalThis.fetch;
globalThis.fetch = (...request) => {
  globalThis.fetch = send;
  const reader = globalThis[Symbol.for('@inkeep/openknowledge/native-process-start-reader')];
  const startedAt = typeof reader === 'function' ? reader(process.pid) : undefined;
  writeFileSync(
    process.env.PROBE_OUT,
    JSON.stringify({ readerAtFirstFetch: typeof reader, startedAt }),
  );
  return send(...request);
};
`;

async function runVersionAgainstSystemStoreCloud(env: NodeJS.ProcessEnv = {}) {
  const home = await mkdtemp(join(tmpdir(), 'ok-c-'));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const certificate = makeLocalEndpointCertificate();
  const server = createServer(
    { cert: certificate.certificatePem, key: certificate.keyPem },
    (_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ buildSha: 'system-store-build' }));
    },
  );
  await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
  cleanups.push(() => new Promise((closed) => server.close(closed)));
  const origin = `https://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await mkdir(cliCloudStateDirectory(home), { recursive: true });
  await writeFile(
    cliCloudPointerPath(home),
    JSON.stringify({ resource: `${origin}/mcp`, issuer: origin, keyringService: 'unused' }),
  );
  const systemCa = join(home, 'system-ca.pem');
  const probe = join(home, 'probe.mjs');
  const probeOut = join(home, 'probe.json');
  await writeFile(systemCa, certificate.certificatePem);
  await writeFile(probe, SYSTEM_STORE_PROBE);
  const status = await run(home, ['version', '--format', 'json'], {
    NODE_OPTIONS: `--import=${pathToFileURL(probe).href}`,
    NODE_TLS_REJECT_UNAUTHORIZED: undefined,
    PROBE_SYSTEM_CA: systemCa,
    PROBE_OUT: probeOut,
    OK_DEBUG_NATIVE: undefined,
    ...env,
  });
  return {
    origin,
    status,
    probe: JSON.parse(await readFile(probeOut, 'utf8')) as {
      readerAtFirstFetch: string;
      startedAt?: number | null;
    },
  };
}

test('the spawned production entry trusts the system store and reads Windows process starts before its first Cloud request', async () => {
  const { origin, status, probe } = await runVersionAgainstSystemStoreCloud();
  expect(status.code, status.err).toBe(0);
  expect(JSON.parse(status.out)).toMatchObject({
    cloud: { origin, buildSha: 'system-store-build' },
  });
  expect(probe.readerAtFirstFetch).toBe('function');
});

test.skipIf(process.platform === 'win32')(
  'a failed Windows process-start read prints nothing by default',
  async () => {
    const quiet = await runVersionAgainstSystemStoreCloud();
    expect(quiet.probe).toEqual({ readerAtFirstFetch: 'function', startedAt: null });
    expect(quiet.status.code, quiet.status.err).toBe(0);
    expect(quiet.status.err).toBe('');
    expect(JSON.parse(quiet.status.out)).toMatchObject({ cloud: { origin: quiet.origin } });
  },
);

test.skipIf(process.platform === 'win32')(
  'a failed Windows process-start read reports its detail when OK_DEBUG_NATIVE is set',
  async () => {
    const debug = await runVersionAgainstSystemStoreCloud({ OK_DEBUG_NATIVE: '1' });
    expect(debug.probe).toEqual({ readerAtFirstFetch: 'function', startedAt: null });
    expect(debug.status.code, debug.status.err).toBe(0);
    expect(debug.status.err).toMatch(/^\[openknowledge\] native-config .*readProcessStart/m);
    expect(JSON.parse(debug.status.out)).toMatchObject({ cloud: { origin: debug.origin } });
  },
);

test('spawned metadata and parser errors finish with open fd0 and never require brain context', async () => {
  const home = await mkdtemp(join(tmpdir(), 'ok-c-'));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  expect((await run(home, ['--version'])).code).toBe(0);
  const schema = await run(home, ['comments', 'create', '--schema']);
  expect(schema.code).toBe(0);
  expect(JSON.parse(schema.out).$schema).toBe('https://json-schema.org/draft/2020-12/schema');
  for (const argv of [
    ['exec', 'ls', '-la'],
    ['exec', 'ls', '--json'],
    ['exec', 'grep', '-w', 'foo'],
    ['search', '--limit', 'bad'],
  ]) {
    const usage = await run(home, argv);
    expect(usage.code, usage.err).toBe(64);
  }
  expect((await run(home, ['exec', 'pwd'])).code).toBe(64);
  expect((await run(home, ['exec', '--brain', 'acme/wiki', 'pwd'])).code).toBe(69);
});

test('spawned folder overlap preserves legacy routing and explicit pins cannot fall back', async () => {
  const { home } = await fixture();
  const folder = join(home, 'folder');
  await mkdir(join(folder, OPENKNOWLEDGE_DIR), { recursive: true });
  await writeFile(join(folder, OPENKNOWLEDGE_DIR, 'config.yml'), 'version: 1\n');
  const unsupported = await run(home, ['skills', 'list'], {}, folder);
  expect(unsupported.code).toBe(64);
  expect(unsupported.err).toContain('--brain');
  const skill = await run(
    home,
    ['skills', 'import', 'owner/repo', '--skill', 'chosen'],
    {},
    folder,
  );
  expect(skill.code, skill.err).toBe(1);
  expect(skill.err).toMatch(/no running OpenKnowledge server/);
  const pinned = await run(
    home,
    ['skills', 'list', '--brain', 'projects/alpha', '--json'],
    {},
    folder,
  );
  expect(pinned.code, pinned.err).toBe(0);
  expect(JSON.parse(pinned.out).items).toEqual([]);
  const invalid = await run(home, ['skills', 'list', '--brain', 'projects/missing'], {}, folder);
  expect(invalid.code, invalid.err).toBe(64);
  expect(invalid.err).toContain('unknown-brain');
  const installed = await run(home, ['skills', 'installed', '--json'], {}, folder);
  expect(installed.code, installed.err).toBe(0);
  expect(JSON.parse(installed.out).skills).toEqual([]);
  const global = await run(home, ['skills', 'import', './source', '--scope', 'global']);
  expect(global.code).toBe(1);
  expect(global.err).toContain('import-acquisition-failed');
}, 120_000);

test('spawned calls share identity for unchanged and changed duplicates and rerun only when explicit', async () => {
  const { home, alpha } = await fixture();
  const identity = { OK_AGENT_NAME: 'x', OK_CONNECTION_ID: 'y' };
  const command = 'echo first > duplicate.md';
  const exec = (flags: string[], text: string, env = identity) =>
    run(home, ['exec', '--brain', 'projects/alpha', ...flags, text], env);
  const inProcess = async (flags: string[], text: string, env = identity) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runBrainCli(['exec', '--brain', 'projects/alpha', ...flags, text], {
      cwd: home,
      home,
      env,
      gateway: false,
      io: { out: (text) => out.push(text), err: (text) => err.push(text) },
    });
    return { code, out: out.join(''), err: err.join('') };
  };
  expect((await inProcess([], command)).code).toBe(0);
  const duplicate = await exec(['--json'], command);
  expect(duplicate.code, duplicate.err).toBe(0);
  const original = JSON.parse(duplicate.out).duplicateOf;
  expect(original.files).toBe(1);
  expect(original.changedSince ?? 0).toBe(0);
  expect(duplicate.err).toContain(original.committedAt);
  expect(duplicate.err).toContain('--rerun');
  expect(
    (
      await inProcess([], 'cat duplicate.md > /dev/null && echo edited > duplicate.md', {
        ...identity,
        OK_CONNECTION_ID: 'editor-case',
      })
    ).code,
  ).toBe(0);
  const changed = await exec(['--json'], command);
  expect(changed.code, changed.err).toBe(65);
  expect(JSON.parse(changed.out).duplicateOf).toMatchObject({
    committedAt: original.committedAt,
    changedSince: 1,
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    const read = await inProcess(['--json'], 'cat duplicate.md');
    expect(read.code, read.err).toBe(0);
    expect(JSON.parse(read.out)).toMatchObject({ stdout: 'edited\n' });
    expect(JSON.parse(read.out).duplicateOf).toBeUndefined();
  }
  expect((await exec(['--rerun'], command)).code).toBe(0);
  expect((await inProcess([], 'cat duplicate.md')).out).toBe('first\n');
  const db = new DatabaseSync(alpha.databasePath, { readOnly: true });
  try {
    const updates = db
      .prepare(
        'SELECT u.actor_session_name, u.session FROM doc_updates u JOIN docs d ON d.doc_id = u.doc_id WHERE d.name = ? AND u.session = ?',
      )
      .all('duplicate.md', 'mcp-y');
    expect(updates.length).toBeGreaterThanOrEqual(2);
    for (const update of updates)
      expect(update).toEqual({ actor_session_name: 'x', session: 'mcp-y' });
  } finally {
    db.close();
  }
});

test('spawned brain errors and a draining host retain distinct exit statuses', async () => {
  const { home, alpha } = await fixture();
  const unavailable = await run(home, [
    'versions',
    'list_document',
    '--brain',
    'projects/alpha',
    '--op.documentId',
    randomUUID(),
  ]);
  expect(unavailable.code, unavailable.err).toBe(64);
  expect(unavailable.err).toContain('not-found: ');
  markServerLockDraining(alpha.lockDir);
  const busy = await run(home, ['exec', '--brain', 'projects/alpha', 'echo ready'], {
    OK_MCP_SPAWN_TIMEOUT_MS: '1500',
  });
  expect(busy.code, busy.err).toBe(75);
  expect(busy.err).toContain('brain-busy');
});

test('open uses the root parser wiring and root --brain', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'ok-o-')));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const inProcess = async (argv: string[]) => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runBrainCli(argv, {
      cwd: home,
      home,
      env: {},
      io: { out: (text) => out.push(text), err: (text) => err.push(text) },
    });
    return { code, out: out.join(''), err: err.join('') };
  };
  const bogus = await inProcess(['open', '--bogus']);
  expect(bogus.code).toBe(64);
  expect(bogus.err).toContain("unknown option '--bogus'");
  expect((await inProcess(['open', 'a', 'b'])).code).toBe(64);
  const unpinned = await inProcess(['open', 'notes/plan.md', '--json']);
  expect(JSON.parse(unpinned.out).error.code).toBe('brain-required');
  const selected = await inProcess(['--brain', 'x', 'open', '--json']);
  expect(selected.code).toBe(64);
  expect(JSON.parse(selected.out).error.code).not.toBe('brain-required');
});

test('upload --help prints every upload option', async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'ok-up-help-')));
  cleanups.push(() => rm(home, { recursive: true, force: true }));
  const out: string[] = [];
  const code = await runBrainCli(['upload', '--help'], {
    cwd: home,
    home,
    env: {},
    io: { out: (text) => out.push(text), err: () => {} },
  });
  expect(code).toBe(0);
  for (const option of [
    '--brain',
    '--folder',
    '--parent',
    '--placement',
    '--replace',
    '--if-match',
  ])
    expect(out.join('')).toContain(option);
});

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'an upload takes --brain before upload as well as after it',
  async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'ok-up-')));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    const file = join(home, 'locked.png');
    await writeFile(file, 'png');
    await chmod(file, 0o000);
    cleanups.push(() => chmod(file, 0o600));
    const err: string[] = [];
    const code = await runBrainCli(['--brain', 'acme/wiki', 'upload', file], {
      cwd: home,
      home,
      env: {},
      io: { out: () => {}, err: (text) => err.push(text) },
    });
    expect({ code, err: err.join('') }).toEqual({
      code: 69,
      err: `error: EACCES: permission denied, open '${file}'\n`,
    });
  },
);

async function searchReady(url: string): Promise<boolean> {
  const response = await fetch(`${url}/v1/brains/local/search`, {
    method: 'QUERY',
    headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
    body: JSON.stringify({ query: 'rubric' }),
  });
  if (response.status === 503) return false;
  expect(response.status, await response.text()).toBe(200);
  return true;
}

test('the spawned production entry finds an opened folder from a directory inside it and returns search results from that brain', async () => {
  const { home } = await fixture();
  const folder = join(home, 'handbook');
  await mkdir(join(folder, OPENKNOWLEDGE_DIR), { recursive: true });
  await mkdir(join(folder, 'notes'));
  await writeFile(join(folder, OPENKNOWLEDGE_DIR, 'config.yml'), '');
  await writeFile(join(folder, 'intro.md'), '# Handbook\n\nThe tasting rubric lives here.\n');
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    brainDir: folder,
    stateRoot: join(home, CLI_IDENTITIES.stable.stateDirectory),
    authorityRegistryPath: testAuthorityRegistryPath,
  });
  cleanups.push(() => host.close());
  await expect.poll(() => searchReady(host.url), { timeout: 20_000, interval: 50 }).toBe(true);
  const cwd = join(folder, 'notes');
  const read = await run(home, ['exec', 'cat intro.md'], {}, cwd);
  expect(read.code, read.err).toBe(0);
  expect(read.out).toBe('# Handbook\n\nThe tasting rubric lives here.\n');
  const found = await run(home, ['search', '--query', 'rubric', '--json'], {}, cwd);
  expect(found.code, found.err).toBe(0);
  expect(JSON.parse(found.out).items).toEqual(
    expect.arrayContaining([expect.objectContaining({ path: 'intro.md' })]),
  );
  const outside = await run(home, ['exec', 'pwd'], {}, home);
  expect(outside.code).toBe(64);
  expect(outside.err).toContain('brain-required');
}, 120_000);

test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
  'an upload whose file cannot be read prints the read error instead of blaming the brain',
  async () => {
    const home = await realpath(await mkdtemp(join(tmpdir(), 'ok-up-')));
    cleanups.push(() => rm(home, { recursive: true, force: true }));
    const file = join(home, 'locked.png');
    await writeFile(file, 'png');
    await chmod(file, 0o000);
    cleanups.push(() => chmod(file, 0o600));
    const err: string[] = [];
    const code = await runBrainCli(['upload', file, '--brain', 'acme/wiki'], {
      cwd: home,
      home,
      env: {},
      io: { out: () => {}, err: (text) => err.push(text) },
    });
    expect({ code, err: err.join('') }).toEqual({
      code: 69,
      err: `error: EACCES: permission denied, open '${file}'\n`,
    });
  },
);

test.each([
  { args: ['--help'], help: true },
  { args: ['-h'], help: true },
  { args: ['file.md', '--json'], help: false },
  { args: ['file.md', '--format', 'json'], help: false },
  { args: ['file.md', '--format=json'], help: false },
])('device upload handles $args before Cloud access', async ({ args, help }) => {
  const home = ossInstall();
  await writeFile(join(home, 'file.md'), 'A local edit');
  const sent = vi
    .spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('Unexpected Cloud request'));
  const stdout: string[] = [];
  const stderr: string[] = [];
  try {
    const code = await runBrainCli(['upload', ...args], {
      home,
      cwd: home,
      product: 'oss',
      installKind: 'app',
      io: { out: (text) => stdout.push(text), err: (text) => stderr.push(text) },
    });
    expect(sent).not.toHaveBeenCalled();
    expect.soft(stderr.join('')).toBe('');
    if (help) {
      expect.soft(code).toBe(0);
      expect(stdout.join('')).toContain('Usage: openknowledge-oss upload <file>');
    } else {
      expect(code).toBe(69);
      expect(JSON.parse(stdout.join(''))).toEqual({
        error: {
          code: 'cloud-unavailable',
          message: expect.stringContaining('OK_CLOUD_ORIGIN'),
          retryable: false,
        },
      });
    }
  } finally {
    sent.mockRestore();
  }
});

test('a bundled device CLI lists local brains, refuses Cloud operations and keeps help available', async () => {
  const home = ossInstall();
  const run = async (args: string[]) => {
    const lines: string[] = [];
    const code = await runBrainCli(args, {
      home,
      cwd: home,
      product: 'oss',
      installKind: 'app',
      io: { out: (text) => lines.push(text), err: (text) => lines.push(text) },
    });
    return { code, text: lines.join('') };
  };
  expect((await run(['brains', '--json'])).code).toBe(0);
  const help = await run(['--help']);
  expect(help.code).toBe(0);
  expect(help.text).toMatch(/^ {2}uninstall +Remove OpenKnowledge-OSS from your machine$/m);
  const refusals: Array<[string[], number]> = [
    [['exec', '--brain', 'org/wiki', 'pwd'], 69],
    [['upload', 'file.png'], 69],
    [['status'], 69],
    [['folder-sync', 'status'], 69],
    [['login'], 69],
    [['logout'], 69],
  ];
  for (const [args, exitCode] of refusals) {
    const answer = await run(args);
    expect(answer.code, args.join(' ')).toBe(exitCode);
    expect(answer.text).toContain('OK_CLOUD_ORIGIN');
  }
});

const deviceRun = async (args: string[]) => {
  const home = ossInstall();
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runBrainCli(args, {
    home,
    cwd: home,
    product: 'oss',
    installKind: 'app',
    io: { out: (text) => stdout.push(text), err: (text) => stderr.push(text) },
  });
  return { code, stdout: stdout.join(''), stderr: stderr.join('') };
};

test('a device CLI refuses a Cloud folder command with the generated-command JSON error and summary', async () => {
  const answer = await deviceRun(['brains', 'bind_folder', '--json']);
  expect(answer.code).toBe(69);
  expect(JSON.parse(answer.stdout)).toEqual({
    error: { code: 'cloud-unavailable', message: DEVICE_ADVICE, retryable: false },
  });
  expect(answer.stderr).toBe(`cloud-unavailable: ${DEVICE_ADVICE}\n`);
});

test('a device CLI refuses a Cloud folder command in text with the code summary and error detail', async () => {
  const answer = await deviceRun(['brains', 'sync_folder']);
  expect(answer.code).toBe(69);
  expect(answer.stdout).toBe('');
  expect(answer.stderr).toBe(`cloud-unavailable: ${DEVICE_ADVICE}\nretryable: false\n`);
});

test.for(['create_from_folder', 'bind_folder', 'sync_folder'])(
  'a device CLI refuses %s sent through brains --args as it refuses the subcommand',
  async (kind) => {
    const answer = await deviceRun([
      'brains',
      '--args',
      JSON.stringify({ op: { kind, folder: '.' } }),
      '--json',
    ]);
    expect(answer.code, answer.stderr).toBe(69);
    expect(JSON.parse(answer.stdout)).toEqual({
      error: { code: 'cloud-unavailable', message: DEVICE_ADVICE, retryable: false },
    });
  },
);

test.each(['--schema', '--output-schema'])(
  'a device CLI still prints the %s of a Cloud folder command',
  async (flag) => {
    const answer = await deviceRun(['brains', 'bind_folder', flag]);
    expect(answer.stderr).toBe('');
    expect(answer.code).toBe(0);
    expect(JSON.parse(answer.stdout)).toMatchObject({ type: 'object' });
  },
);
