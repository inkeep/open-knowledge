import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core';
import { brainSettingsFile, LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import * as actualHost from '@inkeep/openknowledge-node-sqlite-host';
import * as actualLocalFolder from '@inkeep/openknowledge-node-sqlite-host/local-folder';
import { createServer, type ViteDevServer } from 'vite';
import { afterEach, expect, test, vi } from 'vitest';
import { testAuthorityRegistryPath } from '../../../../test-support/server-authority-registry.test-helper.ts';
import {
  checkApiConfig,
  REQUIRED_FIXTURE_DOC_NAMES,
  seedRequiredFixtureFiles,
  WORKER_SERVER_BUDGET_RESERVES,
} from '../../tests/stress/_helpers/fixtures.ts';
import { freshSlotResidue } from '../../tests/stress/_helpers/reuse/fresh-slot.ts';
import { resetLeasedSlot } from '../../tests/stress/_helpers/reuse/lease-fixture.ts';
import { checkCollabSync } from '../../tests/stress/_helpers/server-process.ts';
import { createWorkerSandbox } from '../../tests/stress/_helpers/worker-sandbox.ts';

const roots: string[] = [];
const servers: ViteDevServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
  vi.doUnmock('@inkeep/openknowledge-node-sqlite-host/local-folder');
  vi.doUnmock('@inkeep/openknowledge-node-sqlite-host');
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function sandboxedFolder(): Promise<{ readonly root: string; readonly folder: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-vite-store-backed-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  return { root, folder };
}

async function startStoreBackedVite(
  root: string,
  folder: string,
  options: {
    failAttach?: string;
    closes?: string[];
    hangLocalApiClose?: boolean;
    hangThreadDestroy?: boolean;
    singleDocRelPath?: string;
    afterBrainStarted?: (brain: actualLocalFolder.LocalFolderBrain) => Promise<void>;
  } = {},
): Promise<string> {
  const { failAttach, closes, hangLocalApiClose, hangThreadDestroy } = options;
  const home = join(root, 'home');
  let startedBrain: actualLocalFolder.LocalFolderBrain | undefined;
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('OK_TEST_CONTENT_DIR', folder);
  vi.stubEnv('OK_TEST_STATE_ROOT', join(root, 'state'));
  if (options.singleDocRelPath !== undefined)
    vi.stubEnv('OK_TEST_SINGLE_DOC_REL_PATH', options.singleDocRelPath);
  vi.doMock('@inkeep/openknowledge-node-sqlite-host/local-folder', () => ({
    ...actualLocalFolder,
    ...(hangThreadDestroy === true
      ? {
          createFolderAgentThreads: (
            ...args: Parameters<typeof actualLocalFolder.createFolderAgentThreads>
          ) => {
            const manager = actualLocalFolder.createFolderAgentThreads(...args);
            const wrapped = Object.create(
              Object.getPrototypeOf(manager),
              Object.getOwnPropertyDescriptors(manager),
            );
            wrapped.destroy = () => new Promise<ReturnType<typeof manager.destroy>>(() => {});
            return wrapped;
          },
        }
      : {}),
    startLocalFolderBrain: async (boot: actualLocalFolder.LocalFolderBrainOptions) => {
      const brain = await actualLocalFolder.startLocalFolderBrain({
        ...boot,
        authorityRegistryPath: testAuthorityRegistryPath,
      });
      startedBrain = brain;
      if (closes === undefined) return brain;
      return {
        ...brain,
        close: async () => {
          closes.push('project');
          await brain.close();
        },
      };
    },
    createHostLocalApi: (built: Parameters<typeof actualLocalFolder.createHostLocalApi>[0]) => {
      const api = actualLocalFolder.createHostLocalApi(built);
      if (hangLocalApiClose === true)
        return {
          ...api,
          close: () =>
            new Promise<void>(() => {
              closes?.push('local-api');
            }),
        };
      if (closes === undefined) return api;
      return {
        ...api,
        close: async () => {
          closes.push('local-api');
          await api.close();
        },
      };
    },
  }));
  if (failAttach !== undefined)
    vi.doMock('@inkeep/openknowledge-node-sqlite-host', () => ({
      ...actualHost,
      attachNodeBrain: () => {
        throw new Error(failAttach);
      },
    }));
  vi.resetModules();
  const { hocuspocusPlugin } = await import('./hocuspocus-plugin.ts');
  const server = await createServer({
    configFile: false,
    root,
    logLevel: 'silent',
    plugins: [hocuspocusPlugin()],
    optimizeDeps: { noDiscovery: true, include: [] },
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: null, allowedHosts: true },
  });
  servers.push(server);
  await server.listen();
  if (options.afterBrainStarted !== undefined) {
    if (startedBrain === undefined) throw new Error('Vite did not start its folder project');
    await options.afterBrainStarted(startedBrain);
  }
  const address = server.httpServer?.address();
  if (!address || typeof address === 'string') throw new Error('Vite did not bind a TCP port');
  return `http://127.0.0.1:${address.port}`;
}

test('the store-backed Vite host serves project settings from the project config file', async () => {
  const { root, folder } = await sandboxedFolder();
  await writeFile(join(folder, '.openknowledge', 'config.yml'), 'validation:\n  links: off\n');
  const base = await startStoreBackedVite(root, folder);

  const read = await fetch(`${base}/v1/brains/local/settings`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(read.status).toBe(200);
  expect(await read.json()).toMatchObject({
    settings: { 'validation.links': { value: 'off' } },
  });
});

test('the store-backed Vite host restores a fresh slot after a brain settings write', async () => {
  const { root, contentDir } = createWorkerSandbox('ok-vite-reuse-');
  roots.push(root);
  seedRequiredFixtureFiles(contentDir);
  const baseURL = await startStoreBackedVite(root, contentDir, {
    afterBrainStarted: async (brain) => {
      await brain.opening;
    },
  });
  const port = Number(new URL(baseURL).port);
  await checkApiConfig(baseURL, WORKER_SERVER_BUDGET_RESERVES.apiConfig);
  await checkCollabSync(port, WORKER_SERVER_BUDGET_RESERVES.collabSync);
  expect(freshSlotResidue(contentDir, REQUIRED_FIXTURE_DOC_NAMES), 'fresh boot').toEqual([]);

  const settings = { 'content.attachmentFolderPath': '/assets' };
  const changed = await fetch(`${baseURL}/v1/brains/local/settings`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ set: settings }),
  });
  expect(changed.status, await changed.text()).toBe(200);
  expect(await brainSettingsFile(contentDir).load(Object.keys(settings))).toMatchObject({
    kind: 'stored',
    values: settings,
  });

  await resetLeasedSlot({ baseURL, contentDir, port });
  expect(freshSlotResidue(contentDir, REQUIRED_FIXTURE_DOC_NAMES)).toEqual([]);
});

test('the store-backed Vite host in a test sandbox resets a document through the E2E test hooks', async () => {
  const { root, folder } = await sandboxedFolder();
  await writeFile(join(folder, 'seeded.md'), '# Seeded\n');
  const base = await startStoreBackedVite(root, folder);

  const reset = await fetch(`${base}/api/test-reset?documentPath=seeded.md`, { method: 'POST' });
  expect(reset.status, await reset.clone().text()).toBe(200);
  expect(await readFile(join(folder, 'seeded.md'), 'utf8')).toBe('');
});

test('the store-backed Vite host lists notices from its existing folder document service', async () => {
  const { root, folder } = await sandboxedFolder();
  await writeFile(join(folder, 'held.md'), '# Held\n');
  const base = await startStoreBackedVite(root, folder, {
    afterBrainStarted: async (brain) => {
      expect(
        brain.localBrain.storage.docRegistry.idForPath(storedDocumentPath('held.md')),
      ).toBeDefined();
      await brain.opening;
      await writeFile(join(folder, 'held.md'), new Uint8Array([0xff]));
      await brain.localBrain.files.reconcile();
    },
  });

  const refused = await fetch(`${base}/v1/local/doc-notices`, {
    headers: { 'x-forwarded-for': '203.0.113.7' },
  });
  expect(refused.status).toBe(403);
  const listed = await fetch(`${base}/v1/local/doc-notices`);
  expect(listed.status, await listed.clone().text()).toBe(200);
  const body = await listed.json();
  expect(body.items).toEqual([
    expect.objectContaining({
      id: expect.any(String),
      path: 'held.md',
      file: 'held.md',
      kind: 'save_held',
      cause: 'not_utf8',
    }),
  ]);
});

test('closing the store-backed Vite host closes its local API before the brain', async () => {
  const { root, folder } = await sandboxedFolder();
  const closes: string[] = [];
  await startStoreBackedVite(root, folder, { closes });

  for (const server of servers.splice(0)) await server.close();

  expect(closes).toEqual(['local-api', 'project']);
});

test('a failed attach releases what the store-backed Vite host created', async () => {
  const { root, folder } = await sandboxedFolder();
  const closes: string[] = [];
  await expect(
    startStoreBackedVite(root, folder, { failAttach: 'attach failed', closes }),
  ).rejects.toThrow('attach failed');
  expect(closes).toEqual(['local-api', 'project']);
});

test('a local API drain that never settles does not stop the store-backed Vite teardown', {
  timeout: 5_000,
}, async () => {
  const { root, folder } = await sandboxedFolder();
  vi.stubEnv('OK_DESTROY_STEP_TIMEOUT_MS', '50');
  const closes: string[] = [];
  await startStoreBackedVite(root, folder, { closes, hangLocalApiClose: true });

  for (const server of servers.splice(0)) await server.close();

  await vi.waitFor(() => expect(closes).toContain('project'), { timeout: 2_000 });
  expect(closes).toEqual(['local-api', 'project']);
});

test('a local API drain that never settles does not stop a failed attach cleanup', {
  timeout: 5_000,
}, async () => {
  const { root, folder } = await sandboxedFolder();
  vi.stubEnv('OK_DESTROY_STEP_TIMEOUT_MS', '50');
  const closes: string[] = [];
  await expect(
    startStoreBackedVite(root, folder, {
      failAttach: 'attach failed',
      closes,
      hangLocalApiClose: true,
    }),
  ).rejects.toThrow('attach failed');

  expect(closes).toEqual(['local-api', 'project']);
});

test('a thread manager destroy that never settles does not stop a failed attach cleanup', {
  timeout: 5_000,
}, async () => {
  const { root, folder } = await sandboxedFolder();
  vi.stubEnv('OK_DESTROY_STEP_TIMEOUT_MS', '50');
  const closes: string[] = [];
  await expect(
    startStoreBackedVite(root, folder, {
      failAttach: 'attach failed',
      closes,
      hangThreadDestroy: true,
    }),
  ).rejects.toThrow('attach failed');

  expect(closes).toEqual(['local-api', 'project']);
});

test('the store-backed Vite host serves content, refuses it to a proxied request, and leaves Vite-owned URLs to Vite', async () => {
  const { root, folder } = await sandboxedFolder();
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src', 'icon.svg'), '<svg>vite icon</svg>');
  await mkdir(join(folder, 'images'));
  await writeFile(join(folder, 'images', 'photo.png'), 'content png');
  const base = await startStoreBackedVite(root, folder);

  const owned = await fetch(`${base}/src/icon.svg`);
  expect(owned.status).toBe(200);
  expect(await owned.text()).toBe('<svg>vite icon</svg>');
  const content = await fetch(`${base}/images/photo.png`);
  expect(content.status).toBe(200);
  expect(await content.text()).toBe('content png');
  const proxied = await fetch(`${base}/images/photo.png`, {
    headers: { 'x-forwarded-for': '203.0.113.7' },
  });
  expect(proxied.status).toBe(403);
  expect(proxied.headers.get('connection')).toBe('close');
  expect(await proxied.json()).toMatchObject({
    type: 'urn:openknowledge:error:host-not-allowed',
    title: expect.stringContaining('serves only this machine'),
  });
});

test('the Vite single-file test mode serves its one file from the store-backed host', async () => {
  const { root, folder } = await sandboxedFolder();
  await writeFile(join(folder, 'note.md'), '# Note\n');
  await writeFile(join(folder, 'other.md'), '# Other\n');
  const started: actualLocalFolder.LocalFolderBrain[] = [];
  const base = await startStoreBackedVite(root, folder, {
    singleDocRelPath: 'note.md',
    afterBrainStarted: async (brain) => {
      started.push(brain);
    },
  });

  expect(
    started[0]?.localBrain.storage.docRegistry.idForPath(storedDocumentPath('note.md')),
  ).toBeDefined();
  expect(
    started[0]?.localBrain.storage.docRegistry.idForPath(storedDocumentPath('other.md')),
  ).toBeUndefined();
  const note = await fetch(`${base}/v1/brains/local/documents/content?path=note.md`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(note.status, await note.clone().text()).toBe(200);
});
