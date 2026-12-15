import assert from 'node:assert/strict';
import {
  appendFileSync,
  chmodSync,
  readFileSync,
  renameSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { expect, type TestContext, test } from 'vitest';
import { createTempDirFactory } from '../../../../test-support/temp-dir.test-helper.ts';
import { LocalAssetStore } from './local-asset-store.ts';

const originalBytes = Buffer.from('ordinary sample\n'.repeat(64 * 1024));
const shortenedSize = originalBytes.byteLength / 2;

async function startDownload({ onTestFinished, signal }: TestContext) {
  const contentDir = createTempDirFactory(onTestFinished)('ok-local-download-');
  const fileName = 'sample.txt';
  const path = join(contentDir, fileName);
  writeFileSync(path, originalBytes);
  const store = new LocalAssetStore({ contentDir, uploadStagingDir: contentDir });
  const asset = await store.get(fileName);
  assert(asset.ok);
  const reader = asset.stream.getReader();
  onTestFinished(async () => {
    await Promise.allSettled([reader.cancel()]);
    reader.releaseLock();
  });
  expect(asset.byteLength).toBe(originalBytes.byteLength);
  const first = await reader.read();
  signal.throwIfAborted();
  assert(!first.done);
  expect(first.value.byteLength).toBeGreaterThan(0);
  expect(first.value.byteLength).toBeLessThan(shortenedSize);
  return { path, reader, firstBytes: first.value };
}

async function readRemainingBytes(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): Promise<Buffer> {
  const chunks: Uint8Array[] = [];
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    chunks.push(chunk.value);
  }
  return Buffer.concat(chunks);
}

test('a download delivers only the announced bytes when the file grows', async (context) => {
  const { path, reader, firstBytes } = await startDownload(context);
  appendFileSync(path, 'one more line\n');
  expect(statSync(path).size).toBeGreaterThan(originalBytes.byteLength);

  const bytes = Buffer.concat([firstBytes, await readRemainingBytes(reader)]);
  expect(bytes.byteLength).toBe(originalBytes.byteLength);
  expect(bytes.equals(originalBytes)).toBe(true);
});

test('a download reports an incomplete read when the file ends early', async (context) => {
  const { path, reader } = await startDownload(context);
  truncateSync(path, shortenedSize);
  expect(statSync(path).size).toBe(shortenedSize);

  const remainingByteCount = readRemainingBytes(reader).then((bytes) => bytes.byteLength);
  await expect(remainingByteCount).rejects.toThrow();
});

test('an empty download stays empty when the file grows', async ({ onTestFinished, signal }) => {
  const contentDir = createTempDirFactory(onTestFinished)('ok-empty-download-');
  const path = join(contentDir, 'sample.txt');
  writeFileSync(path, '');
  const store = new LocalAssetStore({ contentDir, uploadStagingDir: contentDir });

  const asset = await store.get('sample.txt');
  assert(asset.ok);
  const reader = asset.stream.getReader();
  onTestFinished(async () => {
    await Promise.allSettled([reader.cancel()]);
    reader.releaseLock();
  });
  expect(asset.byteLength).toBe(0);
  signal.throwIfAborted();
  appendFileSync(path, 'one more line\n');
  expect(statSync(path).size).toBeGreaterThan(0);

  expect((await readRemainingBytes(reader)).byteLength).toBe(0);
});

const renameReplacesOpenFiles = process.platform !== 'win32';

test.runIf(renameReplacesOpenFiles).for([
  { name: 'the whole file', range: undefined },
  { name: 'a range', range: { start: 4096, end: 8191 } },
])(
  'a download of $name keeps reading the announced file after another is saved over it',
  async ({ range }, { onTestFinished }) => {
    const contentDir = createTempDirFactory(onTestFinished)('ok-replaced-download-');
    const path = join(contentDir, 'sample.txt');
    const savedPath = join(contentDir, 'sample.txt.saving');
    const replacementBytes = Buffer.from('replacement text\n'.repeat(128 * 1024));
    writeFileSync(path, originalBytes);
    const store = new LocalAssetStore({ contentDir, uploadStagingDir: contentDir });

    const asset = await store.get('sample.txt', range === undefined ? undefined : { range });
    assert(asset.ok);
    const reader = asset.stream.getReader();
    onTestFinished(async () => {
      await Promise.allSettled([reader.cancel()]);
      reader.releaseLock();
    });
    writeFileSync(savedPath, replacementBytes);
    renameSync(savedPath, path);
    expect(statSync(path).size).toBe(replacementBytes.byteLength);

    expect(asset.byteLength).toBe(originalBytes.byteLength);
    const expectedBytes =
      range === undefined ? originalBytes : originalBytes.subarray(range.start, range.end + 1);
    expect((await readRemainingBytes(reader)).equals(expectedBytes)).toBe(true);
  },
);

const permissionsRefuseReads = process.platform !== 'win32' && process.getuid?.() !== 0;

test.runIf(permissionsRefuseReads).for([
  { name: 'the whole file', range: undefined },
  { name: 'a range', range: { start: 4096, end: 8191 } },
])(
  'a download of $name from a file listed but not readable is announced and fails when its bytes are read',
  async ({ range }, { onTestFinished }) => {
    const contentDir = createTempDirFactory(onTestFinished)('ok-unreadable-download-');
    const path = join(contentDir, 'sample.txt');
    writeFileSync(path, originalBytes);
    chmodSync(path, 0o000);
    expect(statSync(path).isFile()).toBe(true);
    expect(() => readFileSync(path)).toThrow(expect.objectContaining({ code: 'EACCES' }));
    const store = new LocalAssetStore({ contentDir, uploadStagingDir: contentDir });

    const asset = await store.get('sample.txt', range === undefined ? undefined : { range });
    expect(asset).toMatchObject({
      ok: true,
      byteLength: originalBytes.byteLength,
      path: 'sample.txt',
    });
    assert(asset.ok);
    const reader = asset.stream.getReader();
    onTestFinished(async () => {
      await Promise.allSettled([reader.cancel()]);
      reader.releaseLock();
    });

    await expect(readRemainingBytes(reader)).rejects.toMatchObject({ code: 'EACCES' });
  },
);
