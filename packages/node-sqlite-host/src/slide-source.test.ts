import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32 } from 'node:zlib';
import { DocumentSchema } from '@inkeep/openknowledge-core';
import { BRAIN_ID_HEADER } from '@inkeep/openknowledge-core/public-api';
import { DEFAULT_DIAGNOSTICS_RECORD } from '@inkeep/openknowledge-core/settings';
import {
  SLIDE_ASSET_LIMITS,
  SLIDE_ASSET_TAG_HEADER,
  SlideSourceSnapshotSchema,
} from '@inkeep/openknowledge-core/slides-preview';
import type { Principal } from '@inkeep/openknowledge-server';
import { afterEach, expect, test } from 'vitest';
import { bootNodeBrain, type NodeBrain } from './boot.ts';
import { type FolderHostSandbox, makeFolderHostSandbox } from './folder-host-rig.test-helper.ts';
import { writeDocumentAt } from './write-document.test-helper.ts';

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const OTHER_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mNk+M9QzwAEjDAGNzYAAO8kBf6l1C4UAAAAAElFTkSuQmCC',
  'base64',
);
const AVIF = Buffer.concat([
  Buffer.from([0x00, 0x00, 0x00, 0x18]),
  Buffer.from('ftypavif'),
  Buffer.alloc(4),
  Buffer.from('mif1'),
  Buffer.alloc(64, 7),
]);
const DECK = [
  '---',
  'slides: true',
  '---',
  '',
  '# Welcome',
  '',
  '![Logo](./images/logo.png)',
  '',
  '---',
  '',
  '# Again',
  '',
  '![Logo again](images/logo.png)',
  '',
].join('\n');
const SETTLE_MS = 15_000;
const deckWith = (body: string) => `---\nslides: true\n---\n\n${body}\n`;
const TEXT_DECK = deckWith('# Only words\n\n---\n\n# Still words');

const sandboxes: FolderHostSandbox[] = [];
const brains: NodeBrain[] = [];
const directories: string[] = [];

afterEach(async () => {
  for (const sandbox of sandboxes.splice(0)) await sandbox.close();
  for (const brain of brains.splice(0)) await brain.close();
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

type SlideSnapshot = ReturnType<typeof SlideSourceSnapshotSchema.parse>;

interface SlideRead {
  readonly status: number;
  readonly etag: string | null;
  readonly body: unknown;
}

async function readSlides(
  origin: string,
  brainId: string,
  documentPath: string,
  headers: Readonly<Record<string, string>> = {},
  signal: AbortSignal = AbortSignal.timeout(SETTLE_MS),
): Promise<SlideRead> {
  const caller = { 'openknowledge-connection-type': 'cli', [BRAIN_ID_HEADER]: brainId };
  const documents = `${origin}/v1/brains/${brainId}/documents`;
  const lookup = await fetch(`${documents}/lookup?path=${encodeURIComponent(documentPath)}`, {
    headers: caller,
    signal,
  });
  const { id } = DocumentSchema.parse(await lookup.json());
  return readSlidesOf(`${documents}/${id}/slide-source`, { ...caller, ...headers }, signal);
}

async function readSlidesOf(
  url: string,
  headers: Readonly<Record<string, string>>,
  signal: AbortSignal = AbortSignal.timeout(SETTLE_MS),
): Promise<SlideRead> {
  const response = await fetch(url, { headers, signal });
  const text = await response.text();
  return {
    status: response.status,
    etag: response.headers.get('etag'),
    body:
      text === ''
        ? null
        : response.headers.get('content-type')?.includes('json')
          ? JSON.parse(text)
          : text,
  };
}

interface FolderBrain {
  readonly sandbox: FolderHostSandbox;
  readonly url: string;
  readonly brainId: string;
}

async function folderBrain(
  files: Readonly<Record<string, string | Uint8Array>>,
): Promise<FolderBrain> {
  const sandbox = await makeFolderHostSandbox({}, 'ok-slide-source-');
  sandboxes.push(sandbox);
  for (const [path, bytes] of Object.entries(files)) {
    const target = join(sandbox.folder, path);
    await mkdir(join(target, '..'), { recursive: true });
    await writeFile(target, bytes);
  }
  const host = await sandbox.start();
  await host.opening;
  const config = await fetch(`${host.url}/v1/brains/local/bootstrap`, {
    headers: { 'openknowledge-connection-type': 'cli' },
  });
  expect(config.status).toBe(200);
  const { projectId: brainId } = (await config.json()) as { projectId: string };
  return { sandbox, url: host.url, brainId };
}

test('a folder brain answers its deck and every referenced image to a caller with no Cloud account', async () => {
  const { url, brainId } = await folderBrain({ 'deck.md': DECK, 'images/logo.png': PNG });

  const read = await readSlides(url, brainId, 'deck.md');

  expect(read.status).toBe(200);
  const snapshot = SlideSourceSnapshotSchema.parse(read.body);
  expect(snapshot.source).toMatchObject({ projectId: brainId, name: 'deck.md', content: DECK });
  expect(snapshot.source.assets).toHaveLength(1);
  expect(snapshot.source.assets[0]).toMatchObject({
    mediaType: 'image/png',
    references: ['./images/logo.png', 'images/logo.png'],
  });
  expect(Buffer.from(snapshot.source.assets[0]?.base64 ?? '', 'base64')).toEqual(PNG);
  expect(read.etag).toMatch(/^"[a-f0-9]{64}"$/);
});

test('a folder brain answers a deck that references an AVIF image with the image as an AVIF asset', async () => {
  const deck = deckWith('![Photo](./images/photo.avif)');
  const { url, brainId } = await folderBrain({ 'photo.md': deck, 'images/photo.avif': AVIF });

  const read = await readSlides(url, brainId, 'photo.md');

  expect({ status: read.status, body: read.body }).toMatchObject({ status: 200 });
  const snapshot = SlideSourceSnapshotSchema.parse(read.body);
  expect(snapshot.source.assets).toHaveLength(1);
  expect(snapshot.source.assets[0]).toMatchObject({
    mediaType: 'image/avif',
    path: expect.stringMatching(/\.avif$/),
    references: ['./images/photo.avif'],
  });
  expect(Buffer.from(snapshot.source.assets[0]?.base64 ?? '', 'base64')).toEqual(AVIF);
});

async function settledSlides(
  origin: string,
  brainId: string,
  documentPath: string,
  settled: (snapshot: SlideSnapshot) => boolean,
): Promise<{ readonly read: SlideRead; readonly snapshot: SlideSnapshot }> {
  let last: SlideRead | undefined;
  await expect
    .poll(
      async ({ signal }) => {
        last = await readSlides(origin, brainId, documentPath, {}, signal);
        if (last.status !== 200) return false;
        return settled(SlideSourceSnapshotSchema.parse(last.body));
      },
      { timeout: SETTLE_MS, interval: 100 },
    )
    .toBe(true);
  if (last === undefined) throw new Error('No slide source read was made');
  return { read: last, snapshot: SlideSourceSnapshotSchema.parse(last.body) };
}

test('a held validator answers not-modified until the deck text or an image changes', async () => {
  const { sandbox, url, brainId } = await folderBrain({ 'deck.md': DECK, 'images/logo.png': PNG });
  const first = await readSlides(url, brainId, 'deck.md');
  const firstSnapshot = SlideSourceSnapshotSchema.parse(first.body);
  if (first.etag === null) throw new Error('The first read carried no ETag');

  const unchanged = await readSlides(url, brainId, 'deck.md', { 'if-none-match': first.etag });
  expect(unchanged).toEqual({ status: 304, etag: first.etag, body: null });

  const edited = `${DECK}\n---\n\n# Added later\n`;
  await writeFile(join(sandbox.folder, 'deck.md'), edited);
  const afterEdit = await settledSlides(
    url,
    brainId,
    'deck.md',
    (snapshot) => snapshot.source.content === edited,
  );
  expect([afterEdit.snapshot.source.epoch, afterEdit.snapshot.source.seq]).not.toEqual([
    firstSnapshot.source.epoch,
    firstSnapshot.source.seq,
  ]);
  expect(afterEdit.read.etag).not.toBe(first.etag);
  expect(afterEdit.snapshot.assetTag).toBe(firstSnapshot.assetTag);

  const reused = await readSlides(url, brainId, 'deck.md', {
    [SLIDE_ASSET_TAG_HEADER]: firstSnapshot.assetTag ?? '',
  });
  expect(SlideSourceSnapshotSchema.parse(reused.body)).toMatchObject({
    assetsReused: true,
    source: { assets: [] },
  });

  await writeFile(join(sandbox.folder, 'images', 'logo.png'), OTHER_PNG);
  const afterImage = await settledSlides(url, brainId, 'deck.md', (snapshot) =>
    Buffer.from(snapshot.source.assets[0]?.base64 ?? '', 'base64').equals(OTHER_PNG),
  );
  expect(afterImage.snapshot.assetTag).not.toBe(firstSnapshot.assetTag);
  expect(afterImage.read.etag).not.toBe(afterEdit.read.etag);
});

function pngOfLength(length: number): Buffer {
  const end = PNG.subarray(PNG.length - 12);
  const type = Buffer.from('prVt');
  const data = Buffer.alloc(length - PNG.length - 12, 7);
  const size = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(Buffer.concat([type, data])));
  return Buffer.concat([PNG.subarray(0, PNG.length - 12), size, type, data, checksum, end]);
}

test('a deck whose images are missing, outside the brain, unsupported, too large or too many is refused with the diagnostic Cloud gives, marked as one an image change can clear only when the image is missing or too large', async () => {
  const oversized = pngOfLength(SLIDE_ASSET_LIMITS.bytes + 1);
  expect(oversized.length).toBe(SLIDE_ASSET_LIMITS.bytes + 1);
  const { url, brainId } = await folderBrain({
    'images/diagram.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
    'images/oversized.png': oversized,
    'missing.md': deckWith('![Gone](./images/gone.png)'),
    'outside.md': deckWith('![Outside](../outside.png)'),
    'vector.md': deckWith('![Vector](./images/diagram.svg)'),
    'oversized.md': deckWith('![Oversized](./images/oversized.png)'),
    'crowded.md': deckWith(
      Array.from({ length: 33 }, (_, index) => `![${index}](./images/${index}.png)`).join('\n\n'),
    ),
  });

  for (const [documentPath, diagnostic] of [
    ['missing.md', { code: 'asset', clearedBy: 'image' }],
    ['outside.md', { code: 'asset' }],
    ['vector.md', { code: 'asset' }],
    ['oversized.md', { code: 'limit', clearedBy: 'image' }],
    ['crowded.md', { code: 'limit' }],
  ] as const) {
    const read = await readSlides(url, brainId, documentPath);
    expect({ documentPath, status: read.status, body: read.body }).toEqual({
      documentPath,
      status: 400,
      body: expect.objectContaining({
        code: 'SLIDE_SOURCE_REFUSED',
        data: { diagnostic },
      }),
    });
  }
});

test('an unknown document is not found', async () => {
  const { url, brainId } = await folderBrain({ 'deck.md': TEXT_DECK });
  expect((await readSlides(url, brainId, 'deck.md')).status).toBe(200);

  const missing = await readSlidesOf(
    `${url}/v1/brains/${brainId}/documents/no-such-document/slide-source`,
    { 'openknowledge-connection-type': 'cli', [BRAIN_ID_HEADER]: brainId },
  );
  expect(missing).toMatchObject({
    status: 404,
    body: { code: 'NOT_FOUND', data: { resource: 'document' } },
  });
});

test('a browser page from another origin cannot read a deck', async () => {
  const { url, brainId } = await folderBrain({ 'deck.md': TEXT_DECK });
  expect((await readSlides(url, brainId, 'deck.md')).status).toBe(200);

  expect(
    await readSlides(url, brainId, 'deck.md', { origin: 'https://elsewhere.example' }),
  ).toMatchObject({ status: 403, etag: null, body: { code: 'INVALID_ORIGIN' } });
});

const person: Principal = {
  id: 'principal-slide-source-test',
  displayName: 'Robin Slides',
  displayEmail: 'robin@example.test',
  display_name: 'Robin Slides',
  display_email: 'robin@example.test',
  source: 'synthesized',
  createdAt: '2026-01-01T00:00:00.000Z',
};
const sqliteBrainId = '72345678-1234-4234-8234-123456789012';

async function sqliteBrain(): Promise<NodeBrain> {
  const directory = await mkdtemp(join(tmpdir(), 'ok-slide-source-sqlite-'));
  directories.push(directory);
  const brain = await bootNodeBrain({
    diagnosticsRecord: DEFAULT_DIAGNOSTICS_RECORD,
    databasePath: join(directory, 'brain.sqlite'),
    brainId: sqliteBrainId,
    localPrincipal: person,
  });
  brains.push(brain);
  return brain;
}

async function writeDeck(brain: NodeBrain, path: string, content: string): Promise<void> {
  const response = await writeDocumentAt(
    `${brain.url}/v1/brains/${sqliteBrainId}`,
    path,
    { content, mode: 'replace' },
    { headers: { origin: brain.url } },
  );
  expect(response.status, await response.text()).toBe(200);
}

test('a SQLite brain answers the deck it stores, and refuses an image it cannot hold', async () => {
  const brain = await sqliteBrain();
  const deck = deckWith('# Stored in SQLite\n\n---\n\n# Second slide');
  await writeDeck(brain, 'talk.md', deck);

  const { snapshot } = await settledSlides(
    brain.url,
    sqliteBrainId,
    'talk.md',
    (candidate) => candidate.source.content === deck,
  );
  expect(snapshot.source).toMatchObject({ projectId: sqliteBrainId, name: 'talk.md', assets: [] });

  await writeDeck(brain, 'pictured.md', deckWith('![Logo](./logo.png)'));
  await expect
    .poll(async () => (await readSlides(brain.url, sqliteBrainId, 'pictured.md')).body, {
      timeout: SETTLE_MS,
      interval: 100,
    })
    .toMatchObject({ data: { diagnostic: { code: 'asset' } } });
});
