import type { BrainReadVersion } from '@inkeep/openknowledge-core/brain-reads';
import type { BrainTextCopy } from './composite-store.ts';

export type CachedBrainTextCopy = BrainTextCopy & {
  stats(): { bytes: number; entries: number; hits: number; loads: number; deferred: number };
};

const REMEMBERED_KEY_OVERHEAD_BYTES = 64;

const WIDER_THAN_ONE_BYTE = /[\u0100-\uffff]/;

export function stringBytes(text: string) {
  return WIDER_THAN_ONE_BYTE.test(text) ? 2 * text.length : text.length;
}

function keyBytes(key: string) {
  return stringBytes(key) + REMEMBERED_KEY_OVERHEAD_BYTES;
}

export function createCachedBrainTextCopy(
  copy: BrainTextCopy,
  options: { readonly maxBytes: number },
): CachedBrainTextCopy {
  if (!Number.isSafeInteger(options.maxBytes) || options.maxBytes < 1)
    throw new TypeError('The text cache budget must be a positive safe integer.');
  const textBudget = options.maxBytes - Math.floor(options.maxBytes / 16);
  const entries = new Map<string, { text: string; bytes: number; readSinceSweep: boolean }>();
  const loading = new Map<string, Promise<string | undefined>>();
  const seen = new Set<string>();
  let seenKeyBytes = 0;
  let forgottenSinceSweep = 0;
  let bytes = 0;
  let hits = 0;
  let loads = 0;
  let deferred = 0;
  function trimWindow() {
    for (const oldest of seen) {
      if (seenKeyBytes + bytes <= options.maxBytes) break;
      seen.delete(oldest);
      seenKeyBytes -= keyBytes(oldest);
      forgottenSinceSweep++;
    }
    if (forgottenSinceSweep > seen.size) evictTextNotReadSinceLastSweep();
  }
  function evictTextNotReadSinceLastSweep() {
    forgottenSinceSweep = 0;
    for (const [key, entry] of entries) {
      if (entry.readSinceSweep) entry.readSinceSweep = false;
      else {
        entries.delete(key);
        bytes -= entry.bytes;
      }
    }
  }
  function admitted(key: string): boolean {
    if (seen.delete(key)) {
      seenKeyBytes -= keyBytes(key);
      return true;
    }
    seen.add(key);
    seenKeyBytes += keyBytes(key);
    trimWindow();
    deferred++;
    return false;
  }
  function remember(key: string, text: string, size: number) {
    if (entries.has(key)) return;
    for (const [oldest, entry] of entries) {
      if (bytes + size <= textBudget) break;
      entries.delete(oldest);
      bytes -= entry.bytes;
    }
    entries.set(key, { text, bytes: size, readSinceSweep: true });
    bytes += size;
    trimWindow();
  }
  return {
    async read(documentId: string, version: BrainReadVersion) {
      const key = JSON.stringify([documentId, version.epoch, version.seq]);
      const cached = entries.get(key);
      if (cached !== undefined) {
        hits++;
        cached.readSinceSweep = true;
        entries.delete(key);
        entries.set(key, cached);
        return cached.text;
      }
      const pending = loading.get(key);
      if (pending !== undefined) return pending;
      loads++;
      const load = copy.read(documentId, version).then(
        (text) => {
          loading.delete(key);
          if (text === undefined) return text;
          const size = stringBytes(text) + keyBytes(key);
          if (size <= textBudget && admitted(key)) remember(key, text, size);
          return text;
        },
        (error: unknown) => {
          loading.delete(key);
          throw error;
        },
      );
      loading.set(key, load);
      return load;
    },
    stats: () => ({ bytes: bytes + seenKeyBytes, entries: entries.size, hits, loads, deferred }),
  };
}
