import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { ListedFile } from '@inkeep/openknowledge-core/schemas/api';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { assert, expect, test, vi } from 'vitest';
import {
  forgetNativeSubscriptions,
  type parcelWatcherModule,
} from '../../server/src/parcel-watcher-double.test-helper.ts';
import { fetchBrainListing } from './files-listing.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

type SubscribeCallback = Parameters<typeof parcelWatcherModule.subscribe>[1];

const callbacks = vi.hoisted(() => new Map<string, SubscribeCallback[]>());

vi.mock('@parcel/watcher', async () => {
  const { parcelWatcherModule } = await import(
    '../../server/src/parcel-watcher-double.test-helper.ts'
  );
  return {
    ...parcelWatcherModule,
    subscribe: (...args: Parameters<typeof parcelWatcherModule.subscribe>) => {
      const [dir, callback] = args;
      callbacks.set(dir, [...(callbacks.get(dir) ?? []), callback]);
      return parcelWatcherModule.subscribe(...args);
    },
  };
});

async function searchReady(url: string): Promise<boolean> {
  const response = await searchLocal(url, 'ambertext', 'full_text');
  if (response.status === 503) {
    expect(await response.json()).toMatchObject({ code: 'DERIVED_INDEX_BUILDING' });
    return false;
  }
  expect(response.status, await response.clone().text()).toBe(200);
  return true;
}

function listedEntries(items: readonly ListedFile[]) {
  return items.map((item) => `${item.kind}:${item.path}`);
}

test('local combined inventory and default listing preserve a document beside its namesake file', async () => {
  forgetNativeSubscriptions();
  callbacks.clear();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-identity-')));
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'content');
  const home = join(root, 'home');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await mkdir(home);
  await writeFile(join(folder, '.openknowledge/config.yml'), '');
  await writeFile(join(folder, 'real.csv.md'), '# Canonical ambertext\n');
  await writeFile(join(folder, 'real.csv'), 'local,csv\n');
  let server: LocalFolderHost | undefined;
  try {
    server = await startLocalFolderHost({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      contentDir: folder,
      brainDir: folder,
      stateRoot: join(root, 'state'),
      authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
      skillsHome: home,
    });
    const url = server.url;
    await expect.poll(() => searchReady(url), { timeout: 20_000, interval: 50 }).toBe(true);
    const canonical = server.localBrain.storage.docRegistry.lookupForLoad(
      storedDocumentPath('real.csv.md'),
    );
    expect(canonical).toBeDefined();
    expect(
      [...server.localBrain.storage.changeSignal.getIndex()].find(
        ([name]) => name === 'real.csv.md',
      )?.[1].kind,
    ).toBe('markdown');
    const registry = server.localBrain.storage.docRegistry;
    await expect
      .poll(() => registry.resolveAssetPath('real.csv'), { timeout: 20_000, interval: 50 })
      .toMatchObject({ path: 'real.csv' });
    const base = server.url;
    const documentResponse = await fetch(
      `${base}/v1/brains/local/documents/content?path=real.csv.md`,
      { headers: { 'openknowledge-connection-type': 'cli' } },
    );
    expect(documentResponse.status).toBe(200);
    expect(await documentResponse.json()).toMatchObject({ content: '# Canonical ambertext\n' });
    const { items: listed } = await fetchBrainListing(base);
    expect(listedEntries(listed)).toEqual(
      expect.arrayContaining(['document:real.csv.md', 'asset:real.csv']),
    );
    expect(
      server.localBrain.storage.docRegistry.lookupForLoad(storedDocumentPath('real.csv.md'))?.id,
    ).toBe(canonical?.id);
  } finally {
    await server?.close();
    const key = createHash('sha1').update(folder).digest('hex').slice(0, 12);
    await rm(join(tmpdir(), 'ok-cloud-read-mirror', key), { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
});

async function withLocalFixture(
  inspect: (server: LocalFolderHost, folder: string) => Promise<void>,
): Promise<void> {
  forgetNativeSubscriptions();
  callbacks.clear();
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-local-consumer-')));
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'content');
  const home = join(root, 'home');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await mkdir(home);
  await writeFile(join(folder, '.openknowledge/config.yml'), '');
  await writeFile(join(folder, 'real.csv.md'), '# Canonical ambertext\n');
  await writeFile(join(folder, 'real.csv'), 'local,csv\n');
  await writeFile(join(folder, 'separate-quartz.csv'), 'separate,csv\n');
  await writeFile(join(folder, 'raw.txt'), 'local raw file\n');
  let server: LocalFolderHost | undefined;
  try {
    server = await startLocalFolderHost({
      diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
      contentDir: folder,
      brainDir: folder,
      stateRoot: join(root, 'state'),
      authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
      skillsHome: home,
    });
    const url = server.url;
    await expect.poll(() => searchReady(url), { timeout: 20_000, interval: 50 }).toBe(true);
    await inspect(server, folder);
  } finally {
    await server?.close();
    const key = createHash('sha1').update(folder).digest('hex').slice(0, 12);
    await rm(join(tmpdir(), 'ok-cloud-read-mirror', key), { recursive: true, force: true });
    await rm(root, { recursive: true, force: true });
  }
}

test('the local files listing retains an asset beside a document with equal logical spelling', async () => {
  await withLocalFixture(async (server) => {
    const { items: documents } = await fetchBrainListing(server.url, { recursive: false });
    expect(listedEntries(documents)).toContain('document:real.csv.md');
    expect(
      listedEntries(documents).filter((entry) => entry.endsWith(':separate-quartz.csv')),
    ).toEqual(['document:separate-quartz.csv']);
    expect(documents).toEqual(
      expect.arrayContaining([expect.objectContaining({ kind: 'asset', path: 'real.csv' })]),
    );
  });
});

test('a text-only document keeps its suffix collision policy and follows its file', async () => {
  await withLocalFixture(async (server, folder) => {
    const storage = server.localBrain.storage;
    const identity = storage.docRegistry.idForPath(storedDocumentPath('raw.txt'));
    assert(identity !== undefined);
    expect(
      storage.docRegistry.catalogSnapshot().find((entry) => entry.path === 'raw.txt'),
    ).toMatchObject({ id: identity });
    expect(
      await storage.collaborationPersistence.readStoredHead(storedDocumentPath('raw.txt')),
    ).toMatchObject({
      ok: true,
      content: 'local raw file\n',
    });
    expect([...storage.changeSignal.getIndex()].filter(([name]) => name === 'raw.txt')).toEqual([
      ['raw.txt', expect.objectContaining({ kind: 'file' })],
    ]);
    expect(storage.docRegistry.resolveAssetPath('raw.txt')).toBeUndefined();
    const listing = await fetchBrainListing(server.url, { recursive: false });
    expect(
      listing.items
        .filter((entry) => entry.path === 'raw.txt')
        .map(
          (entry) =>
            `${entry.kind}:${entry.path}:${entry.kind === 'document' ? entry.documentType : ''}`,
        ),
    ).toEqual(['document:raw.txt:text']);

    expect(
      await storage.docRegistry.create(storedDocumentPath('raw.txt.md'), {
        actor: 'file-system',
        session: 'raw-control',
        summary: undefined,
      }),
    ).toEqual({
      ok: false,
      reason: 'name-collision',
    });
    await rm(join(folder, 'raw.txt'));
    const deliveries = callbacks.get(folder);
    expect(deliveries).toHaveLength(1);
    for (const callback of deliveries ?? [])
      await callback(new Error('Too many events. File system must be re-scanned.'), []);
    await server.localBrain.files.close();
    expect(storage.docRegistry.idForPath(storedDocumentPath('raw.txt'))).toBeUndefined();
    const deleted = await storage.transactCanonical(
      (tx) =>
        tx.query<{ deleted_at: number | null }>('SELECT deleted_at FROM docs WHERE doc_id = ?', [
          identity as never,
        ]).rows,
    );
    expect(deleted[0]?.deleted_at).not.toBeNull();
  });
});

test('notice recovery keeps a canonical revision when its projected file is missing', async () => {
  await withLocalFixture(async (server, folder) => {
    const storage = server.localBrain.storage;
    const identity = storage.docRegistry.idForPath(storedDocumentPath('real.csv.md'));
    assert(identity !== undefined);
    const connection = await server.runtime.hocuspocus.openDirectConnection('real.csv.md');
    try {
      const document = connection.document;
      assert(document !== null);
      await storage.collaborationPersistence.captureAgentWrite?.({
        document,
        origin: { source: 'agent', agentId: 'projection-control' },
        documentName: storedDocumentPath('real.csv.md'),
        attribution: {
          actor: 'agent-projection-control',
          session: 'projection-control',
          summary: undefined,
        },
        mutate: (document) => {
          const text = document.getText('source');
          text.delete(0, text.length);
          text.insert(0, '# Canonical pending projection\n');
        },
      });
      await rm(join(folder, 'real.csv.md'));
      const deliveries = callbacks.get(folder);
      expect(deliveries).toHaveLength(1);
      for (const callback of deliveries ?? [])
        await callback(new Error('Too many events. File system must be re-scanned.'), []);
      await server.localBrain.files.close();
      expect(storage.docRegistry.idForPath(storedDocumentPath('real.csv.md'))).toBe(identity);
      expect(storage.docRegistry.pathForId(identity)).toBe('real.csv.md');
      expect(
        await storage.collaborationPersistence.readStoredHead(storedDocumentPath('real.csv.md')),
      ).toMatchObject({
        ok: true,
        content: '# Canonical pending projection\n',
      });
      expect(document.getText('source').toString()).toBe('# Canonical pending projection\n');
    } finally {
      await connection.disconnect();
    }
  });
});

function searchLocal(url: string, query: string, intent: string): Promise<Response> {
  return fetch(`${url}/v1/brains/local/search`, {
    method: 'QUERY',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ query, intent }),
  });
}

test('local search includes an admitted watched file beside stored document content', async () => {
  await withLocalFixture(async (server) => {
    expect(
      [...server.localBrain.storage.changeSignal.getIndex()].find(
        ([name]) => name === 'separate-quartz.csv',
      )?.[1].kind,
    ).toBe('file');
    const contentResponse = await searchLocal(server.url, 'ambertext', 'full_text');
    expect(contentResponse.status).toBe(200);
    expect((await contentResponse.json()).items).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: 'real.csv.md', kind: 'document' })]),
    );
    const fileResponse = await searchLocal(server.url, 'quartz', 'omnibar');
    expect(fileResponse.status).toBe(200);
    expect((await fileResponse.json()).items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'separate-quartz.csv', kind: 'document' }),
      ]),
    );
  });
});

test('local search retains a page and file with equal logical spelling', async () => {
  await withLocalFixture(async (server) => {
    const omnibar = async () => {
      const response = await searchLocal(server.url, 'real.csv', 'omnibar');
      expect(response.status).toBe(200);
      const { items } = (await response.json()) as {
        items: { kind: string; path: string }[];
      };
      return items.map((result) => `${result.kind}:${result.path}`);
    };
    await expect
      .poll(omnibar, { timeout: 20_000, interval: 50 })
      .toEqual(expect.arrayContaining(['document:real.csv.md', 'asset:real.csv']));
  });
});

test('local search updates file membership after notice recovery with unchanged stored documents', async () => {
  await withLocalFixture(async (server, folder) => {
    const search = async () => {
      const response = await searchLocal(server.url, 'futurequartz', 'omnibar');
      expect(response.status).toBe(200);
      return (await response.json()).items;
    };
    const before = await server.localBrain.storage.collaborationPersistence.readStoredHead(
      storedDocumentPath('real.csv.md'),
    );
    const beforeNames = await server.localBrain.storage.docRegistry.enumerate();
    expect(await search()).toEqual([]);
    await writeFile(join(folder, 'futurequartz.bin'), Uint8Array.of(0, 255, 1));
    const deliveries = callbacks.get(folder);
    assert(deliveries !== undefined);
    expect(deliveries).toHaveLength(1);
    for (const callback of deliveries)
      await callback(new Error('Too many events. File system must be re-scanned.'), []);
    await server.localBrain.files.reconcile();
    expect(await server.localBrain.storage.docRegistry.enumerate()).toEqual(beforeNames);
    expect(
      server.localBrain.storage.docRegistry.resolveAssetPath('futurequartz.bin'),
    ).toBeDefined();
    expect(await search()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: 'futurequartz.bin', kind: 'asset' }),
      ]),
    );
    await rm(join(folder, 'futurequartz.bin'));
    for (const callback of deliveries)
      await callback(new Error('Too many events. File system must be re-scanned.'), []);
    await server.localBrain.files.reconcile();
    expect(await server.localBrain.storage.docRegistry.enumerate()).toEqual(beforeNames);
    expect(await search()).toEqual([]);
    await server.localBrain.files.close();
    expect(
      await server.localBrain.storage.collaborationPersistence.readStoredHead(
        storedDocumentPath('real.csv.md'),
      ),
    ).toEqual(before);
  });
});

test('local search keeps canonical raw text in the document tier', async () => {
  await withLocalFixture(async (server) => {
    const response = await searchLocal(server.url, 'local raw file', 'full_text');
    expect(response.status).toBe(200);
    expect(
      (await response.json()).items.filter((entry: { path: string }) => entry.path === 'raw.txt'),
    ).toEqual([expect.objectContaining({ path: 'raw.txt', kind: 'document' })]);
  });
});
