import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { normalizeFsPath } from './fs-traced.ts';
import { getLogger } from './logger.ts';
import { mintTempUploadPath, stagedCleanupReporter, unlinkStagedQuiet } from './upload-staging.ts';
import { cleanupOrphanUploadTempfiles, HashingPassThrough } from './upload-streaming.ts';

class CollectingSink extends Writable {
  readonly chunks: Buffer[] = [];
  _write(chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error) => void) {
    this.chunks.push(chunk);
    cb();
  }
}

describe('HashingPassThrough', () => {
  async function streamToDigest(chunks: Buffer[]): Promise<{ sha: string; collected: Buffer }> {
    const hasher = new HashingPassThrough();
    const sink = new CollectingSink();
    await pipeline(Readable.from(chunks), hasher, sink);
    return {
      sha: hasher.digest(),
      collected: Buffer.concat(sink.chunks),
    };
  }

  function referenceSha(chunks: Buffer[]): string {
    const h = createHash('sha256');
    for (const c of chunks) h.update(c);
    return h.digest('hex');
  }

  test('digest matches reference for 0-byte stream', async () => {
    const { sha } = await streamToDigest([]);
    expect(sha).toBe(referenceSha([]));
  });

  test('digest matches reference for 1-byte stream', async () => {
    const chunks = [Buffer.from([0x61])];
    const { sha } = await streamToDigest(chunks);
    expect(sha).toBe(referenceSha(chunks));
  });

  test('digest matches reference for 1 KB deterministic buffer', async () => {
    const chunks = [Buffer.alloc(1024, 0xab)];
    const { sha } = await streamToDigest(chunks);
    expect(sha).toBe(referenceSha(chunks));
  });

  test('digest matches reference for 10 MB random buffer', async () => {
    const chunks = [randomBytes(10 * 1024 * 1024)];
    const { sha } = await streamToDigest(chunks);
    expect(sha).toBe(referenceSha(chunks));
  });

  test('digest matches reference across many small chunks', async () => {
    const chunks = Array.from({ length: 1000 }, () => randomBytes(4096));
    const { sha } = await streamToDigest(chunks);
    expect(sha).toBe(referenceSha(chunks));
  });

  test('digest() throws on second call (one-shot)', async () => {
    const hasher = new HashingPassThrough();
    const sink = new CollectingSink();
    await pipeline(Readable.from([Buffer.from('abc')]), hasher, sink);
    expect(hasher.digest()).toBe(referenceSha([Buffer.from('abc')]));
    expect(() => hasher.digest()).toThrow('digest() already called');
  });

  test('pass-through semantics: bytes downstream equal bytes upstream', async () => {
    const input = Buffer.from('the quick brown fox');
    const { collected } = await streamToDigest([input]);
    expect(collected.equals(input)).toBe(true);
  });
});

describe('mintTempUploadPath', () => {
  let tmpBase: string;
  let uploadStagingDir: string;

  beforeEach(async () => {
    tmpBase = await mkdtemp(join(tmpdir(), 'upload-streaming-'));
    uploadStagingDir = join(tmpBase, 'local', 'tmp');
  });

  afterEach(() => {
    rmSync(tmpBase, { recursive: true, force: true });
  });

  test('mintTempUploadPath lazily creates the tmp dir', () => {
    expect(existsSync(uploadStagingDir)).toBe(false);
    const p = mintTempUploadPath(uploadStagingDir);
    expect(existsSync(uploadStagingDir)).toBe(true);
    expect(dirname(p)).toBe(uploadStagingDir);
  });

  test('mintTempUploadPath returns unique paths across calls', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 50; i++) {
      seen.add(mintTempUploadPath(uploadStagingDir));
    }
    expect(seen.size).toBe(50);
  });

  test('minted paths are prefixed with upload-', () => {
    const p = mintTempUploadPath(uploadStagingDir);
    expect(basename(p)).toMatch(/^upload-/);
  });
});

describe('cleanupOrphanUploadTempfiles', () => {
  let tmpBase: string;
  let uploadStagingDir: string;

  beforeEach(async () => {
    tmpBase = await mkdtemp(join(tmpdir(), 'orphan-sweep-'));
    uploadStagingDir = join(tmpBase, 'local', 'tmp');
  });

  afterEach(() => {
    rmSync(tmpBase, { recursive: true, force: true });
  });

  test('missing tmp dir: returns zero-result, does not throw', () => {
    const result = cleanupOrphanUploadTempfiles(uploadStagingDir);
    expect(result).toEqual({ scanned: 0, deleted: 0, errors: 0 });
  });

  test('sweeps upload-* files older than 24h threshold', () => {
    mkdirSync(uploadStagingDir, { recursive: true });
    const stale = join(uploadStagingDir, 'upload-stale-uuid');
    const fresh = join(uploadStagingDir, 'upload-fresh-uuid');
    writeFileSync(stale, 'stale');
    writeFileSync(fresh, 'fresh');

    const stalePast = (Date.now() - 25 * 60 * 60 * 1000) / 1000;
    utimesSync(stale, stalePast, stalePast);

    const result = cleanupOrphanUploadTempfiles(uploadStagingDir);
    expect(result.scanned).toBe(2);
    expect(result.deleted).toBe(1);
    expect(result.errors).toBe(0);
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  test('skips non-upload-* entries', () => {
    mkdirSync(uploadStagingDir, { recursive: true });
    const unrelated = join(uploadStagingDir, 'some-other-artifact');
    writeFileSync(unrelated, 'not ours');
    const stalePast = (Date.now() - 25 * 60 * 60 * 1000) / 1000;
    utimesSync(unrelated, stalePast, stalePast);

    const result = cleanupOrphanUploadTempfiles(uploadStagingDir);
    expect(result.scanned).toBe(0);
    expect(result.deleted).toBe(0);
    expect(existsSync(unrelated)).toBe(true);
  });

  test('respects custom ageMs threshold', () => {
    mkdirSync(uploadStagingDir, { recursive: true });
    const mid = join(uploadStagingDir, 'upload-mid');
    writeFileSync(mid, 'mid');
    const midPast = (Date.now() - 2 * 60 * 60 * 1000) / 1000;
    utimesSync(mid, midPast, midPast);

    const defaultResult = cleanupOrphanUploadTempfiles(uploadStagingDir);
    expect(defaultResult.deleted).toBe(0);
    expect(existsSync(mid)).toBe(true);

    const tightResult = cleanupOrphanUploadTempfiles(uploadStagingDir, { ageMs: 60 * 60 * 1000 });
    expect(tightResult.deleted).toBe(1);
    expect(existsSync(mid)).toBe(false);
  });

  test('empty tmp dir: scans 0, deletes 0', () => {
    mkdirSync(uploadStagingDir, { recursive: true });
    const result = cleanupOrphanUploadTempfiles(uploadStagingDir);
    expect(result).toEqual({ scanned: 0, deleted: 0, errors: 0 });
  });
});

describe('unlinkStagedQuiet', () => {
  let dir: string;
  const reporter = stagedCleanupReporter('asset-staging', 'asset.staging.cleanup-failed');

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ok-staged-cleanup-'));
  });

  afterEach(() => {
    chmodSync(dir, 0o755);
    rmSync(dir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  test('removes the staged file and stays silent when it is already gone', () => {
    const staged = join(dir, 'upload-1');
    writeFileSync(staged, 'bytes');
    const warn = vi.spyOn(getLogger('asset-staging'), 'warn');

    unlinkStagedQuiet(staged, reporter);
    unlinkStagedQuiet(staged, reporter);

    expect(existsSync(staged)).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  test.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'records the event, the errno and the normalized path when the removal is refused',
    () => {
      const staged = join(dir, 'upload-2');
      writeFileSync(staged, 'bytes');
      chmodSync(dir, 0o500);
      const warn = vi.spyOn(getLogger('asset-staging'), 'warn');

      unlinkStagedQuiet(staged, reporter);

      expect(existsSync(staged)).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      const [fields] = warn.mock.calls[0] as [Record<string, unknown>, string];
      expect(fields.event).toBe('asset.staging.cleanup-failed');
      expect(fields.code).toBe('EACCES');
      expect(fields.path).toBe(normalizeFsPath(staged));
    },
  );
});
