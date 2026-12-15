import { createHash, type Hash } from 'node:crypto';
import type { UploadDigest } from '../schemas/api/uploads.ts';
import { partsDigest } from './digest.ts';

export interface ServedDigest {
  readonly sha256: string;
  readonly byteLength: number;
  readonly partSha256s: readonly string[];
}

export function servedDigester(partSize: number | null): {
  update(chunk: Uint8Array): void;
  finish(): ServedDigest;
} {
  const whole = createHash('sha256');
  const partSha256s: string[] = [];
  let part: Hash | null = null;
  let partFill = 0;
  let byteLength = 0;
  return {
    update(chunk) {
      whole.update(chunk);
      byteLength += chunk.byteLength;
      if (partSize === null) return;
      for (let offset = 0; offset < chunk.byteLength; ) {
        const take = Math.min(chunk.byteLength - offset, partSize - partFill);
        part ??= createHash('sha256');
        part.update(chunk.subarray(offset, offset + take));
        offset += take;
        partFill += take;
        if (partFill === partSize) {
          partSha256s.push(part.digest('hex'));
          part = null;
          partFill = 0;
        }
      }
    },
    finish() {
      if (part !== null) partSha256s.push(part.digest('hex'));
      part = null;
      return { sha256: whole.digest('hex'), byteLength, partSha256s };
    },
  };
}

export async function servedDigestMatches(
  digest: ServedDigest,
  named: UploadDigest,
): Promise<boolean> {
  if (named.kind === 'sha256') return named.value === digest.sha256;
  const local = await partsDigest(digest.partSha256s, named.partSize);
  return local.value === named.value;
}
