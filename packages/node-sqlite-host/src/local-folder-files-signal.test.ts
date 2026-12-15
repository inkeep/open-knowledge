import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { fileActions } from './folder-host-rig.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

const POLL = { timeout: 20_000, interval: 50 };
const QUIET_MS = 750;
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

interface FilesBroadcast {
  readonly dirs?: readonly string[];
}

const roots: string[] = [];
const hosts: LocalFolderHost[] = [];
const providers: HocuspocusProvider[] = [];

afterEach(async () => {
  for (const provider of providers.splice(0)) provider.destroy();
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function bootFolder(files: Record<string, string>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-files-signal-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(folder, path, '..'), { recursive: true });
    await writeFile(join(folder, path), content);
  }
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
  });
  hosts.push(host);
  return { host, folder };
}

function listenForFiles(host: LocalFolderHost): Promise<FilesBroadcast[]> {
  const received: FilesBroadcast[] = [];
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('__system__ did not sync')), 10_000);
    const provider = new HocuspocusProvider({
      token: JSON.stringify({ clientConnectionType: 'browser' }),
      url: `${host.url.replace('http:', 'ws:')}/collab`,
      name: '__system__',
      document: new Y.Doc(),
      onStateless: ({ payload }) => {
        const message = JSON.parse(payload) as { ch?: string; dirs?: string[] };
        if (message.ch === 'files') received.push(message.dirs ? { dirs: message.dirs } : {});
      },
      onSynced: () => {
        clearTimeout(timer);
        resolve(received);
      },
      onAuthenticationFailed: ({ reason }) => {
        clearTimeout(timer);
        reject(new Error(`__system__ was refused: ${reason}`));
      },
    });
    providers.push(provider);
  });
}

async function searchReady(host: LocalFolderHost): Promise<boolean> {
  const response = await fetch(`${host.url}/v1/brains/local/search`, {
    method: 'QUERY',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ query: 'welcome' }),
  });
  if (response.status === 200) return true;
  expect(await response.json()).toMatchObject({ code: 'DERIVED_INDEX_BUILDING' });
  return false;
}

async function quietFiles(host: LocalFolderHost): Promise<FilesBroadcast[]> {
  await expect.poll(() => searchReady(host), POLL).toBe(true);
  const received = await listenForFiles(host);
  let seen = -1;
  await expect
    .poll(async () => {
      const before = received.length;
      await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
      const quiet = before === received.length && before === seen;
      seen = received.length;
      return quiet;
    }, POLL)
    .toBe(true);
  received.splice(0);
  return received;
}

function scopedTo(dir: string) {
  return expect.arrayContaining([expect.objectContaining({ dirs: expect.arrayContaining([dir]) })]);
}

function folderAssets(host: LocalFolderHost, path: string): string[] {
  const entry = host.localBrain.storage.docRegistry
    .folderGraph()
    .find((candidate) => candidate.path === path);
  return (entry?.assets ?? []).map((asset) => asset.path);
}

function folderPaths(host: LocalFolderHost): string[] {
  return host.localBrain.storage.docRegistry.folderGraph().map((entry) => entry.path);
}

test('a page created on disk while the host runs broadcasts files scoped to its folder', async () => {
  const { host, folder } = await bootFolder({
    'welcome.md': '# Welcome\n',
    'sub/existing.md': '# Existing\n',
  });
  const received = await quietFiles(host);

  await writeFile(join(folder, 'sub', 'from-disk.md'), '# From disk\n');

  await expect
    .poll(
      () =>
        host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('sub/from-disk.md')) !==
        undefined,
      POLL,
    )
    .toBe(true);
  await expect.poll(() => received, POLL).toEqual(scopedTo('sub'));
});

test('a folder created on disk while the host runs broadcasts files scoped to its parent', async () => {
  const { host, folder } = await bootFolder({ 'welcome.md': '# Welcome\n' });
  const received = await quietFiles(host);

  await mkdir(join(folder, 'disk-folder'));

  await expect.poll(() => folderPaths(host), POLL).toContain('disk-folder');
  await expect.poll(() => received, POLL).toEqual(scopedTo(''));
});

test('an image dropped on disk while the host runs broadcasts files scoped to its folder', async () => {
  const { host, folder } = await bootFolder({
    'welcome.md': '# Welcome\n',
    'sub/existing.md': '# Existing\n',
  });
  const received = await quietFiles(host);

  await writeFile(join(folder, 'sub', 'later.png'), PNG);

  await expect.poll(() => folderAssets(host, 'sub').includes('sub/later.png'), POLL).toBe(true);
  await expect.poll(() => received, POLL).toEqual(scopedTo('sub'));
});

test('a page deleted on disk while the host runs broadcasts files scoped to its folder', async () => {
  const { host, folder } = await bootFolder({
    'welcome.md': '# Welcome\n',
    'doomed.md': '# Doomed\n',
  });
  const received = await quietFiles(host);

  await rm(join(folder, 'doomed.md'));

  await expect
    .poll(
      () =>
        host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('doomed.md')) ===
        undefined,
      POLL,
    )
    .toBe(true);
  await expect.poll(() => received, POLL).toEqual(scopedTo(''));
});

test('a page renamed on disk while the host runs broadcasts files scoped to its folder', async () => {
  const { host, folder } = await bootFolder({
    'welcome.md': '# Welcome\n',
    'before.md': '# Before\n',
  });
  const received = await quietFiles(host);

  await rename(join(folder, 'before.md'), join(folder, 'after.md'));

  await expect
    .poll(
      () =>
        host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('after.md')) !== undefined,
      POLL,
    )
    .toBe(true);
  await expect.poll(() => received, POLL).toEqual(scopedTo(''));
});

test('a page deleted through the API keeps its directory scope while the catalog changes in the same window', async () => {
  const { host } = await bootFolder({
    'welcome.md': '# Welcome\n',
    'sub/keep.md': '# Keep\n',
    'sub/doomed.md': '# Doomed\n',
  });
  const received = await quietFiles(host);

  const response = await fetch(`${host.url}/api/delete-path`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ kind: 'file', path: 'sub/doomed.md' }),
  });
  expect(response.status).toBe(200);
  expect(
    host.localBrain.storage.docRegistry.idForPath(storedDocumentPath('sub/doomed.md')),
  ).toBeUndefined();

  await expect.poll(() => received.length, POLL).toBeGreaterThan(0);
  await new Promise((resolve) => setTimeout(resolve, QUIET_MS));
  for (const broadcast of received) expect(broadcast.dirs).toEqual(['sub']);
});

test('a page restored from the trash broadcasts files scoped to its folder', async () => {
  const { host } = await bootFolder({
    'welcome.md': '# Welcome\n',
    'sub/keep.md': '# Keep\n',
    'sub/doomed.md': '# Doomed\n',
  });
  const deleted = await fileActions(host).delete({ kind: 'file', path: 'sub/doomed.md' });
  expect(deleted.status, JSON.stringify(deleted.body)).toBe(200);
  const trashEntryId: string = deleted.body.trashEntry.id;
  const received = await quietFiles(host);

  const restored = await fetch(
    `${host.url}/v1/brains/local/trash/${encodeURIComponent(trashEntryId)}/restore`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
      body: '{}',
    },
  );
  expect(restored.status, await restored.clone().text()).toBe(200);

  await expect.poll(() => received, POLL).toEqual(scopedTo('sub'));
});
