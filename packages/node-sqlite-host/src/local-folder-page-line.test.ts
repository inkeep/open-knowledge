import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HocuspocusProvider } from '@hocuspocus/provider';
import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core';
import type { FileEntry } from '@inkeep/openknowledge-core/schemas/api';
import { LOCAL_HOST_SANDBOX_MARKER } from '@inkeep/openknowledge-core/server';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import { afterEach, describe, expect, test } from 'vitest';
import * as Y from 'yjs';
import { docNameOf, fetchBrainListing } from './files-listing.test-helper.ts';
import { type LocalFolderHost, startLocalFolderHost } from './local-folder.ts';

const KIB = 1024;
const POLL = { timeout: 20_000, interval: 50 };
const PAGE_OPEN_REFUSAL = 'document-open-too-large';

interface PageHost {
  readonly url: string;
  readonly opening: Promise<void> | undefined;
  readonly hocuspocus: LocalFolderHost['runtime']['hocuspocus'];
  settled(): Promise<void>;
  reconcile(): Promise<void>;
  close(): Promise<void>;
}

type BootPageHost = (folder: string, root: string) => Promise<PageHost>;

interface FilesBroadcast {
  readonly dirs?: readonly string[];
}

interface OpenedPage {
  readonly document: Y.Doc;
  readonly refusals: string[];
  readonly synced: Promise<void>;
}

const bootFolderHost: BootPageHost = async (folder, root) => {
  const host = await startLocalFolderHost({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    contentDir: folder,
    stateRoot: join(root, 'state'),
    authorityRegistryPath: join(root, 'authority', 'registry.sqlite'),
    skillsHome: join(root, 'home'),
    backgroundWorkGraceMs: 0,
  });
  return {
    url: host.url,
    opening: host.opening,
    hocuspocus: host.runtime.hocuspocus,
    settled: () => expect.poll(() => searchReady(host.url), POLL).toBe(true),
    reconcile: async () => {
      await host.localBrain.files.reconcile();
    },
    close: () => host.close(),
  };
};

const roots: string[] = [];
const hosts: PageHost[] = [];
const providers: HocuspocusProvider[] = [];
const listingReads: Promise<void>[] = [];

afterEach(async () => {
  for (const provider of providers.splice(0)) provider.destroy();
  await Promise.all(listingReads.splice(0));
  for (const host of hosts.splice(0)) await host.close().catch(() => undefined);
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

function markdownOfBytes(byteLength: number, title: string): string {
  const head = `# ${title}\n\n`;
  return `${head}${'a'.repeat(byteLength - head.length)}`;
}

async function bootFolder(files: Record<string, string>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'ok-page-line-')));
  roots.push(root);
  await writeFile(join(root, LOCAL_HOST_SANDBOX_MARKER), '');
  const folder = join(root, 'notes');
  await mkdir(join(folder, '.openknowledge'), { recursive: true });
  await writeFile(join(folder, '.openknowledge', 'config.yml'), '');
  for (const [path, content] of Object.entries(files)) {
    await mkdir(join(folder, path, '..'), { recursive: true });
    await writeFile(join(folder, path), content);
  }
  const host = await bootFolderHost(folder, root);
  hosts.push(host);
  return { host, folder };
}

function collabUrl(host: PageHost): string {
  return `${host.url.replace('http:', 'ws:')}/collab`;
}

function openPage(host: PageHost, name: string): OpenedPage {
  const document = new Y.Doc();
  const refusals: string[] = [];
  const { promise: synced, resolve: resolveSynced } = Promise.withResolvers<void>();
  const provider = new HocuspocusProvider({
    url: collabUrl(host),
    name,
    document,
    token: JSON.stringify({ understandsPageOpenLimit: true, clientConnectionType: 'browser' }),
    onSynced: () => resolveSynced(),
    onAuthenticationFailed: ({ reason }) => {
      refusals.push(reason);
    },
  });
  providers.push(provider);
  return { document, refusals, synced };
}

function listenForFiles(
  host: PageHost,
  onFiles: () => void = () => undefined,
): Promise<FilesBroadcast[]> {
  const received: FilesBroadcast[] = [];
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('__system__ did not sync')), 10_000);
    const provider = new HocuspocusProvider({
      token: JSON.stringify({ clientConnectionType: 'browser' }),
      url: collabUrl(host),
      name: '__system__',
      document: new Y.Doc(),
      onStateless: ({ payload }) => {
        const message = JSON.parse(payload) as { ch?: string; dirs?: string[] };
        if (message.ch !== 'files') return;
        received.push(message.dirs ? { dirs: message.dirs } : {});
        onFiles();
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

function scopedTo(dir: string) {
  return expect.arrayContaining([expect.objectContaining({ dirs: expect.arrayContaining([dir]) })]);
}

async function listedPage(host: PageHost, docName: string): Promise<FileEntry | undefined> {
  const { items } = await fetchBrainListing(host.url, { recursive: true });
  return items.find((item) => docNameOf(item) === docName);
}

async function listedSize(host: PageHost, docName: string): Promise<number | null> {
  const page = await listedPage(host, docName);
  return page?.kind === 'document' ? page.size : null;
}

async function searchReady(url: string): Promise<boolean> {
  const response = await fetch(`${url}/v1/brains/local/search`, {
    method: 'QUERY',
    headers: { 'content-type': 'application/json', 'openknowledge-connection-type': 'cli' },
    body: JSON.stringify({ query: 'page' }),
  });
  if (response.status === 503) {
    expect(await response.json()).toMatchObject({ code: 'DERIVED_INDEX_BUILDING' });
    return false;
  }
  expect(response.status, await response.clone().text()).toBe(200);
  return true;
}

function sizesListedOnFiles(host: PageHost, docName: string) {
  const sizes: (number | null | 'unread')[] = [];
  const files = listenForFiles(host, () => {
    listingReads.push(
      listedSize(host, docName).then(
        (size) => {
          sizes.push(size);
        },
        () => {
          sizes.push('unread');
        },
      ),
    );
  });
  return { sizes, files };
}

test('a page of exactly 512 KiB, a small page and a 600 KiB JSON file still open for editing on the folder host', async () => {
  const json = JSON.stringify({ text: 'j'.repeat(600 * KIB) });
  const { host } = await bootFolder({
    'exact.md': markdownOfBytes(DOCUMENT_OPEN_BYTE_LIMIT, 'Exact'),
    'small.md': '# Small\n',
    'data.json': json,
  });

  const exact = await host.hocuspocus.openDirectConnection('exact');
  const small = await host.hocuspocus.openDirectConnection('small');
  const data = await host.hocuspocus.openDirectConnection('data.json');

  expect(exact.document?.getText('source').length).toBe(DOCUMENT_OPEN_BYTE_LIMIT);
  expect(small.document?.getText('source').toString()).toBe('# Small\n');
  expect(data.document?.getText('source').toString()).toBe(json);
  await Promise.all([exact.disconnect(), small.disconnect(), data.disconnect()]);
});

test('the folder host reports the editing line in its server info', async () => {
  const { host } = await bootFolder({ 'small.md': '# Small\n' });

  const info = (await (
    await fetch(`${host.url}/api/server-info`, {
      headers: { 'openknowledge-connection-type': 'cli' },
    })
  ).json()) as {
    documentCreation?: { editorOpenByteLimit?: number | null };
  };

  expect(info.documentCreation?.editorOpenByteLimit).toBe(DOCUMENT_OPEN_BYTE_LIMIT);
});

describe('on the folder host, a page crossing the 512 KiB editing line', () => {
  test('a collaborative open of a page over the line is refused with the page-open reason, and the listing keeps its size', async () => {
    const { host } = await bootFolder({
      'over.md': markdownOfBytes(DOCUMENT_OPEN_BYTE_LIMIT + 1, 'Over'),
    });

    await expect(host.hocuspocus.openDirectConnection('over')).rejects.toMatchObject({
      reason: PAGE_OPEN_REFUSAL,
    });
    expect(host.hocuspocus.documents.has('over')).toBe(false);
    expect(await listedSize(host, 'over')).toBe(DOCUMENT_OPEN_BYTE_LIMIT + 1);
  });

  test('a page over the line written while the folder host runs is listed with its stored size and time', async () => {
    const { host, folder } = await bootFolder({ 'small.md': '# Small\n' });
    await host.opening;
    const before = Date.now();
    const markdown = markdownOfBytes(600 * KIB, 'Later');

    await writeFile(join(folder, 'later.md'), markdown);
    await host.reconcile();

    await expect
      .poll(() => listedPage(host, 'later'), POLL)
      .toMatchObject({ kind: 'document', size: Buffer.byteLength(markdown) });
    const later = await listedPage(host, 'later');
    expect(Date.parse(later?.updatedAt ?? '')).toBeGreaterThanOrEqual(before - 1000);
  });

  test('a page trimmed below the line on disk is announced by a files signal on which the listing shows its new size, and then opens for editing', async () => {
    const { host, folder } = await bootFolder({
      'sub/trimmed.md': markdownOfBytes(600 * KIB, 'Trimmed'),
    });
    await expect(host.hocuspocus.openDirectConnection('sub/trimmed')).rejects.toMatchObject({
      reason: PAGE_OPEN_REFUSAL,
    });
    await host.settled();
    const trimmed = '# Trimmed, now small\n';
    const { sizes, files } = sizesListedOnFiles(host, 'sub/trimmed');
    const received = await files;

    await writeFile(join(folder, 'sub', 'trimmed.md'), trimmed);

    await expect.poll(() => received, POLL).toEqual(scopedTo('sub'));
    await expect.poll(() => sizes, POLL).toContain(Buffer.byteLength(trimmed));
    const reopened = await host.hocuspocus.openDirectConnection('sub/trimmed');
    expect(reopened.document?.getText('source').toString()).toBe(trimmed);
    await reopened.disconnect();
  });

  test('a page grown past the line on disk while open signals files, closes the open page and refuses the next open', async () => {
    const { host, folder } = await bootFolder({ 'sub/growing.md': '# Growing\n\nSmall.\n' });
    const page = openPage(host, 'sub/growing');
    await page.synced;
    await host.settled();
    const { sizes, files } = sizesListedOnFiles(host, 'sub/growing');
    const received = await files;

    await writeFile(join(folder, 'sub', 'growing.md'), markdownOfBytes(600 * KIB, 'Growing'));

    await expect.poll(() => received, POLL).toEqual(scopedTo('sub'));
    await expect.poll(() => sizes, POLL).toContain(600 * KIB);
    await expect.poll(() => host.hocuspocus.documents.has('sub/growing'), POLL).toBe(false);
    const reopened = openPage(host, 'sub/growing');
    await expect.poll(() => reopened.refusals, POLL).toContain(PAGE_OPEN_REFUSAL);
  });

  test('a live edit that takes an open page past the line is saved along with a second editor edit, then the page closes and refuses the next open', async () => {
    const { host, folder } = await bootFolder({
      'sub/pasted.md': markdownOfBytes(510 * KIB, 'Pasted'),
    });
    await host.opening;
    const pasting = openPage(host, 'sub/pasted');
    const beside = openPage(host, 'sub/pasted');
    await Promise.all([pasting.synced, beside.synced]);
    const file = join(folder, 'sub', 'pasted.md');
    const pasted = 'p'.repeat(20 * KIB);

    const pastingSource = pasting.document.getText('source');
    pastingSource.insert(pastingSource.length, `\n\n${pasted}\n`);
    const besideSource = beside.document.getText('source');
    besideSource.insert(besideSource.length, '\n\nBeside, sent before the close.\n');

    await expect.poll(() => host.hocuspocus.documents.has('sub/pasted'), POLL).toBe(false);
    const reopened = openPage(host, 'sub/pasted');
    await expect.poll(() => reopened.refusals, POLL).toContain(PAGE_OPEN_REFUSAL);
    await expect
      .poll(async () => {
        const saved = await readFile(file, 'utf8');
        return saved.includes(pasted) && saved.includes('Beside, sent before the close.');
      }, POLL)
      .toBe(true);
    expect(Buffer.byteLength(await readFile(file, 'utf8'))).toBeGreaterThan(
      DOCUMENT_OPEN_BYTE_LIMIT,
    );
  });
});
