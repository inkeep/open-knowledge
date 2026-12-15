import { lstat, readFile } from 'node:fs/promises';
import { statMtimeMs } from '@inkeep/openknowledge-core/server';
import { type Sha256Hex, type StatHints, sameStatHints, sha256Bytes } from './asset-model.ts';
import { isMissingEntry } from './errno.ts';
import { fileIdOf } from './file-id.ts';

export interface StableFileDigest {
  readonly sha256: Sha256Hex;
  readonly hints: StatHints;
}

async function regularFileHints(absPath: string): Promise<StatHints | null> {
  try {
    const stats = await lstat(absPath, { bigint: true });
    return stats.isFile()
      ? { ino: fileIdOf(stats), size: Number(stats.size), mtimeMs: statMtimeMs(stats) }
      : null;
  } catch (error) {
    if (isMissingEntry(error)) return null;
    throw error;
  }
}

export async function readStableFileDigest(absPath: string): Promise<StableFileDigest | null> {
  const before = await regularFileHints(absPath);
  if (before === null) return null;
  const bytes = await readFile(absPath);
  const after = await regularFileHints(absPath);
  if (after === null || !sameStatHints(before, after) || after.size !== bytes.byteLength)
    return null;
  return { sha256: sha256Bytes(bytes), hints: after };
}
