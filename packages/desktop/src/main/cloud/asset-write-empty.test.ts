import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CLOUD_UPLOAD_LIMITS } from '@inkeep/openknowledge-core/uploads';
import type { AssetWriteRoot } from '@inkeep/openknowledge-daemon/bindings';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { createAssetPublisher } from './asset-publish.ts';
import { type AssetWriteHandoff, createAssetWriter } from './asset-write.ts';

const log = vi.hoisted(() => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }));
vi.mock('../desktop-logger.ts', () => ({ getLogger: () => log }));

const BRAIN = 'https://cloud.example/projects/11111111-1111-4111-8111-111111111111';
const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

let root: string;
let folder: string;
let destination: AssetWriteRoot;
let dropped: string;
let handoffs: AssetWriteHandoff[];

function writer() {
  return createAssetWriter({
    writeRoot: () => destination,
    isBound: () => destination.kind === 'folder',
    rememberAttachmentFolder: () => './',
    publisher: createAssetPublisher(),
    onWritten: (handoff) => handoffs.push(handoff),
    now: () => new Date('2026-10-09T12:34:56Z'),
  });
}

function dropEmpty(name: string) {
  const path = join(dropped, name);
  writeFileSync(path, new Uint8Array(0));
  return {
    kind: 'asset-write',
    name,
    source: { kind: 'path', path },
    target: {
      projectUrl: BRAIN,
      uploadLimits: CLOUD_UPLOAD_LIMITS,
      parentDocName: 'notes/page',
      linksPage: true,
    },
  };
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'ok-asset-write-empty-')));
  folder = join(root, 'bound');
  dropped = join(root, 'desktop');
  mkdirSync(join(folder, 'notes'), { recursive: true });
  mkdirSync(dropped);
  handoffs = [];
  destination = { kind: 'folder', folder, projectDir: folder };
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

test('two dropped empty .bin files land beside the page as two zero-byte files and are each handed to the daemon', async () => {
  await expect(writer().write(BRAIN, dropEmpty('empty.bin'))).resolves.toEqual({
    ok: true,
    path: 'notes/empty.bin',
    deduped: false,
  });
  await expect(writer().write(BRAIN, dropEmpty('other.bin'))).resolves.toEqual({
    ok: true,
    path: 'notes/other.bin',
    deduped: false,
  });

  expect(statSync(join(folder, 'notes', 'empty.bin')).size).toBe(0);
  expect(statSync(join(folder, 'notes', 'other.bin')).ino).not.toBe(
    statSync(join(folder, 'notes', 'empty.bin')).ino,
  );
  expect(handoffs.map(({ relPath, sha256, size }) => ({ relPath, sha256, size }))).toEqual([
    { relPath: 'notes/empty.bin', sha256: EMPTY_SHA256, size: 0 },
    { relPath: 'notes/other.bin', sha256: EMPTY_SHA256, size: 0 },
  ]);
});

test('a pasted empty .bin arriving as bytes lands as a zero-byte file and is handed to the daemon', async () => {
  await expect(
    writer().write(BRAIN, {
      kind: 'asset-write',
      name: 'pasted.bin',
      source: { kind: 'bytes', bytes: new Uint8Array(0) },
      target: {
        projectUrl: BRAIN,
        uploadLimits: CLOUD_UPLOAD_LIMITS,
        parentDocName: 'notes/page',
        linksPage: true,
      },
    }),
  ).resolves.toEqual({ ok: true, path: 'notes/pasted.bin', deduped: false });

  expect(statSync(join(folder, 'notes', 'pasted.bin')).size).toBe(0);
  expect(handoffs.map(({ relPath, sha256, size }) => ({ relPath, sha256, size }))).toEqual([
    { relPath: 'notes/pasted.bin', sha256: EMPTY_SHA256, size: 0 },
  ]);
});

test('an empty file dropped into a brain with no bound folder lands in its staging folder and is handed over as staged', async () => {
  const staging = join(root, 'staging');
  mkdirSync(staging);
  destination = { kind: 'staging', folder: staging, projectDir: staging };

  await expect(writer().write(BRAIN, dropEmpty('empty.bin'))).resolves.toEqual({
    ok: true,
    path: 'notes/empty.bin',
    deduped: false,
  });

  expect(statSync(join(staging, 'notes', 'empty.bin')).size).toBe(0);
  expect(
    handoffs.map(({ root, relPath, sha256, size }) => ({ root, relPath, sha256, size })),
  ).toEqual([
    {
      root: { kind: 'staging', folder: staging },
      relPath: 'notes/empty.bin',
      sha256: EMPTY_SHA256,
      size: 0,
    },
  ]);
});

test('a dropped empty file of a type with no listed kind lands as a zero-byte file under its own name', async () => {
  await expect(writer().write(BRAIN, dropEmpty('__init__.pyc'))).resolves.toEqual({
    ok: true,
    path: 'notes/__init__.pyc',
    deduped: false,
  });
  expect(statSync(join(folder, 'notes', '__init__.pyc')).size).toBe(0);
  expect(handoffs.map(({ relPath, size }) => ({ relPath, size }))).toEqual([
    { relPath: 'notes/__init__.pyc', size: 0 },
  ]);
});

test.each(['empty.md', 'empty.txt', '__init__.py'])(
  'a dropped empty %s lands as a zero-byte file for folder sync to make the document',
  async (name) => {
    await expect(writer().write(BRAIN, dropEmpty(name))).resolves.toEqual({
      ok: true,
      path: `notes/${name}`,
      deduped: false,
      page: true,
    });
    expect(statSync(join(folder, 'notes', name)).size).toBe(0);
    expect(handoffs).toEqual([]);
  },
);

test.each(['empty.md', 'empty.txt'])(
  'an empty %s dropped into a brain with no bound folder is refused and nothing is staged',
  async (name) => {
    const staging = join(root, 'staging');
    mkdirSync(staging);
    destination = { kind: 'staging', folder: staging, projectDir: staging };

    await expect(writer().write(BRAIN, dropEmpty(name))).resolves.toEqual({
      ok: false,
      reason: 'not-bound',
    });
    expect(readdirSync(staging)).toEqual([]);
    expect(handoffs).toEqual([]);
  },
);
