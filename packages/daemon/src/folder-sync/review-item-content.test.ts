import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, open, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { buildReviewSnapshot, type ReviewOperation } from '../review-snapshot.ts';
import { ReviewItemReader } from './review-item-content.ts';
import type { FolderSyncSession } from './session.ts';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readFile: vi.fn(actual.readFile), open: vi.fn(actual.open) };
});

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0)) await rm(folder, { recursive: true, force: true });
  vi.clearAllMocks();
});

async function fixture(lane: 'document' | 'asset', name: string) {
  const folder = await mkdtemp(join(tmpdir(), 'ok-review-reader-'));
  folders.push(folder);
  const operation: ReviewOperation = {
    operationId: 'op-1',
    entity: 'local',
    kind: 'create',
    lane,
    itemId: null,
    sourcePath: null,
    destinationPath: name,
    local: { path: name, presence: { kind: 'present', digest: 'a'.repeat(64) } },
    intendedDigest: 'a'.repeat(64),
    expectedCloud: [{ kind: 'absent', path: name }],
    dependsOn: [],
    derived: false,
    outsideBinding: false,
    conflictId: null,
  };
  const snapshot = buildReviewSnapshot({
    reviewId: 'review-1',
    sequence: 1,
    bindingId: 'binding-1',
    safetyGeneration: 1,
    coveragePolicyRevision: 'policy-1',
    rootIdentity: 'root-1',
    operations: [operation],
    stagedChoices: [],
    localEffects: [],
    createdAtMs: 1,
  });
  const reader = new ReviewItemReader({
    boundFolder: folder,
    assertAdmitted: () => {},
    session: {} as FolderSyncSession,
    sources: () => new Map(),
    manualFor: () => null,
  });
  return {
    folder,
    path: join(folder, name),
    read: () => reader.read({ kind: 'operation', value: operation }, snapshot),
  };
}

test('rejects oversized document text before creating a read stream, while reading small text', async () => {
  const large = await fixture('document', 'large.md');
  await writeFile(large.path, 'x'.repeat(2 * 1024 * 1024));
  const handle = await open(large.path, 'r');
  const stream = vi.spyOn(handle, 'createReadStream');
  vi.mocked(open).mockResolvedValueOnce(handle);
  expect((await large.read()).local).toEqual({ kind: 'too-large', byteLength: 2 * 1024 * 1024 });
  expect(stream).not.toHaveBeenCalled();
  expect(readFile).not.toHaveBeenCalled();
  const small = await fixture('document', 'small.md');
  await writeFile(small.path, '# Small\n');
  expect((await small.read()).local).toEqual({ kind: 'document', text: '# Small\n' });
});

test('streams large asset hashes and sniffs the header without reading the whole file at once', async () => {
  const asset = await fixture('asset', 'large.png');
  const bytes = Buffer.concat([
    Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'),
    Buffer.alloc(2 * 1024 * 1024, 7),
  ]);
  await writeFile(asset.path, bytes);
  expect((await asset.read()).local).toEqual({
    kind: 'asset',
    digest: createHash('sha256').update(bytes).digest('hex'),
    byteLength: bytes.byteLength,
    contentType: 'image/png',
  });
  expect(readFile).not.toHaveBeenCalled();
});

test.each(['leaf', 'parent'] as const)(
  'refuses an asset %s swapped to an outside symlink after review without opening bytes',
  async (mode) => {
    const asset = await fixture('asset', mode === 'leaf' ? 'a.png' : 'images/a.png');
    const outside = await mkdtemp(join(tmpdir(), 'ok-review-outside-'));
    folders.push(outside);
    await writeFile(join(outside, 'a.png'), 'outside secret');
    if (mode === 'parent') await mkdir(join(asset.folder, 'images'));
    await writeFile(asset.path, 'reviewed original');
    await unlink(asset.path);
    if (mode === 'parent') await rm(join(asset.folder, 'images'), { recursive: true });
    await symlink(
      mode === 'leaf' ? join(outside, 'a.png') : outside,
      mode === 'leaf' ? asset.path : join(asset.folder, 'images'),
    );
    vi.mocked(open).mockClear();
    expect((await asset.read()).local).toMatchObject({ kind: 'unavailable' });
    expect(open).not.toHaveBeenCalled();
    expect(readFile).not.toHaveBeenCalled();
  },
);
