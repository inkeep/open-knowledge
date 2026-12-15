import { createHash } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { Transform, type TransformCallback } from 'node:stream';
import { tracedUnlinkSync } from './fs-traced.ts';
import { getLogger } from './logger.ts';

const log = getLogger('upload-streaming');

export class HashingPassThrough extends Transform {
  private readonly hash = createHash('sha256');
  private digested = false;

  _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback) {
    this.hash.update(chunk);
    cb(null, chunk);
  }

  digest(): string {
    if (this.digested) {
      throw new Error('HashingPassThrough.digest() already called');
    }
    this.digested = true;
    return this.hash.digest('hex');
  }
}

export function cleanupOrphanUploadTempfiles(
  dir: string,
  { ageMs = 24 * 60 * 60 * 1000 }: { ageMs?: number } = {},
): { scanned: number; deleted: number; errors: number } {
  const result = { scanned: 0, deleted: 0, errors: 0 };

  if (!existsSync(dir)) {
    return result;
  }

  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (err) {
    log.warn({ err, dir }, '[upload-tempfile-sweep] readdir failed');
    result.errors++;
    return result;
  }

  const now = Date.now();
  const threshold = now - ageMs;

  for (const name of entries) {
    if (!name.startsWith('upload-')) continue;
    result.scanned++;

    const full = resolve(dir, name);
    try {
      const stat = statSync(full);
      if (stat.mtimeMs >= threshold) {
        continue;
      }
      tracedUnlinkSync(full);
      result.deleted++;
    } catch (err) {
      log.warn({ err, path: full }, '[upload-tempfile-sweep] entry failed');
      result.errors++;
    }
  }

  if (result.deleted > 0 || result.errors > 0) {
    log.info(
      { dir, scanned: result.scanned, deleted: result.deleted, errors: result.errors },
      `[upload-tempfile-sweep] swept ${result.deleted}/${result.scanned} (errors: ${result.errors})`,
    );
  }

  return result;
}
