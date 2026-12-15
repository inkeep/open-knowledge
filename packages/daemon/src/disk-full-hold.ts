import type { StatsFs } from 'node:fs';
import { stat, statfs } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { AssetId, AssetRecord } from './asset-model.ts';
import { isMissingEntry } from './errno.ts';
import { failureErrnoCode } from './failure-classes.ts';

const UNSIZED_WRITE_BYTES = 1;

type VolumeSpace = Pick<StatsFs, 'bavail' | 'bsize' | 'ffree' | 'files'> & {
  readonly frsize?: number;
};

export interface HeldDownload {
  readonly assetId: AssetId;
  readonly dir: string;
  readonly bytes: number | undefined;
}

interface VolumeRoom {
  readonly device: number;
  readonly availableBytes: number;
}

interface Unmeasurable {
  readonly unmeasurable: string;
}

type MeasureVolume = (dir: string) => Promise<VolumeRoom | Unmeasurable>;

interface VolumeShortfall {
  readonly neededBytes: number;
  readonly availableBytes: number;
}

type HoldRelease =
  | { readonly kind: 'released' }
  | { readonly kind: 'not-held' }
  | { readonly kind: 'room-short'; readonly volumes: readonly VolumeShortfall[] }
  | { readonly kind: 'unmeasurable'; readonly code: string };

export function availableBytesOf(space: VolumeSpace): number {
  if (space.files > 0 && space.ffree === 0) return 0;
  const unit = space.frsize !== undefined && space.frsize > 0 ? space.frsize : space.bsize;
  return space.bavail * unit;
}

export async function measureVolume(dir: string): Promise<VolumeRoom | Unmeasurable> {
  for (let at = dir; ; at = dirname(at)) {
    try {
      const space = await statfs(at);
      const stats = await stat(at);
      return { device: Number(stats.dev), availableBytes: availableBytesOf(space) };
    } catch (err) {
      if (!isMissingEntry(err) || dirname(at) === at)
        return { unmeasurable: failureErrnoCode(err) ?? 'unknown' };
    }
  }
}

export class DiskFullHold {
  readonly #writeRoots: readonly string[];
  #downloads: Map<AssetId, HeldDownload> | null = null;

  constructor(writeRoots: readonly string[]) {
    this.#writeRoots = writeRoots;
  }

  get held(): boolean {
    return this.#downloads !== null;
  }

  arm(held: HeldDownload | null): void {
    this.#downloads ??= new Map();
    if (held !== null) this.#downloads.set(held.assetId, held);
  }

  relist(records: readonly AssetRecord[]): void {
    if (this.#downloads === null) return;
    const listed = new Map(records.map((record) => [record.assetId, record]));
    for (const [assetId, held] of this.#downloads) {
      const record = listed.get(assetId);
      if (record === undefined) this.#downloads.delete(assetId);
      else this.#downloads.set(assetId, { ...held, bytes: record.byteLength });
    }
  }

  async release(measure: MeasureVolume): Promise<HoldRelease> {
    if (this.#downloads === null) return { kind: 'not-held' };
    const neededByDir = new Map<string, number>();
    const need = (dir: string, bytes: number) => {
      neededByDir.set(dir, (neededByDir.get(dir) ?? 0) + bytes);
    };
    for (const root of this.#writeRoots) need(root, UNSIZED_WRITE_BYTES);
    for (const { dir, bytes } of this.#downloads.values()) {
      need(dir, Math.max(bytes ?? 0, UNSIZED_WRITE_BYTES));
    }
    const byDevice = new Map<number, { readonly needed: number; readonly available: number }>();
    for (const [dir, needed] of neededByDir) {
      const room = await measure(dir);
      if ('unmeasurable' in room) return { kind: 'unmeasurable', code: room.unmeasurable };
      const group = byDevice.get(room.device);
      byDevice.set(
        room.device,
        group === undefined
          ? { needed, available: room.availableBytes }
          : {
              needed: group.needed + needed,
              available: Math.min(group.available, room.availableBytes),
            },
      );
    }
    const short = [...byDevice.values()]
      .filter(({ needed, available }) => available < needed)
      .map(({ needed, available }) => ({ neededBytes: needed, availableBytes: available }));
    if (short.length > 0) return { kind: 'room-short', volumes: short };
    this.#downloads = null;
    return { kind: 'released' };
  }
}
