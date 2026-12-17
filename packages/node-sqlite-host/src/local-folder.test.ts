import dc from 'node:diagnostics_channel';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import {
  access,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { request as httpRequest, type IncomingMessage } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import {
  brainLocatorFileName,
  CC1_CHANNEL_DISK_ACK,
  SYSTEM_DOC_NAME,
} from '@inkeep/openknowledge-core';
import { brainLockDir } from '@inkeep/openknowledge-core/brain-discovery';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { LOCAL_SERVER_RETIRE_PATH } from '@inkeep/openknowledge-core/local-api';
import {
  createPublicApiClient,
  SESSION_ID_HEADER,
  SESSION_NAME_HEADER,
} from '@inkeep/openknowledge-core/public-api';
import { apiDocsSpecification } from '@inkeep/openknowledge-core/public-api-openapi';
import {
  LOCAL_HOST_SANDBOX_MARKER,
  openKnowledgeAgentsDir,
  openKnowledgeUserHomeDir,
} from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { LocalFileSync, openLocalBrain } from '@inkeep/openknowledge-local-brain';
import {
  AcpThreadManager,
  ATTACH_PROBE_ROUTE,
  getLogger,
  LocalPrincipalUnreadableError,
  parseAuthRejectionWire,
  readServerLock,
  ServerAuthorityCollisionError,
  ServerLockCollisionError,
  seedEphemeralBrainDir,
  toBroadcasterKey,
  V1_BRAIN_FAMILIES_CAPABILITY,
} from '@inkeep/openknowledge-server';
import { BRAIN_MCP_PATH } from '@inkeep/openknowledge-server/brain-mcp';
import { connectFetchMcpClient } from '@inkeep/openknowledge-server/testing';
import { afterEach, expect, onTestFinished, test, vi } from 'vitest';
import { WebSocket } from 'ws';
import * as Y from 'yjs';
import { OPAQUE_ORIGIN_REFUSAL_DETAIL } from '../../server/src/ingress-policy.ts';
import { SINGLE_FILE_PREVIEW_REFUSAL } from '../../server/src/public-api/local-call-semantics.ts';
import { requestTargetStatus } from '../../server/src/request-target.test-helper.ts';
import { documentPathOf } from './files-listing.test-helper.ts';
import { holdFirstOpenCheck } from './first-open-window.test-helper.ts';
import { fileActions } from './folder-host-rig.test-helper.ts';
import {
  type LocalFolderHost,
  type LocalFolderHostOptions,
  startLocalFolderHost,
} from './local-folder.ts';
import { rawRequest } from './raw-http.test-helper.ts';
import { isShutdownTimeout } from './shutdown.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

interface Sandbox {
  readonly root: string;
  readonly folder: string;
  readonly stateRoot: string;
  readonly registry: string;
}

const roots: string[] = [];
const hosts: LocalFolderHost[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function initialiseFolder(folder: string): Promise<void> {
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
}

async function sandbox(options: { readonly marked?: boolean } = {}): Promise<Sandbox> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-folder-host-')));
  roots.push(root);
  if (options.marked !== false) await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await initialiseFolder(folder);
  await writeFile(join(folder, 'welcome.md'), '# Welcome\n');
  return {
    root,
    folder,
    stateRoot: join(root, 'state'),
    registry: join(root, 'authority', 'registry.sqlite'),
  };
}

async function boot(
  box: Sandbox,
  options: Partial<LocalFolderHostOptions> = {},
): Promise<LocalFolderHost> {
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: box.folder,
    stateRoot: box.stateRoot,
    authorityRegistryPath: box.registry,
    skillsHome: join(box.root, 'home'),
    agentThreads: { globalDir: join(box.root, 'home', '.openknowledge') },
    ...options,
  });
  hosts.push(host);
  return host;
}

function collabUrl(host: LocalFolderHost): string {
  return `${host.url.replace('http:', 'ws:')}/collab`;
}

function openPeer(host: LocalFolderHost, name: string): Promise<Y.Doc> {
  return new Promise((resolve, reject) => {
    const document = new Y.Doc();
    const timer = setTimeout(() => reject(new Error(`${name} did not sync`)), 10_000);
    const provider: HocuspocusProvider = new HocuspocusProvider({
      token: JSON.stringify({ clientConnectionType: 'browser' }),
      url: collabUrl(host),
      name,
      document,
      onSynced: () => {
        clearTimeout(timer);
        resolve(document);
        setTimeout(() => provider.destroy(), 0);
      },
      onAuthenticationFailed: ({ reason }) => {
        clearTimeout(timer);
        provider.destroy();
        reject(new Error(`${name} was refused: ${reason}`));
      },
    });
  });
}

function openLivePeer(
  host: LocalFolderHost,
  name: string,
): Promise<{ readonly document: Y.Doc; readonly provider: HocuspocusProvider }> {
  return new Promise((resolve, reject) => {
    const document = new Y.Doc();
    const timer = setTimeout(() => {
      provider.destroy();
      reject(new Error(`${name} did not sync`));
    }, 10_000);
    const provider: HocuspocusProvider = new HocuspocusProvider({
      token: JSON.stringify({ clientConnectionType: 'browser' }),
      url: collabUrl(host),
      name,
      document,
      onSynced: () => {
        clearTimeout(timer);
        resolve({ document, provider });
      },
      onAuthenticationFailed: ({ reason }) => {
        clearTimeout(timer);
        provider.destroy();
        reject(new Error(`${name} was refused: ${reason}`));
      },
    });
  });
}

function refusalOf(host: LocalFolderHost, name: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const document = new Y.Doc();
    const timer = setTimeout(() => reject(new Error(`${name} was not refused`)), 10_000);
    const provider: HocuspocusProvider = new HocuspocusProvider({
      token: JSON.stringify({ clientConnectionType: 'browser' }),
      url: collabUrl(host),
      name,
      document,
      onSynced: () => {
        clearTimeout(timer);
        provider.destroy();
        reject(new Error(`${name} opened`));
      },
      onAuthenticationFailed: ({ reason }) => {
        clearTimeout(timer);
        provider.destroy();
        resolve(reason);
      },
    });
  });
}

function openEditor(
  host: LocalFolderHost,
  name: string,
): Promise<{ readonly document: Y.Doc; readonly provider: HocuspocusProvider }> {
  return new Promise((resolve, reject) => {
    const document = new Y.Doc();
    const provider: HocuspocusProvider = new HocuspocusProvider({
      token: JSON.stringify({ clientConnectionType: 'browser' }),
      url: collabUrl(host),
      name,
      document,
      onSynced: () => {
        clearTimeout(timer);
        resolve({ document, provider });
      },
      onAuthenticationFailed: ({ reason }) => {
        clearTimeout(timer);
        provider.destroy();
        reject(new Error(`${name} was refused: ${reason}`));
      },
    });
    const timer = setTimeout(() => {
      provider.destroy();
      reject(new Error(`${name} did not sync`));
    }, 10_000);
  });
}

function typeParagraph(document: Y.Doc, text: string): void {
  const paragraph = new Y.XmlElement('paragraph');
  paragraph.insert(0, [new Y.XmlText(text)]);
  document.getXmlFragment('default').push([paragraph]);
}

function createDocument(host: LocalFolderHost, path: string): Promise<Response> {
  return fetch(`${host.url}/v1/brains/local/documents`, {
    method: 'POST',
    headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
    body: JSON.stringify({ path, content: '' }),
  });
}

function projectionLog() {
  const log = getLogger('local-folder-host');
  const warn = vi.spyOn(log, 'warn');
  const info = vi.spyOn(log, 'info');
  return {
    entries: (outcome: string): unknown[] =>
      [...warn.mock.calls, ...info.mock.calls]
        .map(([fields]) => fields)
        .filter(
          (fields) =>
            typeof fields === 'object' &&
            fields !== null &&
            'outcome' in fields &&
            fields.outcome === outcome,
        ),
  };
}

function stallFirstFolderPass() {
  const original = LocalFileSync.prototype.reconcileSettled;
  const { promise: stalled, resolve: release } = Promise.withResolvers<void>();
  const folderPasses = vi
    .spyOn(LocalFileSync.prototype, 'reconcileSettled')
    .mockImplementationOnce(async function (this: LocalFileSync) {
      await stalled;
      return original.call(this);
    });
  return { folderPasses, release: () => release() };
}

const lockPath = (box: Sandbox) => join(brainLockDir(box.folder), 'server.lock');

test('the lock advertises the v1 brain families and takes its kind from OK_LOCK_KIND', async () => {
  const box = await sandbox();
  vi.stubEnv('OK_LOCK_KIND', '');
  const plain = await boot(box);
  expect(readServerLock(plain.lockDir)).toMatchObject({
    pid: process.pid,
    brainId: plain.localBrain.project.projectId,
    url: plain.url,
    kind: 'interactive',
    capabilities: ['http', 'ws', V1_BRAIN_FAMILIES_CAPABILITY],
  });
  await plain.close();

  vi.stubEnv('OK_LOCK_KIND', 'mcp-spawned');
  const shellDir = join(box.root, 'shell');
  await mkdir(shellDir);
  await writeFile(join(shellDir, 'index.html'), '<html><body>Folder editor</body></html>');
  const spawned = await boot(box, { reactShellDistDir: shellDir });
  expect(readServerLock(spawned.lockDir)).toMatchObject({
    kind: 'mcp-spawned',
    capabilities: ['http', 'ws', 'ui', V1_BRAIN_FAMILIES_CAPABILITY],
  });
  expect(
    await fetch(spawned.url, { headers: { 'openknowledge-connection-type': 'cli' } }).then(
      (response) => response.text(),
    ),
  ).toContain('Folder editor');
  await spawned.close();

  vi.stubEnv('OK_LOCK_KIND', 'daemon');
  const unknown = await boot(box);
  expect(readServerLock(unknown.lockDir)).toMatchObject({ kind: 'interactive' });
});

test('a local folder host negotiates no folder sync operation variant', async () => {
  const host = await boot(await sandbox());
  const answer = await fetch(`${host.url}/v1/brains/local/folder-sync/capabilities`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  const text = await answer.text();
  expect(answer.status, text).toBe(200);
  expect(JSON.parse(text)).toMatchObject({ protocol: 1, operations: [] });
});

test('each boot of a folder is a new server instance, never the brain id', async () => {
  const box = await sandbox();
  const first = await boot(box);
  const config = await fetch(`${first.url}/v1/brains/local/bootstrap`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  }).then((response) => response.json());
  expect(config).toMatchObject({ projectId: expect.any(String), runtimeProfile: 'store-backed' });
  await first.close();
  const second = await boot(box);
  expect(new Set([config.projectId, first.serverInstanceId, second.serverInstanceId]).size).toBe(3);
});

test('an omitted collaboration timing keeps the store on the next tick, and a given one reaches the collaboration as set, zero included', async () => {
  const omitted = (await boot(await sandbox())).runtime.hocuspocus.configuration;
  expect(omitted.debounce).toBeUndefined();
  expect(omitted.maxDebounce).toBeUndefined();
  const zero = await boot(await sandbox(), {
    collaborationTiming: { debounce: 0, maxDebounce: 0 },
  });
  expect(zero.runtime.hocuspocus.configuration).toMatchObject({ debounce: 0, maxDebounce: 0 });
  const held = await boot(await sandbox(), {
    collaborationTiming: { debounce: 60_000, maxDebounce: 90_000 },
  });
  expect(held.runtime.hocuspocus.configuration).toMatchObject({
    debounce: 60_000,
    maxDebounce: 90_000,
  });
});

test('a folder outside any test sandbox boots on the converged host and is marked converged', async () => {
  const box = await sandbox({ marked: false });
  const host = await boot(box);
  await host.opening;
  expect(readServerLock(host.lockDir)?.capabilities).toContain(V1_BRAIN_FAMILIES_CAPABILITY);
  const locator = JSON.parse(
    await readFile(join(brainLockDir(box.folder), brainLocatorFileName()), 'utf8'),
  );
  expect(locator).toMatchObject({ formatVersion: 3 });
  expect((await openPeer(host, 'welcome.md')).getText('source').toString()).toBe('# Welcome\n');
});

test('an identity file that cannot be read stops the boot by name and holds nothing; moved aside, the folder boots a new identity it keeps', async () => {
  const box = await sandbox();
  const identity = join(brainLockDir(box.folder), 'principal.json');
  await mkdir(identity, { recursive: true });
  await writeFile(join(identity, 'inside.txt'), 'kept');

  const refusal = boot(box);
  await expect(refusal).rejects.toBeInstanceOf(LocalPrincipalUnreadableError);
  await expect(refusal).rejects.toMatchObject({ code: 'EISDIR', path: identity });
  expect(await readFile(join(identity, 'inside.txt'), 'utf8')).toBe('kept');
  await expect(access(lockPath(box))).rejects.toThrow();

  const aside = `${identity}.aside`;
  await rename(identity, aside);
  const first = await boot(box);
  expect(readServerLock(first.lockDir)).toMatchObject({ url: first.url });
  const minted = JSON.parse(await readFile(identity, 'utf8')).id;
  expect(minted).toMatch(/^local-/);
  await first.close();

  await boot(box);
  expect(JSON.parse(await readFile(identity, 'utf8')).id).toBe(minted);
  expect(await readFile(join(aside, 'inside.txt'), 'utf8')).toBe('kept');
});

test('an identity file with no usable identity is copied aside once, byte for byte, and replaced by an identity the folder keeps', async () => {
  const box = await sandbox();
  const localDir = brainLockDir(box.folder);
  const identity = join(localDir, 'principal.json');
  const unusable = Buffer.from('{"id":"local-0123","display_name":"Ada', 'utf8');
  await mkdir(localDir, { recursive: true });
  await writeFile(identity, unusable);
  const keptCopies = async () =>
    Promise.all(
      (await readdir(localDir))
        .filter((name) => name.startsWith('principal.json.replaced-'))
        .map((name) => readFile(join(localDir, name))),
    );

  const first = await boot(box);
  expect(await keptCopies()).toEqual([unusable]);
  const minted = JSON.parse(await readFile(identity, 'utf8')).id;
  expect(minted).toMatch(/^local-/);
  await first.close();

  await boot(box);
  expect(JSON.parse(await readFile(identity, 'utf8')).id).toBe(minted);
  expect(await keptCopies()).toEqual([unusable]);
});

function rawGet(
  url: string,
  headers: Record<string, string>,
): Promise<{ status: number | undefined; allowOrigin: string | undefined }> {
  return new Promise((resolve, reject) => {
    const request = httpRequest(url, { headers }, (response) => {
      response.resume();
      const allowOrigin = response.headers['access-control-allow-origin'];
      resolve({
        status: response.statusCode,
        allowOrigin: Array.isArray(allowOrigin) ? allowOrigin[0] : allowOrigin,
      });
    });
    request.on('error', reject);
    request.end();
  });
}

test('a non-loopback host is refused before anything is written', async () => {
  const box = await sandbox();
  await expect(boot(box, { host: '0.0.0.0' })).rejects.toThrow(
    'SQLite brains require a loopback bind address.',
  );
  await expect(access(lockPath(box))).rejects.toThrow();
  expect(existsSync(box.stateRoot)).toBe(false);
});

test('a proxied request is refused on /api, the editor shell and the legacy /mcp, and a foreign Host and Origin on /collab upgrades and the legacy /mcp', async () => {
  const host = await boot(await sandbox());
  expect(
    (await rawGet(`${host.url}/v1/brains/local/bootstrap`, { 'x-forwarded-for': '203.0.113.7' }))
      .status,
  ).toBe(403);
  expect((await rawGet(`${host.url}/`, { 'x-forwarded-for': '203.0.113.7' })).status).toBe(403);
  const external = { host: 'notes.example', origin: 'https://notes.example' };
  const upgrade = await new Promise<'open' | 'refused'>((resolve) => {
    const socket = new WebSocket(
      `ws://127.0.0.1:${host.port}/collab/keepalive?connectionId=external`,
      { headers: { host: external.host }, origin: external.origin },
    );
    socket.once('open', () => {
      socket.close();
      resolve('open');
    });
    socket.once('unexpected-response', () => resolve('refused'));
    socket.once('error', () => resolve('refused'));
  });
  expect(upgrade).toBe('refused');
  const initialize = (headers: Record<string, string>) =>
    new Promise<number | undefined>((resolve, reject) => {
      const request = httpRequest(
        `http://127.0.0.1:${host.port}/mcp`,
        {
          method: 'POST',
          headers: {
            ...headers,
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
          },
        },
        (response) => {
          response.resume();
          resolve(response.statusCode);
        },
      );
      request.on('error', reject);
      request.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-06-18',
            capabilities: {},
            clientInfo: { name: 'ingress-probe', version: '0' },
          },
        }),
      );
    });
  expect(await initialize(external)).toBe(403);
  expect(await initialize({ 'x-forwarded-for': '203.0.113.7' })).toBe(403);
});

test('a second host on the folder, or on a folder inside the content it serves, is refused', async () => {
  const box = await sandbox();
  const host = await boot(box);
  await expect(boot(box)).rejects.toBeInstanceOf(ServerLockCollisionError);
  const nested = join(box.folder, 'inner');
  await initialiseFolder(nested);
  await expect(boot(box, { contentDir: nested })).rejects.toBeInstanceOf(
    ServerAuthorityCollisionError,
  );
  expect(readServerLock(host.lockDir)).toMatchObject({ url: host.url });
  expect(
    (
      await fetch(`${host.url}/v1/brains/local/bootstrap`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      })
    ).status,
  ).toBe(200);
});

test('after close the folder lock, the ownership entry and server.lock are released for the next boot', async () => {
  const box = await sandbox();
  const first = await boot(box);
  await first.close();
  expect(readServerLock(first.lockDir)).toMatchObject({ pid: process.pid, draining: true });
  const second = await boot(box);
  const lock = readServerLock(second.lockDir);
  expect(lock).toMatchObject({ url: second.url });
  expect(lock?.draining).not.toBe(true);
  expect(
    (
      await fetch(`${second.url}/v1/brains/local/bootstrap`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      })
    ).status,
  ).toBe(200);
});

test('a host that cannot bind its port releases the folder so an immediate retry boots', async () => {
  const box = await sandbox();
  const occupied = createServer();
  await new Promise<void>((resolve) => occupied.listen(0, '127.0.0.1', resolve));
  const address = occupied.address();
  if (!address || typeof address === 'string') throw new Error('Expected a TCP listener');
  try {
    await expect(boot(box, { host: '127.0.0.1', port: address.port })).rejects.toThrow(
      /EADDRINUSE/,
    );
  } finally {
    await new Promise<void>((resolve) => occupied.close(() => resolve()));
  }
  expect(readServerLock(brainLockDir(box.folder))).toMatchObject({
    draining: true,
  });
  const retry = await boot(box, { host: '127.0.0.1' });
  expect(readServerLock(retry.lockDir)).toMatchObject({ url: retry.url });
  expect(
    (
      await fetch(`${retry.url}/v1/brains/local/bootstrap`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      })
    ).status,
  ).toBe(200);
});

test('a file written after boot opens at authentication', async () => {
  const box = await sandbox();
  const host = await boot(box);
  await writeFile(join(box.folder, 'later.md'), '# Later\n');
  const later = await openPeer(host, 'later.md');
  expect(later.getText('source').toString()).toBe('# Later\n');
});

test('a page never created opens as an empty view that writes nothing until its first edit creates it', async () => {
  const box = await sandbox();
  const host = await boot(box);
  const registered = () =>
    host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('never-created.md')) !==
    undefined;
  const listed = async () => {
    const listing = await fetch(`${host.url}/v1/brains/local/files?recursive=true`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(listing.status).toBe(200);
    return (await listing.text()).includes('never-created');
  };
  const warn = vi.spyOn(getLogger('sqlite-storage:persistence'), 'warn');
  const { document, provider } = await openEditor(host, 'never-created.md');
  try {
    expect(document.getText('source').toString()).toBe('');
    expect(await host.settleProjection(10_000)).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    expect(registered()).toBe(false);
    expect(await listed()).toBe(false);
    expect(existsSync(join(box.folder, 'never-created.md'))).toBe(false);

    typeParagraph(document, 'Created on first edit');
    await vi.waitFor(
      async () =>
        expect(await readFile(join(box.folder, 'never-created.md'), 'utf8')).toContain(
          'Created on first edit',
        ),
      { timeout: 15_000 },
    );
    expect(registered()).toBe(true);
    expect(await listed()).toBe(true);
  } finally {
    warn.mockRestore();
    provider.destroy();
  }
});

test('a .gitignore edit changes which files the brain admits', async () => {
  const box = await sandbox();
  const ignoreFile = join(box.folder, '.gitignore');
  await mkdir(join(box.folder, 'drafts'));
  await writeFile(join(box.folder, 'drafts', 'plan.md'), '# Plan\n');
  await writeFile(ignoreFile, 'drafts/\n');
  const host = await boot(box);
  await host.opening;
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: host.url,
    validation: 'full',
  });
  const listed = async () => {
    const answer = await api.brains.files.list({
      params: { brainId: host.localBrain.project.projectId },
      query: { recursive: true, kind: ['document'], limit: 5000 },
    });
    return answer.status === 200 ? answer.body.items.map((item) => documentPathOf(item)) : [];
  };
  const initial = await listed();
  expect(initial).toContain('welcome');
  expect(initial).not.toContain('drafts/plan');
  expect(parseAuthRejectionWire(await refusalOf(host, 'drafts/plan.md')).kind).toBe('doc-deleted');

  await writeFile(ignoreFile, '');
  expect(await readFile(ignoreFile, 'utf8')).toBe('');
  await expect.poll(listed, { timeout: 10_000, interval: 50 }).toContain('drafts/plan');
  expect((await openPeer(host, 'drafts/plan.md')).getText('source').toString()).toBe('# Plan\n');
});

test('a page the trash just took, one in an ignored folder, or one under brain state is refused rather than opened as an empty view', async () => {
  const box = await sandbox();
  await writeFile(join(box.folder, '.gitignore'), 'ignored/\n');
  const host = await boot(box);
  const deleted = await fileActions(host).delete({ kind: 'file', path: 'welcome.md' });
  expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
  for (const name of [
    'welcome.md',
    'ignored/page.md',
    '.openknowledge/templates/draft.md',
    '.ok/notes.md',
  ])
    expect(parseAuthRejectionWire(await refusalOf(host, name)).kind, name).toBe('doc-deleted');
  expect(existsSync(join(box.folder, 'welcome.md'))).toBe(false);
  expect(existsSync(join(box.folder, '.openknowledge', 'templates', 'draft.md'))).toBe(false);
});

test('another spelling of an existing page is refused rather than opened as a second, empty page', async () => {
  const box = await sandbox();
  const composed = 'café-résumé'.normalize('NFC');
  await writeFile(join(box.folder, `${composed}.md`), '# Café\n');
  const host = await boot(box);
  expect(
    host.localBrain.storage.docRegistry.idForPath(storedDocumentPath(`${composed}.md`)),
  ).toBeDefined();
  expect(
    parseAuthRejectionWire(await refusalOf(host, `${composed.normalize('NFD')}.md`)).kind,
  ).toBe('doc-deleted');
});

test('a write through /v1 or MCP is on disk when its response returns', async () => {
  const box = await sandbox();
  const host = await boot(box);
  const created = await fetch(`${host.url}/v1/brains/local/documents`, {
    method: 'POST',
    headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
    body: JSON.stringify({ path: 'fresh.md', content: '' }),
  });
  expect(created.status, await created.clone().text()).toBe(201);
  expect(existsSync(join(box.folder, 'fresh.md'))).toBe(true);

  for (const era of ['legacy', 'modern'] as const) {
    const client = await connectFetchMcpClient(`${host.url}/brain-mcp`, fetch, { era });
    try {
      const written = await client.callTool({
        name: 'exec',
        arguments: {
          command: `cat welcome.md > /dev/null && printf '# Agent\\n\\nWritten over ${era} MCP.\\n' > welcome.md`,
        },
      });
      expect(written.isError, JSON.stringify(written)).not.toBe(true);
      expect(await readFile(join(box.folder, 'welcome.md'), 'utf8')).toBe(
        `# Agent\n\nWritten over ${era} MCP.\n`,
      );
    } finally {
      await client.close();
    }
  }
});

test('an exec mv of a folder advises a page it relinked from the relinked page, so the moved folder link is not reported broken', async () => {
  const box = await sandbox();
  await mkdir(join(box.folder, 'mc'));
  await writeFile(join(box.folder, 'mc/page.md'), '# MC\n');
  await writeFile(
    join(box.folder, 'mc/pic.png'),
    Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'),
  );
  await writeFile(join(box.folder, 'outer.md'), '# Outer\n\n![](mc/pic.png)\n\n[MC](mc/)\n');
  const host = await boot(box);
  await host.opening;
  const client = await connectFetchMcpClient(`${host.url}/brain-mcp`, fetch);
  try {
    const moved = await client.callTool({ name: 'exec', arguments: { command: 'mv mc mc2' } });
    expect(moved.isError, JSON.stringify(moved)).not.toBe(true);
    expect(moved.structuredContent).toMatchObject({
      wrote: [
        { path: '/brain/mc2', op: 'rename', from: '/brain/mc' },
        { path: '/brain/outer.md', op: 'update' },
      ],
      advisories: [{ path: '/brain/outer.md', brokenLinks: [] }],
    });
    const stored = await fetch(`${host.url}/v1/brains/local/documents/content?path=outer.md`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(((await stored.json()) as { content?: string }).content).toBe(
      '# Outer\n\n![](mc2/pic.png)\n\n[MC](mc2/)\n',
    );
  } finally {
    await client.close();
  }
});

test('a page whose file turns unreadable holds only itself while created documents still reach disk', async () => {
  const box = await sandbox();
  await writeFile(join(box.folder, 'broken.md'), '# Broken\n');
  const host = await boot(box);
  const log = projectionLog();
  const unreadable = Uint8Array.from([0xff, 0xfe, 0x41]);
  await writeFile(join(box.folder, 'broken.md'), unreadable);
  await host.settleProjection(10_000);
  expect(log.entries('projection-held')).toEqual([
    expect.objectContaining({ heldDocuments: 1, unreadable: ['broken.md'], namespaceChanges: [] }),
  ]);
  for (const path of ['fresh.md', 'second.md'])
    expect((await createDocument(host, path)).status).toBe(201);
  expect(existsSync(join(box.folder, 'fresh.md'))).toBe(true);
  expect(existsSync(join(box.folder, 'second.md'))).toBe(true);
  expect(new Uint8Array(await readFile(join(box.folder, 'broken.md')))).toEqual(unreadable);
  expect(log.entries('projection-held')).toHaveLength(1);
  expect(log.entries('projection-released')).toEqual([]);
  await writeFile(join(box.folder, 'broken.md'), '# Repaired\n');
  expect((await createDocument(host, 'third.md')).status).toBe(201);
  expect(log.entries('projection-released')).toHaveLength(1);
});

test('a dotted markdown path creates its own document beside the undotted one', async () => {
  const box = await sandbox();
  const host = await boot(box);
  expect((await createDocument(host, 'beta.md')).status).toBe(201);
  const dotted = await createDocument(host, 'beta.md.md');
  expect(dotted.status).toBe(201);
  expect(await dotted.json()).toMatchObject({ document: { path: 'beta.md.md' } });
  expect(existsSync(join(box.folder, 'beta.md'))).toBe(true);
  expect(existsSync(join(box.folder, 'beta.md.md'))).toBe(true);
});

async function documentContent(
  host: LocalFolderHost,
  path: string,
): Promise<{ readonly status: number; readonly content?: string }> {
  const response = await fetch(
    `${host.url}/v1/brains/local/documents/content?${new URLSearchParams({ path })}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  if (!response.ok) return { status: response.status };
  const body = (await response.json()) as { content: string };
  return { status: response.status, content: body.content };
}

test('a dotted markdown file that lands on disk after boot reads as its own document until it leaves', async () => {
  const box = await sandbox();
  await writeFile(join(box.folder, 'quarterly.md'), '# Plain quarterly\n');
  const host = await boot(box);
  await writeFile(join(box.folder, 'quarterly.md.md'), '# Dotted quarterly\n');
  expect(await host.settleProjection(5_000)).toBe(true);
  expect(await documentContent(host, 'quarterly.md.md')).toEqual({
    status: 200,
    content: expect.stringContaining('# Dotted quarterly'),
  });
  expect(await documentContent(host, 'quarterly.md')).toEqual({
    status: 200,
    content: expect.stringContaining('# Plain quarterly'),
  });

  await rename(join(box.folder, 'quarterly.md.md'), join(box.folder, 'yearly.md.md'));
  expect(await host.settleProjection(5_000)).toBe(true);
  expect(await documentContent(host, 'yearly.md.md')).toEqual({
    status: 200,
    content: expect.stringContaining('# Dotted quarterly'),
  });
  expect(await documentContent(host, 'quarterly.md.md')).toEqual({ status: 404 });
  expect(await documentContent(host, 'quarterly.md')).toEqual({
    status: 200,
    content: expect.stringContaining('# Plain quarterly'),
  });

  await rm(join(box.folder, 'yearly.md.md'));
  expect(await host.settleProjection(5_000)).toBe(true);
  expect(await documentContent(host, 'yearly.md.md')).toEqual({ status: 404 });
});

const LATE_PASS_TEST_MS = 30_000;
const LATE_PASS_WAIT_MS = 25_000;
const BUSY_FOLDER_PASS_MS = 1_500;

function untilLatePassReports(startedAt: number) {
  return { timeout: LATE_PASS_WAIT_MS - (performance.now() - startedAt) };
}

test("a projection pass that outlives its caller's deadline logs how it ended when it settles", {
  timeout: LATE_PASS_TEST_MS,
}, async () => {
  const startedAt = performance.now();
  const box = await sandbox();
  const host = await boot(box);
  await host.opening;
  await host.runtime.skillCopySync?.settled();
  const log = projectionLog();
  const stall = stallFirstFolderPass();
  expect(await host.settleProjection(50)).toBe(false);
  expect(log.entries('projection-deferred-deadline')).toHaveLength(1);
  expect(log.entries('projection-projected-late')).toEqual([]);
  stall.release();
  await vi.waitFor(
    () =>
      expect(log.entries('projection-projected-late')).toEqual([
        expect.objectContaining({ lateCallers: 1 }),
      ]),
    untilLatePassReports(startedAt),
  );
});

test('writes during a stalled projection pass share one queued pass, even behind a busy folder pass', {
  timeout: LATE_PASS_TEST_MS,
}, async () => {
  const startedAt = performance.now();
  const box = await sandbox();
  const host = await boot(box);
  await host.opening;
  await host.runtime.skillCopySync?.settled();
  const log = projectionLog();
  const stall = stallFirstFolderPass();
  const projectCommits = vi.spyOn(LocalFileSync.prototype, 'project');
  expect(await host.settleProjection(50)).toBe(false);
  const writes = await Promise.all(['a.md', 'b.md'].map((path) => createDocument(host, path)));
  expect(writes.map((response) => response.status)).toEqual([201, 201]);
  expect(stall.folderPasses).toHaveBeenCalledTimes(1);
  const folderPass = Promise.withResolvers<void>();
  const busy = host.localBrain.files.withFilesSettled(() => folderPass.promise);
  setTimeout(folderPass.resolve, BUSY_FOLDER_PASS_MS);
  stall.release();
  await vi.waitFor(
    () =>
      expect(log.entries('projection-projected-late')).toEqual([
        expect.objectContaining({ lateCallers: 1 }),
        expect.objectContaining({ lateCallers: 2 }),
      ]),
    untilLatePassReports(startedAt),
  );
  await busy;
  expect(stall.folderPasses).toHaveBeenCalledTimes(1);
  expect(projectCommits).toHaveBeenCalledTimes(1);
  expect(existsSync(join(box.folder, 'a.md')) && existsSync(join(box.folder, 'b.md'))).toBe(true);
});

test('closing the host during a projection pass abandons the queued pass and logs it', async () => {
  const box = await sandbox();
  const host = await boot(box);
  await host.opening;
  await host.runtime.skillCopySync?.settled();
  const log = projectionLog();
  const rejections: unknown[] = [];
  const onRejection = (reason: unknown) => {
    rejections.push(reason);
  };
  process.on('unhandledRejection', onRejection);
  try {
    const stall = stallFirstFolderPass();
    expect(await host.settleProjection(50)).toBe(false);
    await host.settleProjection(50);
    const closed = host.close();
    stall.release();
    await closed;
    await new Promise((resolve) => setImmediate(resolve));
    expect(log.entries('projection-abandoned')).toEqual([
      expect.objectContaining({ lateCallers: 1 }),
    ]);
    expect(stall.folderPasses).toHaveBeenCalledTimes(1);
    expect(rejections).toEqual([]);
  } finally {
    process.off('unhandledRejection', onRejection);
  }
});

test('an open system peer sees the disk acknowledgement of a write through /v1', async () => {
  const box = await sandbox();
  const host = await boot(box);
  const acknowledged: string[] = [];
  const system = new HocuspocusProvider({
    token: JSON.stringify({ clientConnectionType: 'browser' }),
    url: collabUrl(host),
    name: SYSTEM_DOC_NAME,
    document: new Y.Doc(),
    onStateless: ({ payload }) => {
      const message = JSON.parse(payload);
      if (message.ch === CC1_CHANNEL_DISK_ACK) acknowledged.push(message.docName);
    },
  });
  try {
    await vi.waitFor(() => expect(system.isSynced).toBe(true), { timeout: 10_000 });
    const created = await fetch(`${host.url}/v1/brains/local/documents`, {
      method: 'POST',
      headers: { 'openknowledge-connection-type': 'cli', 'content-type': 'application/json' },
      body: JSON.stringify({ path: 'fresh.md', content: '' }),
    });
    expect(created.status, await created.clone().text()).toBe(201);
    await vi.waitFor(() => expect(acknowledged).toContain('fresh.md'), { timeout: 10_000 });
  } finally {
    system.destroy();
  }
});

test('a secured retire request settles the projection, closes the host and leaves a receipt', async () => {
  const box = await sandbox();
  const { promise: requested, resolve: retired } = Promise.withResolvers<void>();
  const host = await boot(box, { onRetireRequested: () => retired() });
  const secret = (await readFile(join(host.lockDir, 'retire.secret'), 'utf8')).trim();
  const refused = await fetch(`${host.url}/v1/local/server/retire`, {
    method: 'POST',
    headers: { 'openknowledge-connection-type': 'cli', 'openknowledge-retire-secret': 'wrong' },
  });
  expect(refused.status).toBe(403);
  const accepted = await fetch(`${host.url}/v1/local/server/retire`, {
    method: 'POST',
    headers: { 'openknowledge-connection-type': 'cli', 'openknowledge-retire-secret': secret },
  });
  expect(accepted.status).toBe(200);
  await requested;
  expect(await host.settleProjection(5_000)).toBe(true);
  await host.close();
  expect(JSON.parse(await readFile(join(host.lockDir, 'shutdown-receipt.json'), 'utf8'))).toEqual({
    version: 1,
    clean: true,
    reason: 'retire',
    at: expect.any(String),
    phaseErrors: [],
  });
  await expect(readFile(join(host.lockDir, 'retire.secret'))).rejects.toThrow();
  expect(readServerLock(host.lockDir)).toMatchObject({ draining: true });
  await expect(
    fetch(`${host.url}/v1/brains/local/bootstrap`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    }),
  ).rejects.toThrow();
});

test('a retire receipt names each cause when several teardown steps fail', async () => {
  const box = await sandbox();
  const { promise: requested, resolve: retired } = Promise.withResolvers<void>();
  const host = await boot(box, { onRetireRequested: () => retired() });
  const secret = (await readFile(join(host.lockDir, 'retire.secret'), 'utf8')).trim();
  const accepted = await fetch(`${host.url}/v1/local/server/retire`, {
    method: 'POST',
    headers: { 'openknowledge-connection-type': 'cli', 'openknowledge-retire-secret': secret },
  });
  expect(accepted.status).toBe(200);
  await requested;
  vi.spyOn(LocalFileSync.prototype, 'close').mockRejectedValueOnce(
    new Error('The file-sync watcher failed to stop'),
  );
  await mkdir(join(host.lockDir, 'removed-docs.json.tmp'));
  const destroy = host.runtime.destroy.bind(host.runtime);
  vi.spyOn(host.runtime, 'destroy').mockImplementationOnce(async () => {
    await destroy();
    throw new Error('The runtime destroy failed');
  });
  await expect(host.close()).rejects.toBeInstanceOf(AggregateError);
  expect(
    JSON.parse(await readFile(join(host.lockDir, 'shutdown-receipt.json'), 'utf8')),
  ).toMatchObject({
    clean: false,
    phaseErrors: [
      'brain-close: The file-sync watcher failed to stop',
      expect.stringMatching(/^brain-close: .*removed-docs\.json\.tmp/),
      'brain-close: The runtime destroy failed',
    ],
  });
});

test('a retire request pipelined behind a refused upload does not run', async () => {
  const box = await sandbox();
  let retireRequests = 0;
  const host = await boot(box, { onRetireRequested: () => retireRequests++ });
  const secret = (await readFile(join(host.lockDir, 'retire.secret'), 'utf8')).trim();
  const arrived: string[] = [];
  const observe = (message: unknown) => {
    const { request } = message as { request: IncomingMessage };
    if (request.headers['x-retire-probe'] === 'pipelined')
      arrived.push(`${request.method} ${request.url}`);
  };
  dc.subscribe('http.server.request.start', observe);
  onTestFinished(() => {
    dc.unsubscribe('http.server.request.start', observe);
  });
  const declared = 9 * 1024 * 1024;
  const { hostname, port } = new URL(host.url);
  const { responses } = await rawRequest(
    host.url,
    [
      'POST /api/not-a-route HTTP/1.1',
      'Content-Type: application/json',
      `Content-Length: ${declared}`,
    ],
    Buffer.alloc(declared, 'a'),
    [
      `POST ${LOCAL_SERVER_RETIRE_PATH} HTTP/1.1`,
      `Host: ${hostname}:${port}`,
      `openknowledge-retire-secret: ${secret}`,
      'X-Retire-Probe: pipelined',
      'Content-Length: 0',
      '',
      '',
    ].join('\r\n'),
  );
  expect(responses).toHaveLength(1);
  expect(responses[0]?.head).toMatch(/^HTTP\/1\.1 404 /);
  expect(responses[0]?.head.toLowerCase().split('\r\n')).toContain('connection: close');
  expect(arrived).toEqual([`POST ${LOCAL_SERVER_RETIRE_PATH}`]);
  await host.close();
  expect(retireRequests).toBe(0);
  await expect(readFile(join(host.lockDir, 'shutdown-receipt.json'))).rejects.toThrow();
});

function openSocket(host: LocalFolderHost, path: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`${host.url.replace('http:', 'ws:')}${path}`);
    socket.once('open', () => resolve(socket));
    socket.once('error', reject);
  });
}

async function serverStatus(host: LocalFolderHost): Promise<Record<string, unknown>> {
  const response = await fetch(`${host.url}/v1/brains/local/server/status`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(response.status).toBe(200);
  return (await response.json()) as Record<string, unknown>;
}

async function collabClients(host: LocalFolderHost): Promise<unknown> {
  return (await serverStatus(host)).collaborationConnections;
}

test('the editor shell carries the Node server policy and the preview frame its sandbox policy', async () => {
  const box = await sandbox();
  const shellDir = join(box.root, 'shell');
  await mkdir(join(shellDir, 'assets'), { recursive: true });
  await writeFile(
    join(shellDir, 'index.html'),
    '<!doctype html><script src="./assets/app-prepaint.js"></script><script type="module" src="./assets/app.js"></script>',
  );
  await writeFile(join(shellDir, 'assets', 'app.js'), 'export {};');
  await writeFile(
    join(shellDir, 'assets', 'preview-frame.html'),
    "<!doctype html><script>addEventListener('message', () => {});</script>",
  );
  const host = await boot(box, { reactShellDistDir: shellDir });
  for (const path of ['/', '/notes/welcome']) {
    const response = await fetch(`${host.url}${path}`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-security-policy')).toBe(
      "script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'self' vscode-webview: vscode-file://vscode-app",
    );
  }
  const frame = await fetch(`${host.url}/assets/preview-frame.html`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(frame.headers.get('content-security-policy')).toBe(
    "sandbox allow-scripts; frame-ancestors 'self'",
  );
  const script = await fetch(`${host.url}/assets/app.js`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(script.status).toBe(200);
  expect(script.headers.get('content-security-policy')).toBeNull();
});

test('the health probe answers as the Node server does: /healthz is a plain ok', async () => {
  const host = await boot(await sandbox());
  const live = await fetch(`${host.url}/healthz`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(live.status).toBe(200);
  expect(live.headers.get('cache-control')).toBe('no-store');
  expect(await live.text()).toBe('ok');
});

test('the public API document is served to an admitted request, and so is the local one', async () => {
  const host = await boot(await sandbox());
  const document = await fetch(`${host.url}/v1/openapi.json`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(document.status).toBe(200);
  expect(await document.json()).toEqual({ ...apiDocsSpecification, servers: [{ url: '/' }] });
  const page = await fetch(`${host.url}/v1/docs`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(page.status).toBe(200);
  expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
  expect(await requestTargetStatus(host.url, '/v1/openapi.json', { host: 'evil.example' })).toBe(
    403,
  );
  expect(
    (
      await fetch(`${host.url}/v1/local/openapi.json`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      })
    ).status,
  ).toBe(200);
});

test('server-info counts the open /collab and /collab/keepalive sockets that ok stop reads', async () => {
  const host = await boot(await sandbox());
  expect(await collabClients(host)).toBe(0);
  const keepalive = await openSocket(host, '/collab/keepalive');
  const editor = await openSocket(host, '/collab');
  await vi.waitFor(async () => expect(await collabClients(host)).toBe(2));
  keepalive.close();
  editor.close();
  await vi.waitFor(async () => expect(await collabClients(host)).toBe(0));
});

test("Desktop's attach probe upgrades on the folder host, and an unregistered /collab path is refused", async () => {
  const host = await boot(await sandbox());
  const probe = await openSocket(host, ATTACH_PROBE_ROUTE);
  probe.close();
  await expect(openSocket(host, '/collab/unregistered')).rejects.toThrow();
  await vi.waitFor(async () => expect(await collabClients(host)).toBe(0));
});

test('a folder serves its local files', async () => {
  expect(await serverStatus(await boot(await sandbox()))).toMatchObject({ localFiles: true });
});

test("a local-files adapter that cannot start after a first open's check fails the open with its error, closes the host and leaves the folder free", async () => {
  const box = await sandbox();
  const start = vi
    .spyOn(LocalFileSync.prototype, 'start')
    .mockRejectedValueOnce(new Error('The content folder could not be read'));
  const failed = await boot(box);
  await expect(failed.opening).rejects.toThrow('The content folder could not be read');
  expect(start).toHaveBeenCalledTimes(1);
  await expect(
    fetch(`${failed.url}/v1/brains/local/server`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    }),
  ).rejects.toThrow();
  expect(JSON.parse(await readFile(lockPath(box), 'utf8'))).toMatchObject({ draining: true });
  const host = await boot(box);
  await host.opening;
  expect(await serverStatus(host)).toMatchObject({ localFiles: true });
});

test('a local-files adapter that cannot start on a reopen fails boot with its error and leaves the folder free', async () => {
  const box = await sandbox();
  const first = await boot(box);
  await first.opening;
  await closeHost(first);
  const start = vi
    .spyOn(LocalFileSync.prototype, 'start')
    .mockRejectedValueOnce(new Error('The content folder could not be read'));
  const lockBefore = await readFile(lockPath(box), 'utf8');
  await expect(boot(box)).rejects.toThrow('The content folder could not be read');
  expect(start).toHaveBeenCalledTimes(1);
  expect(await readFile(lockPath(box), 'utf8')).toBe(lockBefore);
  const host = await boot(box);
  expect(await serverStatus(host)).toMatchObject({ localFiles: true });
});

async function legacyConflictRecords(host: LocalFolderHost): Promise<unknown> {
  return (await serverStatus(host)).legacyConflictRecords;
}

test('the server status reports conflicts saved by an earlier version on every open and never touches their file', async () => {
  const box = await sandbox();
  const clean = await boot(box);
  expect(await legacyConflictRecords(clean)).toBe(false);
  await clean.close();
  hosts.splice(hosts.indexOf(clean), 1);
  const ledger = join(brainLockDir(box.folder), 'conflicts.json');
  const saved = JSON.stringify({
    version: 1,
    branch: 'main',
    conflicts: [{ kind: 'working-tree', file: 'welcome.md', theirsSha: 'abc' }],
  });
  await writeFile(ledger, saved);
  for (let open = 0; open < 2; open++) {
    const host = await boot(box);
    expect(await legacyConflictRecords(host)).toBe(true);
    await host.close();
    hosts.splice(hosts.indexOf(host), 1);
  }
  expect(await readFile(ledger, 'utf8')).toBe(saved);
});

async function upgradeFacts(host: LocalFolderHost): Promise<Record<string, unknown>> {
  const { setAsideBrainDatabase, earlierBrainDatabases } = await serverStatus(host);
  return { setAsideBrainDatabase, earlierBrainDatabases };
}

async function closeHost(host: LocalFolderHost): Promise<void> {
  await host.close();
  hosts.splice(hosts.indexOf(host), 1);
}

async function olderBuildReimports(box: Sandbox): Promise<string> {
  await rm(join(brainLockDir(box.folder), brainLocatorFileName()));
  await rm(join(box.stateRoot, 'imports'), { recursive: true });
  const older = await openLocalBrain({
    projectDir: box.folder,
    folder: box.folder,
    stateRoot: box.stateRoot,
  });
  older.close();
  return join(box.stateRoot, 'brains', older.projectId, 'project.sqlite');
}

test('the server status keeps reporting where the database an older version created was set aside until that database is deleted', async () => {
  const box = await sandbox();
  const first = await boot(box);
  await first.opening;
  const brainId = first.localBrain.project.projectId;
  expect(await upgradeFacts(first)).toEqual({
    setAsideBrainDatabase: null,
    earlierBrainDatabases: [],
  });
  await closeHost(first);
  const setAside = await olderBuildReimports(box);

  const restored = await boot(box);
  await restored.opening;
  expect(restored.localBrain.project.projectId).toBe(brainId);
  expect(await upgradeFacts(restored)).toEqual({
    setAsideBrainDatabase: setAside,
    earlierBrainDatabases: [],
  });
  await closeHost(restored);

  const reopened = await boot(box);
  expect(await upgradeFacts(reopened)).toEqual({
    setAsideBrainDatabase: setAside,
    earlierBrainDatabases: [],
  });
  await closeHost(reopened);
  await rm(setAside);

  const afterDeletion = await boot(box);
  expect(await upgradeFacts(afterDeletion)).toEqual({
    setAsideBrainDatabase: null,
    earlierBrainDatabases: [],
  });
});

test('the server status keeps reporting an earlier brain bound to the folder, when nothing recorded the converged brain, until its database is deleted', async () => {
  const box = await sandbox();
  const first = await boot(box);
  await first.opening;
  const earlier = join(
    box.stateRoot,
    'brains',
    first.localBrain.project.projectId,
    'project.sqlite',
  );
  await closeHost(first);
  await rm(join(brainLockDir(box.folder), 'state.json'));
  await olderBuildReimports(box);

  const adopted = await boot(box);
  await adopted.opening;

  expect(adopted.localBrain.project.projectId).not.toBe(first.localBrain.project.projectId);
  expect(await upgradeFacts(adopted)).toEqual({
    setAsideBrainDatabase: null,
    earlierBrainDatabases: [earlier],
  });
  await closeHost(adopted);

  const reopened = await boot(box);
  expect(await upgradeFacts(reopened)).toEqual({
    setAsideBrainDatabase: null,
    earlierBrainDatabases: [earlier],
  });
  await closeHost(reopened);
  await rm(earlier);

  const afterDeletion = await boot(box);
  expect(await upgradeFacts(afterDeletion)).toEqual({
    setAsideBrainDatabase: null,
    earlierBrainDatabases: [],
  });
});

test('idle shutdown holds past its threshold while a /collab socket is open and fires a full threshold after it closes', async () => {
  let idleAt = 0;
  const host = await boot(await sandbox(), {
    idleShutdownMs: 2_000,
    onIdle: () => {
      idleAt = Date.now();
    },
  });
  const bootedAt = Date.now();
  const socket = await openSocket(host, '/collab/keepalive');
  await vi.waitFor(async () => expect(await collabClients(host)).toBe(1));
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, bootedAt + 2_500 - Date.now())));
  expect(idleAt).toBe(0);
  const closedAt = Date.now();
  socket.close();
  await vi.waitFor(() => expect(idleAt).toBeGreaterThan(0), { timeout: 5_000 });
  expect(idleAt - closedAt).toBeGreaterThanOrEqual(1_900);
});

test('a /v1 request that arrives while the host is stopping is answered with the /v1 shutdown refusal and no Retry-After', async () => {
  const host = await boot(await sandbox());
  const { httpServer } = host;
  const closeListener = httpServer.close.bind(httpServer);
  let probe: Promise<Response> | undefined;
  httpServer.close = ((callback?: (err?: Error) => void) => {
    probe = fetch(`${host.url}/v1/local/metrics/reconciliation`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    const close = () => {
      closeListener(callback);
    };
    void probe.then(close, close);
    return httpServer;
  }) as typeof httpServer.close;
  await host.close();
  const response = await probe;
  expect({
    status: response?.status,
    retryAfter: response?.headers.get('retry-after'),
    body: await response?.json(),
  }).toEqual({
    status: 503,
    retryAfter: null,
    body: {
      code: 'SERVICE_UNAVAILABLE',
      message: 'The server is shutting down.',
      data: { type: 'urn:openknowledge:error:api-unavailable' },
    },
  });
});

function keepalivePath(connectionId: string): string {
  const query = new URLSearchParams({
    connectionId,
    displayName: 'Claude Code',
    clientName: 'claude-code',
    colorSeed: connectionId,
  });
  return `/collab/keepalive?${query}`;
}

function editAs(
  host: LocalFolderHost,
  connectionId: string,
  agentName?: string,
): Promise<Response> {
  return writeDocumentAt(
    `${host.url}/v1/brains/local`,
    'welcome.md',
    { content: 'Edited.\n', mode: 'append' },
    {
      headers: {
        origin: host.url,
        [SESSION_ID_HEADER]: connectionId,
        ...(agentName === undefined ? {} : { [SESSION_NAME_HEADER]: agentName }),
      },
      create: false,
    },
  );
}

async function editSession(
  host: LocalFolderHost,
  connectionId: string,
  agentName?: string,
): Promise<string> {
  const response = await editAs(host, connectionId, agentName);
  expect(response.status, await response.clone().text()).toBe(200);
  return toBroadcasterKey(((await response.json()) as { sessionId: string }).sessionId);
}

test('the agent session options a folder host is given cap the sessions its edits open', async () => {
  const host = await boot(await sandbox(), {
    agentSessionOptions: { maxSessions: 1, minEvictableIdleMs: 60_000 },
  });
  const held = await editSession(host, 'capped-first');
  const refused = await editAs(host, 'capped-second');
  expect(refused.status, await refused.clone().text()).toBe(503);
  expect(refused.headers.get('retry-after')).toBe('10');
  expect(await refused.json()).toMatchObject({ code: 'TOO_MANY_AGENT_SESSIONS' });
  expect(
    host.runtime.application.sessionManager.hasSession(storedDocumentPath('welcome.md'), held),
  ).toBe(true);
  expect(host.runtime.application.sessionManager.liveSessionCount).toBe(1);
});

test('an agent whose keepalive stays closed past the grace period loses the sessions and presence its edits opened', async () => {
  const host = await boot(await sandbox(), { keepaliveGraceMs: 50 });
  const { agentPresence, application } = host.runtime;
  const agent = 'keepalive-agent';
  const keepalive = await openSocket(host, keepalivePath(agent));
  const named = await editSession(host, agent, 'claude-code');
  const unnamed = await editSession(host, agent);
  expect(named).not.toBe(unnamed);
  await vi.waitFor(() => {
    const avatars = Object.keys(agentPresence.getPresenceMap());
    expect(avatars).toEqual([expect.stringMatching(/^agent-writer-/)]);
  });
  for (const session of [named, unnamed])
    expect(application.sessionManager.hasSession(storedDocumentPath('welcome.md'), session)).toBe(
      true,
    );
  keepalive.close();
  await vi.waitFor(() => {
    for (const session of [named, unnamed])
      expect(application.sessionManager.hasSession(storedDocumentPath('welcome.md'), session)).toBe(
        false,
      );
    expect(agentPresence.getPresenceMap()).toEqual({});
  });
});

test('an agent that reconnects its keepalive within the grace period keeps the sessions its edits opened', async () => {
  const host = await boot(await sandbox(), { keepaliveGraceMs: 500 });
  const { application } = host.runtime;
  const agent = 'reconnecting-agent';
  const first = await openSocket(host, keepalivePath(agent));
  const session = await editSession(host, agent, 'claude-code');
  first.close();
  await once(first, 'close');
  const second = await openSocket(host, keepalivePath(agent));
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  expect(application.sessionManager.hasSession(storedDocumentPath('welcome.md'), session)).toBe(
    true,
  );
  second.close();
  await vi.waitFor(
    () =>
      expect(application.sessionManager.hasSession(storedDocumentPath('welcome.md'), session)).toBe(
        false,
      ),
    { timeout: 3_000 },
  );
});

test('shutdown stops agent chat threads before the listener stops accepting connections', async () => {
  const host = await boot(await sandbox());
  const order: string[] = [];
  const destroy = AcpThreadManager.prototype.destroy;
  vi.spyOn(AcpThreadManager.prototype, 'destroy').mockImplementation(function (
    this: AcpThreadManager,
  ) {
    order.push('threads');
    return destroy.call(this);
  });
  const closeListener = host.httpServer.close.bind(host.httpServer);
  host.httpServer.close = ((callback?: (err?: Error) => void) => {
    order.push('listener');
    return closeListener(callback);
  }) as typeof host.httpServer.close;
  await host.close();
  expect(order).toEqual(['threads', 'listener']);
});

test('a keepalive cleanup that never settles cannot hold shutdown past its bound', async () => {
  const host = await boot(await sandbox(), { keepaliveGraceMs: 10, shutdownTimeoutMs: 300 });
  const stuck = vi
    .spyOn(host.runtime.application.sessionManager, 'closeAllForAgent')
    .mockReturnValue(new Promise(() => {}));
  const keepalive = await openSocket(host, keepalivePath('stuck-agent'));
  const minted = await editSession(host, 'stuck-agent');
  keepalive.close();
  await vi.waitFor(() => expect(stuck).toHaveBeenCalledWith(minted, expect.any(Function)));
  expect(stuck.mock.calls[0]?.[1]?.()).toBe(true);
  const started = Date.now();
  const failure = await host.close().then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(Date.now() - started).toBeLessThan(5_000);
  expect(failure).toBeInstanceOf(AggregateError);
  expect(stuck.mock.calls[0]?.[1]?.()).toBe(false);
  expect(isShutdownTimeout(failure)).toBe(true);
  expect(host.runtime.hocuspocus.getDocumentsCount()).toBe(0);
});

test('an agent thread cleanup that never settles is reported and the host still closes', async () => {
  const box = await sandbox();
  const authorityReleased = Promise.withResolvers<void>();
  const host = await boot(box, {
    shutdownTimeoutMs: 300,
    onCloseStep: (event) => {
      if (event.step === 'local.authority.release' && event.phase !== 'start')
        authorityReleased.resolve();
    },
  });
  const destroy = vi
    .spyOn(AcpThreadManager.prototype, 'destroy')
    .mockReturnValue(new Promise(() => {}));
  const started = Date.now();
  const failure = await host.close().then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(Date.now() - started).toBeLessThan(5_000);
  expect(isShutdownTimeout(failure)).toBe(true);
  expect(host.httpServer.listening).toBe(false);
  await authorityReleased.promise;
  expect(host.runtime.hocuspocus.getDocumentsCount()).toBe(0);
  destroy.mockRestore();
  const next = await boot(box);
  expect(
    (
      await fetch(`${next.url}/v1/brains/local/bootstrap`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      })
    ).status,
  ).toBe(200);
});

test('/collab/thread serves agent chat threads to the app and refuses an opaque origin', async () => {
  const host = await boot(await sandbox());
  const thread = new WebSocket(`${host.url.replace('http:', 'ws:')}/collab/thread`, {
    origin: 'ok-app://localhost',
  });
  await once(thread, 'open');
  thread.send(JSON.stringify({ op: 'list' }));
  const [reply] = await once(thread, 'message');
  expect(JSON.parse(String(reply))).toEqual({
    op: 'threads',
    threads: [],
    attachmentCapabilities: {
      pathOnly: true,
      maxFrameBytes: 1024 * 1024,
      sendAcknowledgements: true,
      projectFiles: true,
      submissionScope: expect.any(String),
      repeatRefusedAfterDelete: true,
      earlyStart: true,
    },
  });
  thread.close();
  for (const origin of ['null', 'file://']) {
    const opaque = new WebSocket(`${host.url.replace('http:', 'ws:')}/collab/thread`, { origin });
    const [error] = await once(opaque, 'error');
    expect(error, origin).toBeInstanceOf(Error);
    opaque.terminate();
  }
});

test('the folder host serves its MCP only at /brain-mcp, names itself under the brain headers and advertises only the brain token in its lock', async () => {
  const host = await boot(await sandbox());
  await host.opening;
  const brainId = host.localBrain.project.projectId;
  const client = await connectFetchMcpClient(`${host.url}${BRAIN_MCP_PATH}`, fetch);
  try {
    const listed = await client.listTools();
    expect(listed.tools.map((tool) => tool.name)).toContain('exec');
  } finally {
    await client.close();
  }
  const probe = (path: string) =>
    fetch(`${host.url}${path}`, {
      method: 'POST',
      headers: {
        'openknowledge-connection-type': 'cli',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'probe', method: 'tools/list', params: {} }),
    });
  const response = await probe(BRAIN_MCP_PATH);
  await response.body?.cancel();
  expect(response.ok).toBe(true);
  expect(response.headers.get('openknowledge-brain-contract')).toBe('1');
  expect(response.headers.get('openknowledge-brain-id')).toBe(brainId);
  expect(response.headers.get('ok-project-contract')).toBeNull();
  expect(response.headers.get('ok-project-id')).toBeNull();
  const earlier = await probe('/project-mcp');
  await earlier.body?.cancel();
  expect(earlier.headers.get('ok-project-contract')).toBeNull();
  expect(earlier.headers.get('openknowledge-brain-contract')).toBeNull();
  expect(earlier.status).toBe(404);
  const lock = readServerLock(host.lockDir);
  expect(lock?.capabilities).toContain('v1-brain-families');
  expect(lock?.capabilities).not.toContain('v1-project-families');
});

test('/brain-mcp refuses opaque origins with the remediation the local server gives them', async () => {
  const host = await boot(await sandbox());
  for (const { origin, method, detail } of [
    { origin: 'null', method: 'POST', detail: OPAQUE_ORIGIN_REFUSAL_DETAIL },
    { origin: 'file://', method: 'POST', detail: OPAQUE_ORIGIN_REFUSAL_DETAIL },
    { origin: 'file://', method: 'GET', detail: OPAQUE_ORIGIN_REFUSAL_DETAIL },
  ]) {
    const response = await fetch(`${host.url}${BRAIN_MCP_PATH}`, {
      method,
      headers: {
        'openknowledge-connection-type': 'cli',
        origin,
        'content-type': 'application/json',
      },
      ...(method === 'POST' ? { body: '{}' } : {}),
    });
    expect(response.status, `${method} from ${origin}`).toBe(403);
    expect(await response.json(), `${method} from ${origin}`).toMatchObject({
      type: 'urn:openknowledge:error:invalid-origin',
      detail,
    });
  }
});

test('boot clears every staged upload file under the brain directory and keeps other files', async () => {
  const box = await sandbox();
  const brainDir = join(box.root, 'project');
  await initialiseFolder(brainDir);
  const host = await boot(box, { brainDir });
  await host.opening;
  const stagingDir = join(host.localBrain.project.stateDirectory, 'local', 'tmp');
  await host.close();

  const aged = new Date(Date.now() - 48 * 60 * 60 * 1000);
  await mkdir(stagingDir, { recursive: true });
  for (const name of ['upload-aged', 'upload-fresh', 'other-aged']) {
    const path = join(stagingDir, name);
    await writeFile(path, 'staged');
    if (name.endsWith('-aged')) await utimes(path, aged, aged);
  }
  await boot(box, { brainDir });

  expect(await readdir(stagingDir)).toEqual(['other-aged']);
});

async function linksReady(host: LocalFolderHost): Promise<void> {
  await vi.waitFor(
    async () => {
      const graph = await fetch(`${host.url}/v1/brains/local/links/graph`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      });
      expect(graph.status, await graph.clone().text()).toBe(200);
    },
    { timeout: 15_000, interval: 50 },
  );
}

async function renameThroughApi(host: LocalFolderHost, fromPath: string, toPath: string) {
  await linksReady(host);
  const api = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: host.url,
    validation: 'full',
  });
  const document = await api.brains.documents.lookup({ brainId: 'local', path: fromPath });
  return api.brains.documents.move({
    params: { brainId: 'local', documentId: document.id },
    body: { path: toPath },
  });
}

async function redirectOf(host: LocalFolderHost, name: string) {
  return parseAuthRejectionWire(await refusalOf(host, name));
}

test('a rename through the API still redirects its old name after the host restarts', async () => {
  const box = await sandbox();
  const host = await boot(box);
  const renamed = await renameThroughApi(host, 'welcome.md', 'hello.md');
  expect(renamed.document.path).toBe('hello.md');
  expect(await redirectOf(host, 'welcome.md')).toEqual({
    kind: 'rename-redirect',
    payload: 'hello.md',
  });
  await host.close();
  const journal = JSON.parse(
    await readFile(join(brainLockDir(box.folder), 'removed-docs.json'), 'utf8'),
  ) as { entries: Array<{ docName: string; kind: string; newDocName?: string }> };
  expect(journal.entries).toMatchObject([
    { docName: 'welcome.md', kind: 'renamed', newDocName: 'hello.md' },
  ]);
  const restarted = await boot(box);
  expect(await redirectOf(restarted, 'welcome.md')).toEqual({
    kind: 'rename-redirect',
    payload: 'hello.md',
  });
});

test('the removal journal still flushes when the file-sync close fails, and close reports that failure', async () => {
  const box = await sandbox();
  const host = await boot(box);
  const renamed = await renameThroughApi(host, 'welcome.md', 'hello.md');
  expect(renamed.document.path).toBe('hello.md');
  const watcherFailure = new Error('The file-sync watcher failed to stop');
  vi.spyOn(LocalFileSync.prototype, 'close').mockRejectedValueOnce(watcherFailure);
  const failure = await host.close().then(
    () => undefined,
    (error: unknown) => error,
  );
  expect(failure).toBeInstanceOf(AggregateError);
  expect((failure as AggregateError).errors).toContain(watcherFailure);
  const journal = JSON.parse(
    await readFile(join(brainLockDir(box.folder), 'removed-docs.json'), 'utf8'),
  ) as { entries: Array<{ docName: string; kind: string }> };
  expect(journal.entries).toMatchObject([{ docName: 'welcome.md', kind: 'renamed' }]);
});

test('a rename on disk redirects the old name, and a file recreated under that name opens again', async () => {
  const box = await sandbox();
  const host = await boot(box);
  await rename(join(box.folder, 'welcome.md'), join(box.folder, 'moved.md'));
  expect(await host.settleProjection(5_000)).toBe(true);
  expect(await redirectOf(host, 'welcome.md')).toEqual({
    kind: 'rename-redirect',
    payload: 'moved.md',
  });
  await rm(join(box.folder, 'moved.md'));
  expect(await host.settleProjection(5_000)).toBe(true);
  expect(await redirectOf(host, 'welcome.md')).toEqual({ kind: 'doc-deleted', payload: undefined });
  await writeFile(join(box.folder, 'welcome.md'), '# Back\n');
  expect(await host.settleProjection(5_000)).toBe(true);
  const back = await openPeer(host, 'welcome.md');
  expect(back.getText('source').toString()).toBe('# Back\n');
});

function agentWrite(host: LocalFolderHost, path: string, content: string) {
  return writeDocumentAt(`${host.url}/v1/brains/local`, path, { content, mode: 'replace' });
}

test('an agent edit at a name renamed away on disk is refused with the name the page has now, while a name renamed in the app still takes a new page', async () => {
  const box = await sandbox();
  const host = await boot(box);
  await rename(join(box.folder, 'welcome.md'), join(box.folder, 'moved.md'));
  expect(await host.settleProjection(5_000)).toBe(true);
  const renamed = await renameThroughApi(host, 'moved.md', 'final.md');
  expect(renamed.document.path).toBe('final.md');

  await expect(
    host.runtime.application.createMissingDocument('welcome.md', {
      actor: 'agent-thread',
      session: 'thread-session',
      summary: undefined,
    }),
  ).rejects.toMatchObject({
    problem: { status: 409, type: 'urn:openknowledge:error:document-removed' },
  });
  expect(existsSync(join(box.folder, 'welcome.md'))).toBe(false);
  expect(await readFile(join(box.folder, 'final.md'), 'utf8')).toBe('# Welcome\n');

  const renamedInApp = await agentWrite(host, 'moved.md', '# Moved\n');
  expect(renamedInApp.status, await renamedInApp.clone().text()).toBe(200);
  expect(await readFile(join(box.folder, 'moved.md'), 'utf8')).toBe('# Moved\n');

  expect((await createDocument(host, 'welcome.md')).status).toBe(201);
  const recreated = await agentWrite(host, 'welcome.md', '# New page\n');
  expect(recreated.status, await recreated.clone().text()).toBe(200);
});

test('an agent edit that names an existing page without its extension never reaches it, and a new page name takes the default extension', async () => {
  const box = await sandbox();
  await writeFile(join(box.folder, 'guide.mdx'), '# Guide\n');
  const host = await boot(box);
  expect(await host.settleProjection(5_000)).toBe(true);
  const attribution = { actor: 'agent-thread', session: 'thread-session', summary: undefined };

  await expect(
    host.runtime.application.createMissingDocument('welcome', attribution),
  ).rejects.toMatchObject({
    problem: { status: 404, type: 'urn:openknowledge:error:document-not-found' },
  });
  await expect(
    host.runtime.application.createMissingDocument('guide', attribution),
  ).rejects.toMatchObject({ problem: { status: 409 } });
  expect(await host.runtime.application.createMissingDocument('welcome.md', attribution)).toBe(
    'welcome.md',
  );
  expect(await host.runtime.application.createMissingDocument('fresh', attribution)).toBe(
    'fresh.md',
  );
  expect(await readFile(join(box.folder, 'welcome.md'), 'utf8')).toBe('# Welcome\n');
  expect(await readFile(join(box.folder, 'guide.mdx'), 'utf8')).toBe('# Guide\n');
  expect(existsSync(join(box.folder, 'welcome.md.md'))).toBe(false);
});

test('an open page renamed or deleted on disk tells its editor, as the Node server does', async () => {
  const box = await sandbox();
  await writeFile(join(box.folder, 'other.md'), '# Other\n');
  const host = await boot(box);
  const peers: HocuspocusProvider[] = [];
  try {
    const welcome = await openLivePeer(host, 'welcome.md');
    peers.push(welcome.provider);
    const other = await openLivePeer(host, 'other.md');
    peers.push(other.provider);
    await rename(join(box.folder, 'welcome.md'), join(box.folder, 'moved.md'));
    await rm(join(box.folder, 'other.md'));
    expect(await host.settleProjection(5_000)).toBe(true);
    await vi.waitFor(
      () => {
        expect({
          welcome: welcome.document.getMap('lifecycle').get('status'),
          newPath: welcome.document.getMap('lifecycle').get('newPath'),
          other: other.document.getMap('lifecycle').get('status'),
        }).toEqual({ welcome: 'renamed', newPath: 'moved.md', other: 'deleted-upstream' });
      },
      { timeout: 10_000, interval: 50 },
    );
  } finally {
    for (const provider of peers) provider.destroy();
  }
});

test('boot restores journaled removals except a name whose file is back on disk', async () => {
  const box = await sandbox();
  const lockDir = brainLockDir(box.folder);
  await mkdir(lockDir, { recursive: true });
  const addedAt = Date.now();
  await writeFile(
    join(lockDir, 'removed-docs.json'),
    JSON.stringify({
      version: 2,
      entries: [
        { docName: 'welcome.md', kind: 'deleted', addedAt },
        { docName: 'gone.md', kind: 'renamed', newDocName: 'welcome.md', addedAt },
      ],
    }),
  );
  const host = await boot(box);
  const welcome = await openPeer(host, 'welcome.md');
  expect(welcome.getText('source').toString()).toBe('# Welcome\n');
  expect(await redirectOf(host, 'gone.md')).toEqual({
    kind: 'rename-redirect',
    payload: 'welcome.md',
  });
});

test('a folder host keeps more than 64 documents open at once, as the Node server does', async () => {
  const box = await sandbox();
  const names = Array.from({ length: 80 }, (_, index) => `bulk/d${index}.md`);
  await mkdir(join(box.folder, 'bulk'), { recursive: true });
  for (const name of names) await writeFile(join(box.folder, name), `# ${name}\n`);
  const host = await boot(box);
  const providers: HocuspocusProvider[] = [];
  try {
    for (const name of names) {
      const synced = await new Promise<string>((resolve, reject) => {
        const document = new Y.Doc();
        const provider: HocuspocusProvider = new HocuspocusProvider({
          token: JSON.stringify({ clientConnectionType: 'browser' }),
          url: collabUrl(host),
          name,
          document,
          onSynced: () => resolve(document.getText('source').toString()),
          onAuthenticationFailed: ({ reason }) => reject(new Error(`${name}: ${reason}`)),
        });
        providers.push(provider);
      });
      expect(synced).toBe(`# ${name}\n`);
    }
    expect(names.filter((name) => host.runtime.hocuspocus.documents.has(name))).toEqual(names);
  } finally {
    for (const provider of providers) provider.destroy();
  }
});

test('a single file opened outside any test sandbox is served without touching its folder', async () => {
  const box = await singleFileBox({ marked: false });
  const host = await bootSingleFile(box);
  expect((await openPeer(host, 'draft.md')).getText('source').toString()).toBe('# Draft\n');
  expect(existsSync(join(box.folder, '.openknowledge'))).toBe(false);
});

test('a text-only document file is owned on boot and admitted from disk when opened later', async () => {
  const box = await sandbox();
  await writeFile(join(box.folder, 'diagram.mmd'), 'graph TD;\n  a-->b;\n');
  const host = await boot(box);
  const imported = await openPeer(host, 'diagram.mmd');
  expect(imported.getText('source').toString()).toBe('graph TD;\n  a-->b;\n');

  await mkdir(join(box.folder, 'queries'), { recursive: true });
  await writeFile(join(box.folder, 'queries/query.sql'), 'SELECT 1;\n');
  await writeFile(join(box.folder, 'scratch.txt'), '');
  const admitted = await openPeer(host, 'queries/query.sql');
  expect(admitted.getText('source').toString()).toBe('SELECT 1;\n');
  await expect(openPeer(host, 'scratch.txt')).rejects.toThrow(/refused|not found/i);
});

interface SingleFileBox extends Sandbox {
  readonly session: string;
}

async function singleFileBox(options: { readonly marked?: boolean } = {}): Promise<SingleFileBox> {
  const box = await sandbox(options);
  const folder = join(box.root, 'loose');
  await mkdir(folder);
  await writeFile(join(folder, 'draft.md'), '# Draft\n');
  await writeFile(join(folder, 'sibling.md'), '# Sibling\n');
  const session = await mkdtemp(join(tmpdir(), 'ok-ephemeral-'));
  roots.push(session);
  seedEphemeralBrainDir(session, folder);
  return { ...box, folder, session };
}

async function bootSingleFile(
  box: SingleFileBox,
  options: Partial<LocalFolderHostOptions> = {},
): Promise<LocalFolderHost> {
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: box.folder,
    brainDir: box.session,
    ephemeral: true,
    singleDocRelPath: 'draft.md',
    authorityRegistryPath: box.registry,
    skillsHome: join(box.root, 'home'),
    ...options,
  });
  hosts.push(host);
  return host;
}

test('a single-file host serves only its file, keeps its database in its session folder, and offers no brain MCP, in-app agents or retire', async () => {
  const box = await singleFileBox();
  const check = holdFirstOpenCheck();
  const opening = bootSingleFile(box, { onRetireRequested: () => undefined });
  const progress = join(box.session, '.openknowledge', 'local', 'import-progress.json');
  let host: LocalFolderHost;
  try {
    await Promise.race([check.checking, opening]);
    await expect.poll(() => existsSync(progress)).toBe(true);
    expect(JSON.parse(await readFile(progress, 'utf8'))).toMatchObject({ pid: process.pid });
  } finally {
    check.release();
    host = await opening;
  }
  expect(existsSync(progress)).toBe(false);

  expect((await openPeer(host, 'draft.md')).getText('source').toString()).toBe('# Draft\n');
  await refusalOf(host, 'sibling.md');
  for (const path of ['/mcp', '/project-mcp', '/brain-mcp'])
    expect(
      (
        await fetch(`${host.url}${path}`, {
          headers: { 'openknowledge-connection-type': 'cli' },
          method: 'POST',
        })
      ).status,
      path,
    ).toBe(404);
  const singleFileLock = readServerLock(host.lockDir);
  expect(singleFileLock).not.toBeNull();
  expect(singleFileLock?.capabilities ?? []).toContain('v1-brain-families');
  expect(
    (
      await fetch(`${host.url}/v1/local/server/retire`, {
        headers: { 'openknowledge-connection-type': 'cli' },
        method: 'POST',
      })
    ).status,
  ).not.toBe(200);
  await expect(access(join(host.lockDir, 'retire.secret'))).rejects.toThrow();
  expect(
    await (
      await fetch(`${host.url}/v1/brains/local/server`, {
        headers: { 'openknowledge-connection-type': 'cli' },
      })
    ).json(),
  ).toMatchObject({ serves: { agentThreads: false } });
  const config = await (
    await fetch(`${host.url}/v1/brains/local/bootstrap`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    })
  ).json();
  expect(config).toMatchObject({ singleFile: true });
  expect(config).toHaveProperty('commentsProvider', null);
  for (const [method, family, body] of [
    ['POST', 'comments', { path: 'draft', body: 'A note' }],
  ] as const) {
    const refused = await fetch(`${host.url}/v1/brains/local/${family}`, {
      method,
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: JSON.stringify(body),
    });
    expect(refused.status, family).toBe(403);
    expect(await refused.json()).toMatchObject({ message: SINGLE_FILE_PREVIEW_REFUSAL });
  }
  const draft = await fetch(`${host.url}/v1/brains/local/documents/lookup?path=draft.md`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  const { id: draftId } = (await draft.json()) as { id: string };
  expect(draft.status).toBe(200);
  for (const [method, path] of [
    ['DELETE', `/v1/brains/local/documents/${encodeURIComponent(draftId)}`],
  ] as const) {
    const refused = await fetch(`${host.url}${path}`, {
      method,
      headers: { 'openknowledge-connection-type': 'cli' },
    });
    expect(refused.status, path).toBe(403);
    expect(await refused.json(), path).toMatchObject({ message: SINGLE_FILE_PREVIEW_REFUSAL });
  }
  expect(readFileSync(join(box.folder, 'draft.md'), 'utf8')).toBe('# Draft\n');

  expect(await host.settleProjection(10_000)).toBe(true);
  expect(existsSync(join(box.folder, '.openknowledge'))).toBe(false);
  expect(existsSync(join(box.session, '.openknowledge', 'local', 'state'))).toBe(true);
  expect(existsSync(box.stateRoot)).toBe(false);
  expect((await readdir(box.folder)).sort()).toEqual(['draft.md', 'sibling.md']);
});

test('a fresh single-file host answers its brain settings read with broken links chosen at off', async () => {
  const box = await singleFileBox();
  const host = await bootSingleFile(box);

  const read = await fetch(`${host.url}/v1/brains/local/settings`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(read.status).toBe(200);
  const { settings } = (await read.json()) as { settings: Record<string, unknown> };
  expect(settings['validation.links']).toMatchObject({ value: 'off', source: 'chosen' });
});

test('one custodian per file: a single-file host and a host on the folder holding its file refuse each other, and sibling files open side by side', async () => {
  const box = await singleFileBox();
  await initialiseFolder(box.folder);
  const brain = await boot(box);
  await expect(bootSingleFile(box)).rejects.toBeInstanceOf(ServerAuthorityCollisionError);
  await brain.close();
  hosts.splice(hosts.indexOf(brain), 1);

  const draft = await bootSingleFile(box);
  const sibling = await bootSingleFile(box, {
    brainDir: seedEphemeralBrainDir(join(box.root, 'ok-ephemeral-sibling'), box.folder),
    singleDocRelPath: 'sibling.md',
  });
  expect((await openPeer(sibling, 'sibling.md')).getText('source').toString()).toBe('# Sibling\n');
  await expect(
    bootSingleFile(box, {
      brainDir: seedEphemeralBrainDir(join(box.root, 'ok-ephemeral-again'), box.folder),
    }),
  ).rejects.toBeInstanceOf(ServerAuthorityCollisionError);
  await expect(boot(box)).rejects.toBeInstanceOf(ServerAuthorityCollisionError);
  expect((await openPeer(draft, 'draft.md')).getText('source').toString()).toBe('# Draft\n');
});

test('lists the registry agents offline from the copy any brain saved on this machine', async () => {
  const box = await sandbox();
  const sharedDir = openKnowledgeAgentsDir(openKnowledgeUserHomeDir(join(box.root, 'home')));
  await mkdir(sharedDir, { recursive: true });
  await writeFile(
    join(sharedDir, 'acp-registry-cache.json'),
    JSON.stringify({
      agents: [
        {
          id: 'gemini',
          name: 'Gemini CLI',
          version: '1.0.0',
          distribution: { npx: { package: '@google/gemini-cli@1.0.0' } },
        },
      ],
    }),
  );
  const networkFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) =>
    String(input).startsWith('https://cdn.agentclientprotocol.com/')
      ? Promise.reject(new TypeError('fetch failed'))
      : networkFetch(input, init),
  );
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const host = await boot(box);

  const response = await networkFetch(`${host.url}/v1/local/agents/catalog`);

  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({
    stale: true,
    agents: [expect.objectContaining({ id: 'gemini', source: 'registry' })],
  });
});

test('offline with no copy saved on this machine, lists no registry agents', async () => {
  const box = await sandbox();
  const brainLocalDir = brainLockDir(box.folder);
  await mkdir(brainLocalDir, { recursive: true });
  await writeFile(
    join(brainLocalDir, 'acp-registry-cache.json'),
    JSON.stringify({
      agents: [
        {
          id: 'gemini',
          name: 'Gemini CLI',
          version: '1.0.0',
          distribution: { npx: { package: '@google/gemini-cli@1.0.0' } },
        },
      ],
    }),
  );
  const networkFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: string | URL | Request, init?: RequestInit) =>
    String(input).startsWith('https://cdn.agentclientprotocol.com/')
      ? Promise.reject(new TypeError('fetch failed'))
      : networkFetch(input, init),
  );
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const host = await boot(box);
  expect(host.lockDir).toBe(brainLocalDir);

  const response = await networkFetch(`${host.url}/v1/local/agents/catalog`);

  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
    message: 'Agent registry unreachable.',
  });
});
