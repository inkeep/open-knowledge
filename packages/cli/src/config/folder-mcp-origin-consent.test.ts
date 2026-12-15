import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { startLocalFolderHost } from '@inkeep/openknowledge-node-sqlite-host/local-folder';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { testAuthorityRegistryPath } from '../../../../test-support/server-authority-registry.test-helper.ts';

const SITE = 'https://evil.example';
const BRAIN_MCP_RULE = 'admits only the pages the local server serves itself';
const ORIGIN_REFUSAL = 'Origin not allowed.';

let root: string;
let folder: string;
let originalHome: string | undefined;
const cleanups: (() => Promise<unknown>)[] = [];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'ok-folder-mcp-origin-')));
  folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge', 'local'), { recursive: true });
  await mkdir(join(root, 'home'));
  await writeFile(join(folder, 'note.md'), '# Note\n');
  originalHome = process.env.HOME;
  process.env.HOME = join(root, 'home');
});

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => undefined);
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  await rm(root, { recursive: true, force: true });
});

async function bootFolderHost() {
  await writeFile(join(folder, '.openknowledge/config.yml'), '');
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    brainDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: testAuthorityRegistryPath,
    host: '127.0.0.1',
    port: 0,
  });
  cleanups.push(() => host.close());
  expect(host.httpServer.address()).toMatchObject({ port: host.port });
  return host;
}

const execWrite = (name: string) =>
  JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'exec', arguments: { command: `printf 'from the site\\n' > ${name}.md` } },
  });

async function expectSiteRefused(server: Awaited<ReturnType<typeof bootFolderHost>>) {
  const url = `http://127.0.0.1:${server.port}/brain-mcp`;
  const preflight = await fetch(url, {
    method: 'OPTIONS',
    headers: {
      origin: SITE,
      'access-control-request-method': 'POST',
      'access-control-request-headers': 'content-type',
    },
  });
  expect(preflight.status).toBe(403);
  expect(preflight.headers.get('access-control-allow-origin')).toBeNull();

  const call = await fetch(url, {
    method: 'POST',
    headers: {
      origin: SITE,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: execWrite('from-site'),
  });
  expect(call.status).toBe(403);
  expect(call.headers.get('access-control-allow-origin')).toBeNull();
  const problem = (await call.json()) as { type: string; detail: string };
  expect(problem.type).toBe('urn:openknowledge:error:invalid-origin');
  expect(problem.detail).toContain(BRAIN_MCP_RULE);
  expect(await server.runtime.application.documentReadService.readDoc('from-site')).toMatchObject({
    ok: false,
  });
}

test('a site on another origin cannot reach the folder MCP', async () => {
  const server = await bootFolderHost();
  await expectSiteRefused(server);
}, 120_000);

const committedConfig = () => join(folder, '.openknowledge/config.yml');
const stored = (path: string) => readFile(path, 'utf-8').catch(() => null);

test('every HTTP configuration write from the site is refused and changes no config file', async () => {
  const server = await bootFolderHost();
  const base = `http://127.0.0.1:${server.port}`;
  const before = await stored(committedConfig());
  const fromSite = (path: string, method: string, body: unknown) =>
    fetch(`${base}${path}`, {
      method,
      headers: { origin: SITE, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  for (const [path, body] of [
    ['/v1/brains/local/settings', { set: { 'validation.links': 'error' } }],
  ] as const) {
    const refused = await fromSite(path, 'PATCH', body);
    expect(refused.status, path).toBe(403);
    const envelope = (await refused.json()) as { code: string; message: string };
    expect(envelope.code, path).toBe('INVALID_ORIGIN');
    expect(envelope.message, path).toContain(ORIGIN_REFUSAL);
  }

  expect(await stored(committedConfig())).toEqual(before);
}, 120_000);
