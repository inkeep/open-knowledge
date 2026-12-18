import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONNECTION_TYPE_HEADER } from '@inkeep/openknowledge-core/client-version';
import {
  BRAIN_ID_HEADER,
  SESSION_ID_HEADER,
  SESSION_NAME_HEADER,
} from '@inkeep/openknowledge-core/public-api';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { startLocalFolderHost } from '@inkeep/openknowledge-node-sqlite-host/local-folder';
import { loadFederatedMcpFetch } from '@inkeep/openknowledge-server/brain-mcp';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { afterEach, expect, test } from 'vitest';
import { agentServeOptions } from './run.ts';
import { fixedPortBrains, McpLaunchError, parseLaunchPort, runUnifiedMcp } from './unified-run.ts';

const cleanups: (() => Promise<unknown>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
});

async function startPortFolder(settings = '') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-port-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  const config = join(folder, '.openknowledge/config.yml');
  await writeFile(config, settings);
  await writeFile(join(folder, 'hello.md'), '# Hello\n');
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    brainDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
  });
  cleanups.push(() => host.close());
  await host.opening;
  return { port: host.port, config };
}

async function portClient(port: number, send: typeof fetch) {
  const brains = await fixedPortBrains(port, send, async () => 'notes');
  cleanups.push(() => brains.close());
  const serve = await loadFederatedMcpFetch('0.0.0');
  const client = await connectFetchMcpClient('https://port.invalid/mcp', async (url, init) => {
    const request = new Request(String(url), init as RequestInit);
    return serve(request, await request.clone().json(), brains);
  });
  cleanups.push(() => client.close());
  return client;
}

test('an explicit port attaches only to a server that proves the brain contract', async () => {
  const { port } = await startPortFolder();
  const client = await portClient(port, fetch);
  const listed = await client.callTool({ name: 'brains', arguments: {} });
  expect(JSON.stringify(listed.structuredContent)).toContain('this-device/notes');
  const read = await client.callTool({ name: 'exec', arguments: { command: 'cat hello.md' } });
  expect(JSON.stringify(read.structuredContent)).toContain('# Hello');
}, 120_000);

test('a fixed-port settings update refuses contract 1 before writing and reads back a compatible update', async () => {
  const original = 'validation:\n  links: on\n';
  const { port, config } = await startPortFolder(original);
  const update = async (send: typeof fetch) => {
    const client = await portClient(port, send);
    const { tools } = await client.listTools();
    expect(tools.find((tool) => tool.name === 'settings')?.outputSchema).toBeDefined();
    const result = await client.callTool({
      name: 'settings',
      arguments: { op: { kind: 'update', set: { 'validation.links': 'off' } } },
    });
    return { client, result };
  };
  const seenProbes: Array<{ ok: boolean; contract: string | null }> = [];
  const legacy: typeof fetch = async (input, init) => {
    const response = await fetch(input, init);
    seenProbes.push({
      ok: response.ok,
      contract: response.headers.get('openknowledge-brain-contract'),
    });
    const headers = new Headers(response.headers);
    headers.set('openknowledge-brain-contract', '1');
    return new Response(response.body, { status: response.status, headers });
  };
  const refused = await update(legacy).catch((error: unknown) => error);
  expect.soft(seenProbes).toEqual([
    { ok: true, contract: '2' },
    { ok: true, contract: '2' },
  ]);
  expect.soft(refused).toBeInstanceOf(McpLaunchError);
  expect.soft(String(refused)).toContain('older OpenKnowledge');
  expect(await readFile(config, 'utf8')).toBe(original);

  const { client, result } = await update(fetch);
  const expected = {
    settings: {
      'validation.links': {
        value: 'off',
        source: 'chosen',
        capabilities: { change: { allowed: true, reasons: [] } },
      },
    },
  };
  expect(result.structuredContent).toMatchObject(expected);
  expect(await readFile(config, 'utf8')).toContain('links: off');
  const read = await client.callTool({ name: 'settings', arguments: { op: { kind: 'get' } } });
  expect(read.structuredContent).toMatchObject(expected);
}, 120_000);

test('an explicit port on an older server fails before any MCP stream opens', async () => {
  const old = createServer((_request, response) => {
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve) => old.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise((resolve) => old.close(resolve)));
  const address = old.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP listener');
  await expect(fixedPortBrains(address.port)).rejects.toThrow(McpLaunchError);
  await expect(fixedPortBrains(address.port)).rejects.toThrow('--brain');
});

test.each([
  ['the first probe', 0],
  ['the contract probe', 1],
])(
  'an explicit port whose server lets %s time out is called busy, not stopped or older',
  async (_probe, answered) => {
    let probes = 0;
    const send: typeof fetch = async () => {
      if (probes++ < answered)
        return new Response(null, { headers: { 'openknowledge-brain-id': 'project-1' } });
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    };
    const failure = await fixedPortBrains(4321, send).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(McpLaunchError);
    expect(String(failure)).toContain('busy');
    expect(String(failure)).not.toContain('older OpenKnowledge');
  },
);

test('an explicit port whose server refuses the contract probe is not called busy', async () => {
  let probes = 0;
  const send: typeof fetch = async () => {
    if (probes++ === 0)
      return new Response(null, { headers: { 'openknowledge-brain-id': 'project-1' } });
    throw new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
  };
  const failure = await fixedPortBrains(4321, send).catch((error: unknown) => error);
  expect(probes).toBe(2);
  expect(failure).toBeInstanceOf(McpLaunchError);
  expect(String(failure)).not.toContain('busy');
  expect(String(failure)).toContain('not running');
});

test.each([
  [
    { CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 'claude-7' },
    { type: 'local_mcp', id: 'claude-7', name: 'claude-code' },
  ],
  [
    { OPENKNOWLEDGE_HOSTED_AGENT: '1', OK_CONNECTION_ID: 'thread-7', OK_AGENT_NAME: 'codex' },
    { type: 'desktop_acp_mcp', id: 'thread-7', name: 'codex' },
  ],
])(
  'a fixed-port connection sends its connection type and session on each tool call (%j)',
  async (env, expected) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-port-agent-')));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const folder = join(root, 'notes');
    await mkdir(join(folder, '.openknowledge'), { recursive: true });
    await writeFile(join(folder, '.openknowledge/config.yml'), '');
    await writeFile(join(folder, 'hello.md'), '# Hello\n');
    const host = await startLocalFolderHost({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      contentDir: folder,
      brainDir: folder,
      stateRoot: join(root, 'state'),
      authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
      skillsHome: join(root, 'home'),
    });
    cleanups.push(() => host.close());
    const sent: { type: string | null; id: string | null; name: string | null }[] = [];
    const send: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      if (request.headers.get('mcp-method') === 'tools/call')
        sent.push({
          type: request.headers.get(CONNECTION_TYPE_HEADER),
          id: request.headers.get(SESSION_ID_HEADER),
          name: request.headers.get(SESSION_NAME_HEADER),
        });
      return fetch(request);
    };
    const brains = await fixedPortBrains(host.port, send, async () => 'notes');
    const serve = await loadFederatedMcpFetch('0.0.0');
    const client = await connectFetchMcpClient('https://port.invalid/mcp', async (url, init) => {
      const request = new Request(String(url), init as RequestInit);
      return serve(request, await request.clone().json(), brains, agentServeOptions(env));
    });
    cleanups.push(() => client.close());

    const read = await client.callTool({ name: 'exec', arguments: { command: 'cat hello.md' } });

    expect(JSON.stringify(read.structuredContent)).toContain('# Hello');
    expect(sent).toEqual([expected]);
  },
  120_000,
);

test('fixed-port tool calls name the starting brain and refuse another brain without writing', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-port-identity-')));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const start = async (name: string) => {
    const folder = join(root, name);
    await mkdir(join(folder, '.openknowledge'), { recursive: true });
    await writeFile(join(folder, '.openknowledge/config.yml'), '');
    await writeFile(join(folder, 'hello.md'), `# ${name}\n`);
    const host = await startLocalFolderHost({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      contentDir: folder,
      brainDir: folder,
      stateRoot: join(root, 'state'),
      authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
      skillsHome: join(root, 'home'),
    });
    cleanups.push(() => host.close());
    await host.opening;
    return { host, folder };
  };
  const alpha = await start('alpha');
  const beta = await start('beta');
  let redirect = false;
  const headers: (string | null)[] = [];
  const send: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    if (request.headers.get('mcp-method') !== 'tools/call') return fetch(request);
    headers.push(request.headers.get(BRAIN_ID_HEADER));
    return fetch(
      redirect ? new Request(`http://127.0.0.1:${beta.host.port}/brain-mcp`, request) : request,
    );
  };
  const brains = await fixedPortBrains(alpha.host.port, send, async () => 'alpha');
  cleanups.push(() => brains.close());
  const target = {
    id: alpha.host.localBrain.project.projectId,
    scope: 'this-device',
    name: 'alpha',
  };
  const run = (command: string) =>
    brains.call(target, {
      tool: 'exec',
      arguments: { command },
      signal: new AbortController().signal,
    });
  const positive = await run('echo accepted > accepted.md');
  expect(positive.isError, JSON.stringify(positive)).not.toBe(true);
  await alpha.host.localBrain.files.reconcile();
  expect(await readFile(join(alpha.folder, 'accepted.md'), 'utf8')).toBe('accepted\n');
  const positiveHeaders = [...headers];

  headers.length = 0;
  redirect = true;
  const refused = await run('echo refused > refused.md');
  expect(refused.isError, JSON.stringify(refused)).toBe(true);
  const text = refused.content.find((block) => block.type === 'text')?.text;
  expect(JSON.parse(text ?? '{}')).toMatchObject({
    error: {
      code: 'host-mismatch',
      message: `The server on port ${alpha.host.port} now serves a different brain than this connection started with, so nothing ran. Restart the connection, then retry.`,
    },
  });
  expect(JSON.stringify(refused)).not.toContain('may have run');
  expect(headers).toEqual([target.id]);
  for (const { host, folder } of [alpha, beta]) {
    await host.localBrain.files.reconcile();
    await expect(readFile(join(folder, 'refused.md'))).rejects.toMatchObject({ code: 'ENOENT' });
  }
  expect(positiveHeaders).toEqual([target.id]);
}, 120_000);

test('conflicting launch arguments and bad ports are refused', async () => {
  await expect(runUnifiedMcp({ startupCwd: '/', port: '4000', pinned: 'notes' })).rejects.toThrow(
    'cannot be combined',
  );
  expect(() => parseLaunchPort('nope')).toThrow(McpLaunchError);
  expect(parseLaunchPort('4000')).toBe(4000);
});
