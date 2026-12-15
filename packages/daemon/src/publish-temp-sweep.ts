import type { PlatformPath } from 'node:path';
import { isAssetPublishTemp } from '@inkeep/openknowledge-core/server';

export const STALE_PUBLISH_TEMP_MS = 60_000;

export interface PublishTempEntry {
  readonly parentPath: string;
  readonly name: string;
  isFile(): boolean;
}

export interface PublishTempFs {
  readonly path: Pick<PlatformPath, 'join'>;
  list(folder: string): Promise<readonly PublishTempEntry[]>;
  modifiedMs(absPath: string): Promise<number | null>;
  remove(absPath: string): Promise<void>;
}

interface PublishTempSweepFailure {
  readonly step: 'list' | 'remove';
  readonly error: unknown;
}

export interface PublishTempSweep {
  readonly removed: readonly string[];
  readonly failures: readonly PublishTempSweepFailure[];
}

export async function sweepPublishTemps(
  folder: string,
  now: number,
  fs: PublishTempFs,
): Promise<PublishTempSweep> {
  let entries: readonly PublishTempEntry[];
  try {
    entries = await fs.list(folder);
  } catch (error) {
    return { removed: [], failures: [{ step: 'list', error }] };
  }
  const removed: string[] = [];
  const failures: PublishTempSweepFailure[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !isAssetPublishTemp(entry.name)) continue;
    const absPath = fs.path.join(entry.parentPath, entry.name);
    try {
      const modifiedMs = await fs.modifiedMs(absPath);
      if (modifiedMs === null || now - modifiedMs < STALE_PUBLISH_TEMP_MS) continue;
      await fs.remove(absPath);
      removed.push(absPath);
    } catch (error) {
      failures.push({ step: 'remove', error });
    }
  }
  return { removed, failures };
}
