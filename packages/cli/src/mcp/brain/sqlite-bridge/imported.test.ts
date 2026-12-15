import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { BRAIN_ID_HEADER } from '@inkeep/openknowledge-core/public-api';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import {
  discoverLocalBrains,
  ImportCheckError,
  LocalBrainImport,
} from '@inkeep/openknowledge-local-brain';
import { startLocalFolderHost } from '@inkeep/openknowledge-node-sqlite-host/local-folder';
import {
  acquireServerLock,
  readServerLock,
  releaseServerLock,
  updateServerLockPort,
} from '@inkeep/openknowledge-server';
import { loadFederatedMcpFetch } from '@inkeep/openknowledge-server/brain-mcp';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { afterEach, expect, test, vi } from 'vitest';
import { testAuthorityRegistryPath } from '../../../../../../test-support/server-authority-registry.test-helper.ts';
import { createLocalBrains } from '../local-brains.ts';
import { createSqliteBrains, type SqliteBrainsOptions } from './brains.ts';
import type { CloudBrains } from './cloud.ts';

const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
  vi.restoreAllMocks();
});

function holdFirstOpenCheck() {
  const verify = LocalBrainImport.prototype.verify;
  const checking = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  vi.spyOn(LocalBrainImport.prototype, 'verify').mockImplementationOnce(async function (
    this: LocalBrainImport,
    ...args: Parameters<LocalBrainImport['verify']>
  ) {
    checking.resolve();
    await held.promise;
    return verify.apply(this, args);
  });
  cleanups.push(async () => held.resolve());
  return {
    checking: checking.promise,
    release: () => held.resolve(),
    fail: (file: string) =>
      held.reject(new ImportCheckError([{ file, mismatch: 'stored-copy' }], 1)),
  };
}

async function workspace() {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-bridge-imported-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const stateRoot = join(root, 'state');
  const brainsRoot = join(stateRoot, 'projects');
  const folder = join(root, 'handbook');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge/config.yml'), '');
  await writeFile(join(folder, 'intro.md'), '# Handbook\n');
  await mkdir(join(folder, '.claude/skills/tasting'), { recursive: true });
  await writeFile(
    join(folder, '.claude/skills/tasting/SKILL.md'),
    '---\nname: tasting\ndescription: How this team writes tasting notes.\n---\nLead with the vintage.\n',
  );
  return { root, stateRoot, projectsRoot: brainsRoot, folder };
}

async function bootFolder(folder: string, stateRoot: string) {
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    brainDir: folder,
    stateRoot,
    authorityRegistryPath: testAuthorityRegistryPath,
  });
  cleanups.push(() => host.close());
  return host;
}

async function connect(options: SqliteBrainsOptions) {
  const brains = createSqliteBrains(options);
  cleanups.push(() => brains.close());
  const serve = await loadFederatedMcpFetch('0.0.0');
  const client = await connectFetchMcpClient(
    'https://sqlite-bridge.invalid/mcp',
    async (url, init) => {
      const request = new Request(String(url), init as RequestInit);
      return serve(request, await request.clone().json(), brains);
    },
    { era: 'modern' },
  );
  cleanups.push(() => client.close());
  const exec = async (command: string, brain?: string) =>
    (await client.callTool({
      name: 'exec',
      arguments: { command, ...(brain === undefined ? {} : { brain }) },
    })) as {
      isError?: boolean;
      content?: { text?: string }[];
      structuredContent?: {
        stdout?: string;
        enrichedPaths?: { path: string; version?: string }[];
        error?: { code: string; message: string };
        brainSkills?: unknown;
      };
    };
  return { client, exec, projects: brains };
}

const errorCode = (result: { content?: { text?: string }[]; structuredContent?: unknown }) => {
  const structured = result.structuredContent as { error?: { code?: string } } | undefined;
  if (structured?.error?.code) return structured.error.code;
  const text = result.content?.[0]?.text;
  return text ? (JSON.parse(text) as { error?: { code?: string } }).error?.code : undefined;
};

const events = (logs: readonly string[], event: string) =>
  logs
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => entry.event === event);

const mismatchEvents = (logs: readonly string[]) => events(logs, 'host-mismatch');

async function brainPair() {
  const first = await workspace();
  const otherFolder = join(first.root, 'other');
  await mkdir(join(otherFolder, '.openknowledge'), { recursive: true });
  await writeFile(join(otherFolder, '.openknowledge/config.yml'), '');
  await writeFile(join(otherFolder, 'intro.md'), '# Other\n');
  const alpha = await bootFolder(first.folder, first.stateRoot);
  await alpha.opening;
  const beta = await bootFolder(otherFolder, first.stateRoot);
  await beta.opening;
  return { ...first, otherFolder, alpha, beta };
}

test('gateway tool calls name their brain and a refused write changes neither folder', async () => {
  const {
    stateRoot,
    projectsRoot: brainsRoot,
    folder,
    otherFolder,
    alpha,
    beta,
  } = await brainPair();
  let redirect = false;
  const headers: (string | null)[] = [];
  const statuses: number[] = [];
  const send: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.headers.get('mcp-method') !== 'tools/call') return fetch(request);
    headers.push(request.headers.get(BRAIN_ID_HEADER));
    const response = await fetch(
      redirect ? new Request(`http://127.0.0.1:${beta.port}/brain-mcp`, request) : request,
    );
    statuses.push(response.status);
    return response;
  };
  const logs: string[] = [];
  const local = createLocalBrains({
    startupCwd: folder,
    stateRoot,
    fetch: send,
    discover: () => discoverLocalBrains({ stateRoot }),
    keepalive: false,
    log: (message) => logs.push(message),
  });
  const { exec } = await connect({ startupCwd: folder, brainsRoot, local });
  const positive = await exec('echo accepted > accepted.md');
  expect(positive.isError, JSON.stringify(positive)).not.toBe(true);
  await alpha.localBrain.files.reconcile();
  expect(await readFile(join(folder, 'accepted.md'), 'utf8')).toBe('accepted\n');
  const id = alpha.localBrain.project.projectId;
  expect(headers).toEqual([id]);

  headers.length = 0;
  statuses.length = 0;
  redirect = true;
  const refused = await exec('echo refused > refused.md');
  expect(errorCode(refused), JSON.stringify(refused)).toBe('host-mismatch');
  expect(JSON.stringify(refused)).toContain(
    'The OpenKnowledge server running for `this-device/handbook` serves a different brain, so nothing ran. Stop it and retry.',
  );
  expect(JSON.stringify(refused)).not.toContain('may have run');
  expect(headers).toEqual([id, id]);
  expect(statuses).toEqual([421, 421]);
  expect(mismatchEvents(logs)).toEqual([
    { source: 'brain-mcp', brainId: id, event: 'host-mismatch', outcome: 'refused-again' },
  ]);
  for (const directory of [folder, otherFolder]) {
    await expect(readFile(join(directory, 'refused.md'))).rejects.toMatchObject({ code: 'ENOENT' });
  }
});

test('a refused gateway call finds the host again and appends once', async () => {
  const {
    stateRoot,
    projectsRoot: brainsRoot,
    folder,
    otherFolder,
    alpha,
    beta,
  } = await brainPair();
  const headers: (string | null)[] = [];
  let discoveries = 0;
  const send: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.headers.get('mcp-method') !== 'tools/call') {
      discoveries += 1;
      return fetch(request);
    }
    headers.push(request.headers.get(BRAIN_ID_HEADER));
    return fetch(
      discoveries === 1 ? new Request(`http://127.0.0.1:${beta.port}/brain-mcp`, request) : request,
    );
  };
  const logs: string[] = [];
  const local = createLocalBrains({
    startupCwd: folder,
    stateRoot,
    fetch: send,
    discover: () => discoverLocalBrains({ stateRoot }),
    keepalive: false,
    log: (message) => logs.push(message),
  });
  const { exec } = await connect({ startupCwd: folder, brainsRoot, local });
  const result = await exec('echo gateway-once >> once.md');
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  const id = alpha.localBrain.project.projectId;
  expect(headers).toEqual([id, id]);
  expect(discoveries).toBe(2);
  expect(mismatchEvents(logs)).toEqual([
    { source: 'brain-mcp', brainId: id, event: 'host-mismatch', outcome: 'recovered' },
  ]);
  await alpha.localBrain.files.reconcile();
  expect(await readFile(join(folder, 'once.md'), 'utf8')).toBe('gateway-once\n');
  await expect(readFile(join(otherFolder, 'once.md'))).rejects.toMatchObject({ code: 'ENOENT' });
});

test('a lost answer after gateway mismatch recovery never claims nothing ran or sends again', async () => {
  const {
    stateRoot,
    projectsRoot: brainsRoot,
    folder,
    otherFolder,
    alpha,
    beta,
  } = await brainPair();
  const headers: (string | null)[] = [];
  let discoveries = 0;
  const send: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.headers.get('mcp-method') !== 'tools/call') {
      discoveries += 1;
      return fetch(request);
    }
    headers.push(request.headers.get(BRAIN_ID_HEADER));
    const response = await fetch(
      discoveries === 1 ? new Request(`http://127.0.0.1:${beta.port}/brain-mcp`, request) : request,
    );
    if (discoveries === 2) {
      await response.text();
      throw new Error('response lost after execution');
    }
    return response;
  };
  const logs: string[] = [];
  const local = createLocalBrains({
    startupCwd: folder,
    stateRoot,
    fetch: send,
    discover: () => discoverLocalBrains({ stateRoot }),
    keepalive: false,
    log: (message) => logs.push(message),
  });
  const { exec } = await connect({ startupCwd: folder, brainsRoot, local });
  const result = await exec('echo gateway-once >> lost.md');
  expect(errorCode(result), JSON.stringify(result)).toBe('local-request-interrupted');
  expect(JSON.stringify(result)).toContain('the command may have run');
  expect(JSON.stringify(result)).not.toContain('nothing ran');
  const id = alpha.localBrain.project.projectId;
  expect(headers).toEqual([id, id]);
  expect(discoveries).toBe(2);
  expect(mismatchEvents(logs)).toEqual([
    { source: 'brain-mcp', brainId: id, event: 'host-mismatch', outcome: 'interrupted' },
  ]);
  expect(events(logs, 'request-interrupted')).toEqual([
    { source: 'brain-mcp', brainId: id, event: 'request-interrupted', errorName: 'Error' },
  ]);
  await alpha.localBrain.files.reconcile();
  expect(await readFile(join(folder, 'lost.md'), 'utf8')).toBe('gateway-once\n');
  await expect(readFile(join(otherFolder, 'lost.md'))).rejects.toMatchObject({ code: 'ENOENT' });
});

test('a gateway call refused for another brain whose host is then gone reports that nothing ran', async () => {
  const {
    stateRoot,
    projectsRoot: brainsRoot,
    folder,
    otherFolder,
    alpha,
    beta,
  } = await brainPair();
  const id = alpha.localBrain.project.projectId;
  let toolCalls = 0;
  const send: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.headers.get('mcp-method') !== 'tools/call') return fetch(request);
    toolCalls += 1;
    const response = await fetch(new Request(`http://127.0.0.1:${beta.port}/brain-mcp`, request));
    await alpha.close();
    return response;
  };
  const starts: string[] = [];
  const logs: string[] = [];
  const local = createLocalBrains({
    startupCwd: folder,
    stateRoot,
    fetch: send,
    discover: () => discoverLocalBrains({ stateRoot }),
    keepalive: false,
    log: (message) => logs.push(message),
    startFolder: async (brain) => {
      starts.push(brain.projectId);
      throw new Error('the host is not running');
    },
  });
  const { exec } = await connect({ startupCwd: folder, brainsRoot, local });
  const result = await exec('echo refused > gone.md');
  expect(errorCode(result), JSON.stringify(result)).toBe('brain-unavailable');
  expect(JSON.stringify(result)).toContain('so nothing ran');
  expect(JSON.stringify(result)).not.toContain('may have run');
  expect(toolCalls).toBe(1);
  expect(starts).toEqual([id]);
  expect(mismatchEvents(logs)).toEqual([
    { source: 'brain-mcp', brainId: id, event: 'host-mismatch', outcome: 'rediscovery-failed' },
  ]);
  for (const directory of [folder, otherFolder]) {
    await expect(readFile(join(directory, 'gone.md'))).rejects.toMatchObject({ code: 'ENOENT' });
  }
});

test('a resent gateway call refused for another brain is logged once and reports that nothing ran', async () => {
  const {
    stateRoot,
    projectsRoot: brainsRoot,
    folder,
    otherFolder,
    alpha,
    beta,
  } = await brainPair();
  const id = alpha.localBrain.project.projectId;
  let toolCalls = 0;
  const statuses: number[] = [];
  const send: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.headers.get('mcp-method') !== 'tools/call') return fetch(request);
    toolCalls += 1;
    if (toolCalls === 1)
      throw new TypeError('fetch failed', {
        cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      });
    const response = await fetch(new Request(`http://127.0.0.1:${beta.port}/brain-mcp`, request));
    statuses.push(response.status);
    return response;
  };
  const logs: string[] = [];
  const local = createLocalBrains({
    startupCwd: folder,
    stateRoot,
    fetch: send,
    discover: () => discoverLocalBrains({ stateRoot }),
    keepalive: false,
    log: (message) => logs.push(message),
  });
  const { exec } = await connect({ startupCwd: folder, brainsRoot, local });
  const result = await exec('echo refused > resent.md');
  expect(errorCode(result), JSON.stringify(result)).toBe('host-mismatch');
  expect(JSON.stringify(result)).toContain('so nothing ran');
  expect(toolCalls).toBe(2);
  expect(statuses).toEqual([421]);
  expect(mismatchEvents(logs)).toEqual([
    { source: 'brain-mcp', brainId: id, event: 'host-mismatch', outcome: 'not-resent' },
  ]);
  for (const directory of [folder, otherFolder]) {
    await expect(readFile(join(directory, 'resent.md'))).rejects.toMatchObject({ code: 'ENOENT' });
  }
});

test('a gateway resend after a brain mismatch that gets no answer is logged as unanswered', async () => {
  const {
    stateRoot,
    projectsRoot: brainsRoot,
    folder,
    otherFolder,
    alpha,
    beta,
  } = await brainPair();
  const id = alpha.localBrain.project.projectId;
  let toolCalls = 0;
  const send: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.headers.get('mcp-method') !== 'tools/call') return fetch(request);
    toolCalls += 1;
    if (toolCalls === 1)
      return fetch(new Request(`http://127.0.0.1:${beta.port}/brain-mcp`, request));
    return new Response('Not Found', { status: 404 });
  };
  const logs: string[] = [];
  const local = createLocalBrains({
    startupCwd: folder,
    stateRoot,
    fetch: send,
    discover: () => discoverLocalBrains({ stateRoot }),
    keepalive: false,
    log: (message) => logs.push(message),
  });
  const { exec } = await connect({ startupCwd: folder, brainsRoot, local });
  const result = await exec('echo refused > unanswered.md');
  expect(errorCode(result), JSON.stringify(result)).toBe('brain-unavailable');
  expect(JSON.stringify(result)).toContain('so nothing ran');
  expect(toolCalls).toBe(2);
  expect(mismatchEvents(logs)).toEqual([
    { source: 'brain-mcp', brainId: id, event: 'host-mismatch', outcome: 'unanswered' },
  ]);
  for (const directory of [folder, otherFolder]) {
    await expect(readFile(join(directory, 'unanswered.md'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
  }
});

test('a lost gateway answer after a write ran is reported as possibly run and never sent again', async () => {
  const { stateRoot, projectsRoot: brainsRoot, folder, alpha } = await brainPair();
  let toolCalls = 0;
  const send: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.headers.get('mcp-method') !== 'tools/call') return fetch(request);
    toolCalls += 1;
    const response = await fetch(request);
    if (toolCalls === 1) {
      await response.text();
      throw Object.assign(new Error('response lost after execution'), { code: 'ECONNRESET' });
    }
    return response;
  };
  const logs: string[] = [];
  const local = createLocalBrains({
    startupCwd: folder,
    stateRoot,
    fetch: send,
    discover: () => discoverLocalBrains({ stateRoot }),
    keepalive: false,
    log: (message) => logs.push(message),
  });
  const { exec } = await connect({ startupCwd: folder, brainsRoot, local });
  const result = await exec('echo gateway-once >> lost.md');
  expect(errorCode(result), JSON.stringify(result)).toBe('local-request-interrupted');
  expect(JSON.stringify(result)).toContain('the command may have run');
  expect(JSON.stringify(result)).not.toContain('nothing ran');
  expect(toolCalls).toBe(1);
  expect(events(logs, 'request-interrupted')).toEqual([
    {
      source: 'brain-mcp',
      brainId: alpha.localBrain.project.projectId,
      event: 'request-interrupted',
      errorName: 'Error',
      errorCode: 'ECONNRESET',
    },
  ]);
  expect(mismatchEvents(logs)).toEqual([]);
  await alpha.localBrain.files.reconcile();
  expect(await readFile(join(folder, 'lost.md'), 'utf8')).toBe('gateway-once\n');
});

test('requested brain MCP whole-file repair preserves historical CRLF disk bytes', async () => {
  const { stateRoot, projectsRoot: brainsRoot, folder } = await workspace();
  const original = '# Historical\r\n\r\n😀before\u0001after\r\n';
  const repaired = original.replace('\u0001', 'control');
  await writeFile(join(folder, 'historical.md'), original);
  const host = await bootFolder(folder, stateRoot);
  const { client, exec } = await connect({ startupCwd: folder, brainsRoot });
  const read = await exec('cat historical.md');
  expect(read.isError, JSON.stringify(read)).not.toBe(true);
  expect(read.structuredContent?.stdout).toBe(original);
  const version = read.structuredContent?.enrichedPaths?.find(({ path }) =>
    path.endsWith('/historical.md'),
  )?.version;
  expect(version).toBeDefined();
  if (version === undefined) throw new Error('Expected the read version for an explicit repair');
  const result = await client.callTool({
    name: 'exec',
    arguments: {
      command: `printf '%s' '${repaired}' > historical.md`,
      base: { 'historical.md': version },
    },
  });
  expect(result.isError, JSON.stringify(result)).not.toBe(true);
  await host.localBrain.files.reconcile();
  expect(await readFile(join(folder, 'historical.md'), 'utf8')).toBe(repaired);
});

test('an imported folder is listed and two connections share its one host', async () => {
  const { stateRoot, projectsRoot: brainsRoot, folder } = await workspace();
  const host = await bootFolder(folder, stateRoot);
  const lockBefore = readServerLock(join(folder, '.openknowledge/local'));
  const refuseStart = async () => {
    throw new Error('a second folder host must not be started');
  };
  const first = await connect({
    startupCwd: folder,
    brainsRoot,
    startFolder: refuseStart,
  });
  const second = await connect({
    startupCwd: stateRoot,
    brainsRoot,
    startFolder: refuseStart,
  });

  const listed = await first.client.callTool({ name: 'brains', arguments: {} });
  expect(listed.structuredContent).toMatchObject({
    brains: [
      expect.objectContaining({ qualifiedName: 'this-device/handbook', pinned: true, folder }),
    ],
  });

  const wrote = await first.exec("printf 'from the first agent\\n' > shared.md");
  expect(wrote.isError, JSON.stringify(wrote)).not.toBe(true);
  const read = await second.exec('cat shared.md', 'this-device/handbook');
  expect(read.structuredContent?.stdout).toBe('from the first agent\n');
  expect(read.structuredContent?.brainSkills).toMatchObject({
    skills: [expect.objectContaining({ name: 'tasting' })],
  });

  const deadline = Date.now() + 10_000;
  let onDisk = '';
  while (Date.now() < deadline) {
    onDisk = await readFile(join(folder, 'shared.md'), 'utf8').catch(() => '');
    if (onDisk) break;
    await wait(50);
  }
  expect(onDisk).toBe('from the first agent\n');
  expect(readServerLock(join(folder, '.openknowledge/local'))).toEqual(lockBefore);

  await first.projects.close();
  const afterDisconnect = await second.exec('cat intro.md', 'handbook');
  expect(afterDisconnect.structuredContent?.stdout).toBe('# Handbook\n');
  expect(host.runtime.hocuspocus).toBeDefined();
}, 120_000);

test('an agent reaches a folder while its first open checks the import: it is listed as opening, and a write waits and lands at the open', async () => {
  const { stateRoot, projectsRoot: brainsRoot, folder } = await workspace();
  const check = holdFirstOpenCheck();
  const host = await bootFolder(folder, stateRoot);
  await check.checking;
  let calls = 0;
  host.httpServer.on('request', (request) => {
    if (request.method === 'POST' && request.url?.startsWith('/brain-mcp')) calls += 1;
  });
  const agent = await connect({
    startupCwd: folder,
    brainsRoot,
    startFolder: async () => {
      throw new Error('a second folder host must not be started');
    },
  });

  const listed = await agent.client.callTool({ name: 'brains', arguments: {} });
  expect(listed.structuredContent).toMatchObject({
    brains: [
      expect.objectContaining({ qualifiedName: 'this-device/handbook', pinned: true, folder }),
    ],
    notices: [
      '`this-device/handbook` has not finished its first open: its import check is still running or has failed. Pages are readable now. Changes apply only once the check passes, and a refused change says whether it is still running or has failed.',
    ],
  });
  expect((await agent.exec('echo ready')).structuredContent?.stdout).toBe('ready\n');

  const sent = calls;
  let answered = false;
  const write = agent.exec("printf 'sent during the check\\n' > during.md").finally(() => {
    answered = true;
  });
  await vi.waitFor(() => expect(calls).toBeGreaterThan(sent), { timeout: 15_000 });
  const before = await agent.exec('cat during.md');
  expect(before.structuredContent?.stdout ?? '', JSON.stringify(before)).toBe('');
  expect(answered).toBe(false);

  check.release();
  await host.opening;
  const wrote = await write;
  expect(wrote.isError, JSON.stringify(wrote)).not.toBe(true);
  await host.localBrain.files.reconcile();
  expect(await readFile(join(folder, 'during.md'), 'utf8')).toBe('sent during the check\n');
}, 120_000);

test('an agent reaches a folder whose first open failed its import check: it is still listed with the opening notice, pages read, and a write is refused as failed', async () => {
  const { stateRoot, projectsRoot: brainsRoot, folder } = await workspace();
  const check = holdFirstOpenCheck();
  const host = await bootFolder(folder, stateRoot);
  await check.checking;
  check.fail('intro.md');
  await expect(host.opening).rejects.toThrow();
  const agent = await connect({
    startupCwd: folder,
    brainsRoot,
    startFolder: async () => {
      throw new Error('a second folder host must not be started');
    },
  });

  const listed = await agent.client.callTool({ name: 'brains', arguments: {} });
  expect(listed.structuredContent).toMatchObject({
    brains: [
      expect.objectContaining({ qualifiedName: 'this-device/handbook', pinned: true, folder }),
    ],
    notices: [
      '`this-device/handbook` has not finished its first open: its import check is still running or has failed. Pages are readable now. Changes apply only once the check passes, and a refused change says whether it is still running or has failed.',
    ],
  });
  const read = await agent.exec('cat intro.md');
  expect(read.structuredContent?.stdout, JSON.stringify(read)).toBe('# Handbook\n');

  const wrote = await agent.exec("printf 'sent after the failed check\n' > after.md");
  expect(wrote.isError, JSON.stringify(wrote)).toBe(true);
  expect(errorCode(wrote)).toBe('brain-open-failed');
  await expect(readFile(join(folder, 'after.md'), 'utf8')).rejects.toMatchObject({
    code: 'ENOENT',
  });
}, 120_000);

test('a folder served by an older OpenKnowledge is refused with an update instruction and nothing else starts', async () => {
  const { stateRoot, projectsRoot: brainsRoot, folder } = await workspace();
  const host = await bootFolder(folder, stateRoot);
  await host.opening;
  const lockDir = join(folder, '.openknowledge/local');
  await host.close();
  const old = createServer((_request, response) => {
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) => old.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>((resolve) => old.close(() => resolve())));
  const address = old.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP listener');
  acquireServerLock(lockDir, { port: 0, worktreeRoot: folder, kind: 'interactive' });
  updateServerLockPort(lockDir, address.port, `http://127.0.0.1:${address.port}`);
  cleanups.push(async () => releaseServerLock(lockDir));

  let started = 0;
  const { exec } = await connect({
    startupCwd: stateRoot,
    brainsRoot,
    startFolder: async () => {
      started += 1;
      throw new Error('an owned folder must not get a second host');
    },
  });
  const refused = await exec('ls', 'this-device/handbook');
  expect(refused.isError).toBe(true);
  expect(errorCode(refused)).toBe('server-outdated');
  expect(JSON.stringify(refused)).toContain('Update OpenKnowledge');
  expect(readServerLock(lockDir)?.port).toBe(address.port);
  expect(started).toBe(0);
}, 120_000);

test('local brains keep working while cloud brains cannot be listed', async () => {
  const { stateRoot, projectsRoot: brainsRoot, folder } = await workspace();
  await bootFolder(folder, stateRoot);
  let pendingLists = 0;
  const stalled: CloudBrains = {
    owns: (brain) => brain.id.startsWith('cloud:'),
    bound: () => undefined,
    notice: () => 'Cloud brains are not listed: OpenKnowledge Cloud could not be reached.',
    signedOutHint: 'Sign in to OpenKnowledge Cloud to list cloud brains.',
    complete: () => false,
    settled: () => undefined,
    outcomeId: () => 0,
    committed: () => [],
    forget: () => undefined,
    list: () => {
      pendingLists += 1;
      return new Promise(() => undefined);
    },
    call: async () => ({ content: [] }),
  };
  const pinned = await connect({ startupCwd: folder, brainsRoot, cloud: stalled });
  const byDefault = await Promise.race([
    pinned.exec('cat intro.md'),
    wait(15_000).then(() => 'timed out' as const),
  ]);
  expect(byDefault).not.toBe('timed out');
  expect((byDefault as { structuredContent?: { stdout?: string } }).structuredContent?.stdout).toBe(
    '# Handbook\n',
  );
  for (const selector of ['this-device/handbook', 'brains/handbook', 'projects/handbook']) {
    const qualified = await Promise.race([
      pinned.exec('cat intro.md', selector),
      wait(15_000).then(() => 'timed out' as const),
    ]);
    expect(qualified).not.toBe('timed out');
    expect(
      (qualified as { structuredContent?: { stdout?: string } }).structuredContent?.stdout,
      JSON.stringify(qualified),
    ).toBe('# Handbook\n');
  }
  expect(pendingLists).toBe(0);

  const failing: CloudBrains = { ...stalled, list: async () => [] };
  const pinnedOffline = await connect({
    startupCwd: folder,
    brainsRoot,
    cloud: failing,
  });
  const byShortName = await pinnedOffline.exec('cat intro.md', 'handbook');
  expect(byShortName.structuredContent?.stdout, JSON.stringify(byShortName)).toBe('# Handbook\n');
  const unqualified = await connect({
    startupCwd: stateRoot,
    brainsRoot,
    cloud: failing,
  });
  const refused = await unqualified.exec('ls', 'handbook');
  expect(errorCode(refused)).toBe('ambiguous-brain');
  expect(JSON.stringify(refused)).toContain('this-device/handbook');
}, 120_000);
