import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  realpath,
  rm,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { ListedFile } from '@inkeep/openknowledge-core/schemas/api';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { parseAuthRejectionWire } from '@inkeep/openknowledge-server';
import { afterEach, expect, test } from 'vitest';
import * as Y from 'yjs';
import { fetchBrainListing, listedNameOf } from './files-listing.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

const POLL = { timeout: 20_000, interval: 50 };
const QUIET_MS = 750;
const EXECUTABLE = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00, 0x04, 0x00]);
const LATIN1 = Buffer.from('Caf\xe9 au lait\n', 'latin1');
const NUL_TEXT = Buffer.alloc(9000, 'a').fill(0, 7999, 8000);
const LATE_INVALID = Buffer.concat([
  Buffer.from('['),
  Buffer.alloc(9000, '1'),
  Buffer.from([0xff]),
]);
const NUL_PAGE = Buffer.from('# Nul\n\nbefore\0after\n');
const TEXT_PNG = Buffer.from('this is not an image\n');
const MOV_HEAD = Buffer.from([0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74]);

const roots: string[] = [];
const hosts: LocalFolderHost[] = [];
const providers: HocuspocusProvider[] = [];

afterEach(async () => {
  for (const provider of providers.splice(0)) provider.destroy();
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const SPARSE_TAIL = Buffer.from([0x0b, 0x0e, 0x0e, 0x0f]);

async function bootFolder(
  files: Record<string, string | Buffer>,
  sparse: Record<string, number> = {},
) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-every-file-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(folder, path)), { recursive: true });
    await writeFile(join(folder, path), content);
  }
  for (const [path, size] of Object.entries(sparse)) {
    await truncate(join(folder, path), size);
    const handle = await open(join(folder, path), 'r+');
    try {
      const { bytesWritten } = await handle.write(
        SPARSE_TAIL,
        0,
        SPARSE_TAIL.length,
        size - SPARSE_TAIL.length,
      );
      expect(bytesWritten).toBe(SPARSE_TAIL.length);
    } finally {
      await handle.close();
    }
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

async function listed(host: LocalFolderHost): Promise<ListedFile[]> {
  return (await fetchBrainListing(host.url, { recursive: true })).items;
}

async function listedEntries(host: LocalFolderHost): Promise<string[]> {
  return (await listed(host)).map((item) => `${item.kind}:${listedNameOf(item)}`);
}

async function served(host: LocalFolderHost, path: string) {
  const response = await fetch(
    `${host.url}/v1/brains/local/assets/download?path=${encodeURIComponent(path)}`,
    { headers: { 'openknowledge-connection-type': 'cli' } },
  );
  return { status: response.status, bytes: Buffer.from(await response.arrayBuffer()) };
}

function catalogued(host: LocalFolderHost, path: string): boolean {
  return host.localBrain.storage.docRegistry.resolveAssetPath(path) !== undefined;
}

function pageAt(host: LocalFolderHost, documentPath: DocumentPath): boolean {
  return host.localBrain.storage.docRegistry.idForPath(documentPath) !== undefined;
}

function listenForFiles(host: LocalFolderHost): Promise<(readonly string[] | undefined)[]> {
  const received: (readonly string[] | undefined)[] = [];
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('__system__ did not sync')), 10_000);
    const provider = new HocuspocusProvider({
      token: JSON.stringify({ clientConnectionType: 'browser' }),
      url: `${host.url.replace('http:', 'ws:')}/collab`,
      name: '__system__',
      document: new Y.Doc(),
      onStateless: ({ payload }) => {
        const message = JSON.parse(payload) as { ch?: string; dirs?: string[] };
        if (message.ch === 'files') received.push(message.dirs);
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

function refusalOf(host: LocalFolderHost, name: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${name} was not refused`)), 10_000);
    const provider: HocuspocusProvider = new HocuspocusProvider({
      token: JSON.stringify({ clientConnectionType: 'browser' }),
      url: `${host.url.replace('http:', 'ws:')}/collab`,
      name,
      document: new Y.Doc(),
      onSynced: () => {
        clearTimeout(timer);
        reject(new Error(`${name} opened`));
      },
      onAuthenticationFailed: ({ reason }) => {
        clearTimeout(timer);
        resolve(reason);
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
  if (response.status === 503) {
    expect(await response.json()).toMatchObject({ code: 'DERIVED_INDEX_BUILDING' });
    return false;
  }
  expect(response.status, await response.clone().text()).toBe(200);
  return true;
}

async function quietFiles(host: LocalFolderHost) {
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

test('every file the folder holds is listed, as a page or as an asset of class text or generic', async () => {
  const files = {
    'welcome.md': '# Welcome\n',
    'tools/payload.exe': EXECUTABLE,
    'images/corrupt.png': TEXT_PNG,
    'legacy.md': LATIN1,
    'zero-byte.txt': NUL_TEXT,
    'latin1.txt': LATIN1,
    'plain.txt': 'plain text\n',
    'nul-page.md': NUL_PAGE,
  };
  const { host, folder } = await bootFolder(files);

  await expect
    .poll(async () => (await listedEntries(host)).sort(), POLL)
    .toEqual(
      expect.arrayContaining([
        'asset:images/corrupt.png',
        'asset:latin1.txt',
        'asset:legacy.md',
        'asset:zero-byte.txt',
        'asset:tools/payload.exe',
        'document:nul-page',
        'document:plain.txt',
        'document:welcome',
      ]),
    );
  const entries = await listedEntries(host);
  for (const absent of [
    'document:legacy',
    'document:zero-byte.txt',
    'document:latin1.txt',
    'asset:plain.txt',
    'asset:nul-page.md',
  ])
    expect(entries).not.toContain(absent);

  const classes = Object.fromEntries(
    (await listed(host)).flatMap((item) =>
      item.kind === 'asset' ? [[item.path, item.assetClass]] : [],
    ),
  );
  expect(classes).toMatchObject({
    'images/corrupt.png': 'text',
    'latin1.txt': 'generic',
    'legacy.md': 'generic',
    'zero-byte.txt': 'generic',
    'tools/payload.exe': 'generic',
  });

  for (const path of [
    'images/corrupt.png',
    'latin1.txt',
    'legacy.md',
    'zero-byte.txt',
    'tools/payload.exe',
  ]) {
    const bytes = Buffer.from(files[path as keyof typeof files]);
    expect(await served(host, path), path).toEqual({ status: 200, bytes });
  }
  for (const [path, content] of Object.entries(files))
    expect(await readFile(join(folder, path)), path).toEqual(Buffer.from(content));
});

test('a local brain admits, lists and serves files past the cloud size limit, at first import and when added later', async () => {
  const GIB = 1024 ** 3;
  const MIB = 1024 ** 2;
  const { host, folder } = await bootFolder(
    { 'welcome.md': '# Welcome\n', 'media/huge.mov': MOV_HEAD },
    { 'media/huge.mov': GIB },
  );
  await expect
    .poll(() => catalogued(host, 'media/huge.mov'), { ...POLL, timeout: 90_000 })
    .toBe(true);

  const later = Buffer.alloc(21 * MIB, 7);
  await writeFile(join(folder, 'media', 'later.zip'), later);
  await expect.poll(() => catalogued(host, 'media/later.zip'), POLL).toBe(true);

  expect(await listedEntries(host)).toEqual(
    expect.arrayContaining(['asset:media/huge.mov', 'asset:media/later.zip']),
  );
  const whole = await served(host, 'media/later.zip');
  expect(whole.status).toBe(200);
  expect(whole.bytes.equals(later)).toBe(true);
  const tail = await fetch(
    `${host.url}/v1/brains/local/assets/download?path=${encodeURIComponent('media/huge.mov')}`,
    {
      headers: { 'openknowledge-connection-type': 'cli', range: `bytes=${GIB - 4}-${GIB - 1}` },
    },
  );
  if (tail.status !== 206) await tail.body?.cancel();
  expect({ status: tail.status, range: tail.headers.get('content-range') }).toEqual({
    status: 206,
    range: `bytes ${GIB - 4}-${GIB - 1}/${GIB}`,
  });
  expect(Buffer.from(await tail.arrayBuffer()).equals(SPARSE_TAIL)).toBe(true);
}, 120_000);

test('opening a text file whose bytes are not text is refused as not text, as on the Node server', async () => {
  const { host, folder } = await bootFolder({
    'welcome.md': '# Welcome\n',
    'latin1.txt': LATIN1,
    'late-invalid.json': LATE_INVALID,
  });
  await expect
    .poll(() => catalogued(host, 'latin1.txt') && catalogued(host, 'late-invalid.json'), POLL)
    .toBe(true);

  await writeFile(join(folder, 'zero-byte.txt'), NUL_TEXT);

  for (const name of ['zero-byte.txt', 'latin1.txt', 'late-invalid.json'])
    expect(parseAuthRejectionWire(await refusalOf(host, name)).kind, name).toBe(
      'document-not-text',
    );
  expect(pageAt(host, storedDocumentPath('zero-byte.txt'))).toBe(false);
  expect(await readFile(join(folder, 'zero-byte.txt'))).toEqual(NUL_TEXT);
  expect(await readFile(join(folder, 'latin1.txt'))).toEqual(LATIN1);
  expect(await readFile(join(folder, 'late-invalid.json'))).toEqual(LATE_INVALID);
});

test('opening a text name the folder holds no file for is refused as deleted, not as not text', async () => {
  const { host, folder } = await bootFolder({ 'welcome.md': '# Welcome\n', 'latin1.txt': LATIN1 });
  await expect.poll(() => catalogued(host, 'latin1.txt'), POLL).toBe(true);

  await rm(join(folder, 'latin1.txt'));
  await expect.poll(() => catalogued(host, 'latin1.txt'), POLL).toBe(false);

  for (const name of ['latin1.txt', 'missing.json'])
    expect(parseAuthRejectionWire(await refusalOf(host, name)).kind, name).toBe('doc-deleted');
});

test('a Markdown file that is not UTF-8, written while the host runs, is listed and announced', async () => {
  const { host, folder } = await bootFolder({
    'welcome.md': '# Welcome\n',
    'sub/existing.md': '# Existing\n',
  });
  const received = await quietFiles(host);

  await writeFile(join(folder, 'sub', 'legacy.md'), LATIN1);

  await expect.poll(() => catalogued(host, 'sub/legacy.md'), POLL).toBe(true);
  await expect
    .poll(() => received, POLL)
    .toEqual(expect.arrayContaining([expect.arrayContaining(['sub'])]));
  expect(await listedEntries(host)).toContain('asset:sub/legacy.md');
  expect(await readFile(join(folder, 'sub', 'legacy.md'))).toEqual(LATIN1);
});

test('a file that was an asset becomes a page once its bytes are UTF-8, and keeps the bytes written', async () => {
  const { host, folder } = await bootFolder({ 'welcome.md': '# Welcome\n', 'legacy.md': LATIN1 });
  await expect.poll(() => catalogued(host, 'legacy.md'), POLL).toBe(true);

  await writeFile(join(folder, 'legacy.md'), '# Legacy\n');

  await expect.poll(() => pageAt(host, storedDocumentPath('legacy.md')), POLL).toBe(true);
  expect(catalogued(host, 'legacy.md')).toBe(false);
  expect(await listedEntries(host)).toContain('document:legacy');
  expect(await readFile(join(folder, 'legacy.md'), 'utf8')).toBe('# Legacy\n');
});

test('a page the brain holds stays a page when its bytes stop being UTF-8, and never becomes an asset', async () => {
  const { host, folder } = await bootFolder({ 'welcome.md': '# Welcome\n', 'page.md': '# Page\n' });
  await host.opening;
  await expect.poll(() => pageAt(host, storedDocumentPath('page.md')), POLL).toBe(true);

  await writeFile(join(folder, 'page.md'), LATIN1);
  await host.localBrain.files.reconcile();
  await host.localBrain.files.reconcile();

  expect(pageAt(host, storedDocumentPath('page.md'))).toBe(true);
  expect(catalogued(host, 'page.md')).toBe(false);
  expect(await listedEntries(host)).not.toContain('asset:page.md');
  expect(await readFile(join(folder, 'page.md'))).toEqual(LATIN1);
});
