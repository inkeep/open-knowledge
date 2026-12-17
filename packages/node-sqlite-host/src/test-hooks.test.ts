import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HocuspocusProvider, HocuspocusProviderWebsocket } from '@hocuspocus/provider';
import { SESSION_ID_HEADER, SESSION_NAME_HEADER } from '@inkeep/openknowledge-core/public-api';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import type { LocalFileSync } from '@inkeep/openknowledge-local-brain';
import { getLogger, isSystemDoc } from '@inkeep/openknowledge-server';
import type { BrainRuntime } from '@inkeep/openknowledge-server/brain-runtime';
import { afterEach, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { holdFirstOpenCheck } from './first-open-window.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';
import { createTestHooks, mountTestHooks, type ServerResetResidue } from './test-hooks.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

const contentPath = vi.hoisted(() => ({ failure: undefined as Error | undefined }));

vi.mock('@inkeep/openknowledge-server', async (importOriginal) => {
  const server = await importOriginal<typeof import('@inkeep/openknowledge-server')>();
  return {
    ...server,
    safeContentPath: (...args: Parameters<typeof server.safeContentPath>) => {
      if (contentPath.failure !== undefined) throw contentPath.failure;
      return server.safeContentPath(...args);
    },
  };
});

const roots: string[] = [];
const hosts: LocalFolderHost[] = [];
const clients: Array<() => void> = [];

const NO_RESIDUE: ServerResetResidue = {
  loadedDocuments: [],
  clientConnections: 0,
  agentSessions: 0,
  agentPresence: [],
  staleExternalWrites: [],
  removedDocuments: [],
};

afterEach(async () => {
  vi.restoreAllMocks();
  contentPath.failure = undefined;
  for (const close of clients.splice(0)) close();
  const closeFailures: Error[] = [];
  for (const host of hosts.splice(0))
    await host.close().catch((error: unknown) => {
      closeFailures.push(new Error(`The host at ${host.url} did not close`, { cause: error }));
    });
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
  if (closeFailures.length > 0)
    throw new AggregateError(closeFailures, 'A test host did not close');
});

async function boot(options: {
  readonly enableTestRoutes: boolean;
  readonly homeOutsideSandbox?: boolean;
}): Promise<{ host: LocalFolderHost; folder: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-test-hooks-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'welcome.md'), '# Welcome\n');
  const home =
    options.homeOutsideSandbox === true
      ? await realpath(await mkdtemp(join(tmpdir(), 'ok-test-hooks-home-')))
      : join(root, 'home');
  if (options.homeOutsideSandbox === true) roots.push(home);
  await mkdir(home, { recursive: true });
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: home,
    enableTestRoutes: options.enableTestRoutes,
  });
  hosts.push(host);
  return { host, folder };
}

async function openClientThatStaysAway(host: LocalFolderHost, path: string): Promise<void> {
  const websocket = new HocuspocusProviderWebsocket({
    url: `${host.url.replace('http:', 'ws:')}/collab`,
    delay: 600_000,
    minDelay: 600_000,
  });
  const document = new Y.Doc();
  const provider = new HocuspocusProvider({
    token: JSON.stringify({ clientConnectionType: 'browser' }),
    websocketProvider: websocket,
    name: path,
    document,
  });
  provider.attach();
  clients.push(() => {
    provider.destroy();
    websocket.destroy();
    document.destroy();
  });
  await expect.poll(() => provider.isSynced, { timeout: 10_000 }).toBe(true);
}

async function writeAsAgent(host: LocalFolderHost, path: string): Promise<void> {
  const response = await writeDocumentAt(
    `${host.url}/v1/brains/local`,
    path,
    {
      content: '# Written by an agent\n',
      mode: 'replace',
    },
    {
      headers: {
        origin: host.url,
        [SESSION_ID_HEADER]: 'reset-probe',
        [SESSION_NAME_HEADER]: 'Reset probe',
      },
    },
  );
  expect(response.status, await response.clone().text()).toBe(200);
}

function userDocumentsLoaded(host: LocalFolderHost): string[] {
  return [...host.runtime.hocuspocus.documents.keys()].filter((name) => !isSystemDoc(name));
}

function post(host: LocalFolderHost, path: string): Promise<Response> {
  return fetch(`${host.url}${path}`, {
    headers: { 'openknowledge-connection-type': 'cli' },
    method: 'POST',
  });
}

async function storedHead(host: LocalFolderHost, path: string): Promise<string | null> {
  const response = await fetch(
    `${host.url}/v1/brains/local/documents/content?${new URLSearchParams({ path })}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  if (response.status === 404) return null;
  expect(response.status, await response.clone().text()).toBe(200);
  return (await response.json()).content;
}

test('a host started without test hooks does not serve them', async () => {
  const { host } = await boot({ enableTestRoutes: false });
  for (const path of [
    '/api/test-reset',
    '/api/test-rescan-files',
    '/api/test-rescan-backlinks',
    '/api/test-settle',
  ])
    expect((await post(host, path)).status, path).not.toBe(200);
});

test('a host opened on a folder outside a sandbox serves no test hooks even when asked to', async () => {
  const warn = vi.fn();
  vi.spyOn(getLogger('local-folder-host'), 'warn').mockImplementation(warn);
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-test-hooks-unsandboxed-')));
  roots.push(root);
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  await writeFile(join(folder, 'welcome.md'), '# Welcome\n');
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
    enableTestRoutes: true,
  });
  hosts.push(host);
  expect(warn).toHaveBeenCalledWith(
    { contentDir: folder },
    'Test hooks are not mounted because the folder is not inside a test sandbox',
  );
  for (const path of ['/api/test-reset?documentPath=welcome.md', '/api/test-rescan-files'])
    expect((await post(host, path)).status, path).not.toBe(200);
  expect(await readFile(join(folder, 'welcome.md'), 'utf8')).toBe('# Welcome\n');
  expect(await storedHead(host, 'welcome.md')).toBe('# Welcome\n');
});

test('test hooks are not mounted for a folder outside a test sandbox', async () => {
  const warn = vi.fn();
  vi.spyOn(getLogger('local-folder-host'), 'warn').mockImplementation(warn);
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-test-hooks-unmarked-')));
  roots.push(root);
  const folder = join(root, 'notes');
  await mkdir(folder, { recursive: true });
  const create = vi.fn();
  expect(
    mountTestHooks({ enabled: true, stateRoot: join(root, 'state'), contentDir: folder, create }),
  ).toBeUndefined();
  expect(create).not.toHaveBeenCalled();
  expect(warn).toHaveBeenCalledWith(
    { contentDir: folder },
    'Test hooks are not mounted because the folder is not inside a test sandbox',
  );
});

test('a test reset empties the document on disk and in storage', async () => {
  const { host, folder } = await boot({ enableTestRoutes: true });
  expect(await storedHead(host, 'welcome.md')).toBe('# Welcome\n');
  const reset = await post(host, '/api/test-reset?documentPath=welcome.md');
  expect(reset.status, await reset.clone().text()).toBe(200);
  expect(await readFile(join(folder, 'welcome.md'), 'utf8')).toBe('');
  expect(await storedHead(host, 'welcome.md')).toBe('');
});

test('a test reset refuses an unknown scope, a server scope without an isolated config home, and a document outside the folder', async () => {
  const { host, folder } = await boot({ enableTestRoutes: true, homeOutsideSandbox: true });
  expect((await post(host, '/api/test-reset?scope=everything')).status).toBe(400);
  const unisolated = await post(host, '/api/test-reset?scope=server&documentPath=welcome.md');
  expect(unisolated.status).toBe(400);
  expect((await unisolated.json()).title).toBe(
    'scope=server needs a server started with an isolated config home.',
  );
  expect(await readFile(join(folder, 'welcome.md'), 'utf8')).toBe('# Welcome\n');
  expect((await post(host, '/api/test-reset?documentPath=..%2Foutside.md')).status).toBe(400);
});

test('a server-scope reset closes every client and agent session, unloads every document, drops saved settings and empties only the named document', async () => {
  const { host, folder } = await boot({ enableTestRoutes: true });
  await writeFile(join(folder, 'scratch.md'), 'kept on disk\n');
  expect((await post(host, '/api/test-rescan-files')).status).toBe(200);
  await openClientThatStaysAway(host, 'scratch.md');
  await openClientThatStaysAway(host, 'welcome.md');
  await writeAsAgent(host, 'agent-notes.md');
  expect(userDocumentsLoaded(host)).toEqual(
    expect.arrayContaining(['scratch.md', 'welcome.md', 'agent-notes.md']),
  );
  expect(host.runtime.application.sessionManager.liveSessionCount).toBeGreaterThan(0);

  const reset = await post(host, '/api/test-reset?scope=server&documentPath=welcome.md');

  expect(reset.status, await reset.clone().text()).toBe(200);
  expect(await reset.json()).toEqual({ scope: 'server', residue: NO_RESIDUE });
  expect(userDocumentsLoaded(host)).toEqual([]);
  expect(await host.settleProjection(5_000)).toBe(true);
  expect(await readFile(join(folder, 'welcome.md'), 'utf8')).toBe('');
  expect(await readFile(join(folder, 'scratch.md'), 'utf8')).toBe('kept on disk\n');
  expect(await readFile(join(folder, 'agent-notes.md'), 'utf8')).toBe('# Written by an agent\n');
  expect(existsSync(join(folder, '.openknowledge', 'config.yml'))).toBe(false);
  expect(await storedHead(host, 'welcome.md')).toBe('');
});

test('a file rescan admits a file written to disk before it answers', async () => {
  const { host, folder } = await boot({ enableTestRoutes: true });
  await writeFile(join(folder, 'fresh.md'), '# Fresh\n');
  const rescan = await post(host, '/api/test-rescan-files');
  expect(rescan.status, await rescan.clone().text()).toBe(200);
  expect(await storedHead(host, 'fresh.md')).toBe('# Fresh\n');
});

test('a backlink rescan answers once the link graph has rescanned', async () => {
  const { host } = await boot({ enableTestRoutes: true });
  const rescan = await post(host, '/api/test-rescan-backlinks');
  expect(rescan.status, await rescan.clone().text()).toBe(200);
  expect(await rescan.json()).toEqual({});
});

test('a test hook answers only POST', async () => {
  const { host } = await boot({ enableTestRoutes: true });
  const response = await fetch(`${host.url}/api/test-rescan-files`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(response.status).toBe(405);
  expect(response.headers.get('allow')).toBe('POST');
});

test('a test hook refuses a cross-origin POST and admits its own origin and the headerless harness', async () => {
  const { host } = await boot({ enableTestRoutes: true });
  const url = `${host.url}/api/test-rescan-files`;
  for (const origin of [
    'https://elsewhere.example',
    'chrome-extension://abcdefghijklmnop',
    'chrome-extension://localhost',
  ]) {
    const refused = await fetch(url, {
      method: 'POST',
      headers: { 'openknowledge-connection-type': 'cli', origin },
    });
    expect(refused.status, origin).toBe(403);
    expect((await refused.json()).type, origin).toBe('urn:openknowledge:error:invalid-origin');
  }
  const own = await fetch(url, {
    method: 'POST',
    headers: { 'openknowledge-connection-type': 'cli', origin: host.url },
  });
  expect(own.status).toBe(200);
  const headerless = await post(host, '/api/test-rescan-files');
  expect(headerless.status).toBe(200);
});

test('a test reset or file rescan after a failed first-open check answers the failed-open refusal and leaves the file alone', async () => {
  const check = holdFirstOpenCheck();
  const { host, folder } = await boot({ enableTestRoutes: true });
  check.fail('welcome.md');
  await expect(host.opening).rejects.toThrow();
  for (const path of ['/api/test-reset?documentPath=welcome.md', '/api/test-rescan-files']) {
    const response = await post(host, path);
    const body = await response.text();
    expect(response.status, `${path}: ${body}`).toBe(503);
    expect(response.headers.get('retry-after'), path).toBeNull();
    expect(JSON.parse(body), path).toMatchObject({
      type: 'urn:openknowledge:error:brain-open-failed',
      detail:
        "OpenKnowledge's copy of this brain's files doesn't match them, so the brain accepts no changes. Nothing was applied, and the files on disk are unchanged.",
    });
  }
  expect(await readFile(join(folder, 'welcome.md'), 'utf8')).toBe('# Welcome\n');
});

type StubReset = {
  readonly query?: string;
  readonly settled?: readonly (boolean | Error)[];
  readonly reason?: string;
  readonly presence?: Parameters<typeof createTestHooks>[0]['serverReset']['presence'];
  readonly reconcile?: () => Promise<unknown>;
  readonly forgetDisplacedVersions?: (documentPath: string | undefined) => Promise<void>;
  readonly resetSettings?: () => Promise<void>;
  readonly prepare?: (contentDir: string) => Promise<void>;
};

function stubHooks(contentDir: string, options: StubReset) {
  const answers = [...(options.settled ?? [])];
  return createTestHooks({
    contentDir,
    runtime: {
      hocuspocus: {
        closeConnections: () => undefined,
        documents: new Map(),
        unloadDocument: async () => undefined,
      },
      cc1Broadcaster: { signal: () => undefined },
    } as unknown as Pick<BrainRuntime, 'hocuspocus' | 'cc1Broadcaster'>,
    settleLinks: async () => undefined,
    opened: async () => true,
    files: {
      reconcile: options.reconcile ?? (async () => ({})),
      forgetDisplacedVersionsForTest: options.forgetDisplacedVersions ?? (async () => undefined),
    } as unknown as Pick<LocalFileSync, 'reconcile' | 'forgetDisplacedVersionsForTest'>,
    settleProjection: async () => {
      const answer = answers.shift() ?? true;
      if (answer instanceof Error) throw answer;
      return answer
        ? { settled: true }
        : { settled: false, reason: options.reason ?? 'the stub projection did not settle' };
    },
    admitOrigin: () => ({ admitted: true, corsGrant: true }),
    serverReset: {
      sessions: { closeAll: async () => undefined, liveSessionCount: 0 },
      presence: options.presence ?? { getPresenceMap: () => ({}), clearPresence: () => undefined },
      unloadResident: async () => undefined,
      removedDocs: { entries: () => [], delete: () => undefined },
      resetSettings: options.resetSettings,
    },
  });
}

async function stubReset(
  options: StubReset = {},
): Promise<{ response: Response; doc: string; contentDir: string }> {
  const contentDir = await realpath(await mkdtemp(join(tmpdir(), 'ok-test-hooks-stub-')));
  roots.push(contentDir);
  await writeFile(join(contentDir, 'test-doc.md'), '# Before\n');
  await options.prepare?.(contentDir);
  const hooks = stubHooks(contentDir, options);
  const response = await hooks(
    new Request(`http://127.0.0.1/api/test-reset${options.query ?? ''}`, {
      headers: { 'openknowledge-connection-type': 'cli' },
      method: 'POST',
    }),
  );
  if (response === undefined) throw new Error('the reset hook did not answer its own route');
  return { response, doc: await readFile(join(contentDir, 'test-doc.md'), 'utf-8'), contentDir };
}

test('a reset refuses a document inside a nested brain and an empty documentPath as invalid requests', async () => {
  const nested = await stubReset({
    query: '?documentPath=nested%2Fdoc.md',
    prepare: async (contentDir) => {
      await mkdir(join(contentDir, 'nested', '.openknowledge'), { recursive: true });
      await writeFile(join(contentDir, 'nested', '.openknowledge', 'config.yml'), '');
    },
  });
  expect(nested.response.status).toBe(400);
  const nestedProblem = await nested.response.json();
  expect(nestedProblem.type).toBe('urn:openknowledge:error:invalid-request');
  expect(nestedProblem.detail).toContain('nested brain');
  const empty = await stubReset({ query: '?documentPath=' });
  expect(empty.response.status).toBe(400);
  expect((await empty.response.json()).type).toBe('urn:openknowledge:error:invalid-request');
  expect(existsSync(join(empty.contentDir, '.md'))).toBe(false);
  expect(empty.doc).toBe('# Before\n');
});

test('a reset answers a filesystem error while resolving a valid name as a logged server error', async () => {
  const error = vi
    .spyOn(getLogger('local-folder-test-hooks'), 'error')
    .mockImplementation(() => undefined);
  contentPath.failure = Object.assign(new Error('EMFILE: too many open files, realpath'), {
    code: 'EMFILE',
  });
  const { response, doc } = await stubReset();
  expect(response.status).toBe(500);
  const problem = await response.json();
  expect(problem.type).toBe('urn:openknowledge:error:internal');
  expect(problem.title).toContain('before it truncated');
  expect(problem.detail).toContain('EMFILE');
  expect(doc).toBe('# Before\n');
  expect(error).toHaveBeenCalledWith(
    expect.objectContaining({ documentPath: 'test-doc.md', phase: 'before-truncate' }),
    expect.any(String),
  );
});

test('a presence-scope reset clears every agent presence and leaves documents alone, and refuses a documentPath', async () => {
  const cleared: string[] = [];
  const presence = {
    getPresenceMap: () => ({ 'agent-a': {}, 'agent-b': {} }),
    clearPresence: (agentId: string) => {
      cleared.push(agentId);
    },
  } as unknown as NonNullable<StubReset['presence']>;

  const { response, doc } = await stubReset({ query: '?scope=presence', presence });

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ scope: 'presence' });
  expect(cleared).toEqual(['agent-a', 'agent-b']);
  expect(doc).toBe('# Before\n');
  const refused = await stubReset({ query: '?scope=presence&documentPath=test-doc.md', presence });
  expect(refused.response.status).toBe(400);
  expect((await refused.response.json()).title).toBe(
    'documentPath cannot be combined with scope=presence: a presence-scope reset clears agent presence only.',
  );
});

test('a reset refuses before truncating when the projection does not report settled', async () => {
  const { response, doc } = await stubReset({ settled: [false] });
  expect(response.status).toBe(500);
  const problem = await response.json();
  expect(problem.type).toBe('urn:openknowledge:error:internal');
  expect(problem.title).toContain('did not truncate');
  expect(problem.detail).toContain('test-doc');
  expect(doc).toBe('# Before\n');
});

test('a refused reset names the paths that held the projection', async () => {
  const reason = 'unplaced paths: .agents/skills/bundle/scripts/run.ts';
  const { response, doc } = await stubReset({ settled: [false], reason });
  expect(response.status).toBe(500);
  const problem = await response.json();
  expect(problem.title).toContain('did not truncate');
  expect(problem.detail).toBe(
    `The folder projection did not report settled while resetting test-doc.md: ${reason}.`,
  );
  expect(doc).toBe('# Before\n');
});

test.each([
  ['a document reset', '', 'test-doc.md'],
  ['a server-scope reset', '?scope=server', undefined],
])(
  '%s forgets displaced versions once the unload settles, before it empties the page',
  async (_reset, query, forgotten) => {
    let contentDir = '';
    const forgets: Array<{ documentPath: string | undefined; page: string }> = [];
    const { response, doc } = await stubReset({
      query,
      resetSettings: async () => undefined,
      prepare: async (dir) => {
        contentDir = dir;
      },
      forgetDisplacedVersions: async (documentPath) => {
        forgets.push({
          documentPath,
          page: await readFile(join(contentDir, 'test-doc.md'), 'utf-8'),
        });
      },
    });
    expect(response.status, await response.clone().text()).toBe(200);
    expect(forgets).toEqual([{ documentPath: forgotten, page: '# Before\n' }]);
    expect(doc).toBe('');
  },
);

test('a reset refused before it truncates forgets no displaced versions', async () => {
  const forgetDisplacedVersions = vi.fn(async () => undefined);
  const { response, doc } = await stubReset({ settled: [false], forgetDisplacedVersions });
  expect(response.status).toBe(500);
  expect(forgetDisplacedVersions).not.toHaveBeenCalled();
  expect(doc).toBe('# Before\n');
});

test('a reset refuses after truncating when the projection does not report settled again', async () => {
  const { response, doc } = await stubReset({ settled: [true, false] });
  expect(response.status).toBe(500);
  const problem = await response.json();
  expect(problem.type).toBe('urn:openknowledge:error:internal');
  expect(problem.title).toContain('truncated the document');
  expect(problem.detail).toContain('test-doc');
  expect(doc).toBe('');
});

test('a reset that throws says whether it had truncated the document, and names it', async () => {
  const error = vi
    .spyOn(getLogger('local-folder-test-hooks'), 'error')
    .mockImplementation(() => undefined);
  const before = await stubReset({ settled: [new Error('settle exploded')] });
  expect(before.response.status).toBe(500);
  const beforeProblem = await before.response.json();
  expect(beforeProblem.title).toContain('before it truncated');
  expect(beforeProblem.detail).toContain('test-doc');
  expect(beforeProblem.detail).toContain('settle exploded');
  expect(before.doc).toBe('# Before\n');
  const after = await stubReset({
    reconcile: async () => {
      throw new Error('rescan exploded');
    },
  });
  expect(after.response.status).toBe(500);
  const afterProblem = await after.response.json();
  expect(afterProblem.title).toContain('after it truncated');
  expect(afterProblem.detail).toContain('test-doc');
  expect(afterProblem.detail).toContain('rescan exploded');
  expect(after.doc).toBe('');
  expect(error).toHaveBeenCalledWith(
    expect.objectContaining({ documentPath: 'test-doc.md', phase: 'before-truncate' }),
    expect.any(String),
  );
  expect(error).toHaveBeenCalledWith(
    expect.objectContaining({ documentPath: 'test-doc.md', phase: 'after-truncate' }),
    expect.any(String),
  );
});
