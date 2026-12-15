import type {
  BrainDb,
  RebuildGuardDocState,
  RebuildGuardStore,
  RebuildMarker,
} from '../db/contract.ts';
import { createRebuildGuard, type RebuildGuard } from './rebuild-guard.ts';

export interface TestRebuildGuard {
  readonly guard: RebuildGuard;
  readonly store: RebuildGuardStore;
  readonly refusals: Record<string, unknown>[];
  readonly markers: RebuildMarker[];
  quarantine(docId: string, epoch: string): void;
  marker(): RebuildMarker | undefined;
}

export function createTestRebuildGuard(
  options: {
    readonly watchBytes?: number;
    readonly flush?: (writeMarker: () => void) => Promise<void>;
    readonly lockTimeoutMs?: number;
  } = {},
): TestRebuildGuard {
  let marker: RebuildMarker | undefined;
  const markers: RebuildMarker[] = [];
  const docs = new Map<string, RebuildGuardDocState>();
  const refusals: Record<string, unknown>[] = [];
  const store: RebuildGuardStore = {
    readMarker: () => marker,
    writeMarker(next) {
      markers.push(next);
      marker = next;
    },
    deleteMarker() {
      marker = undefined;
    },
    readDoc: (docId, epoch) => docs.get(`${docId}:${epoch}`),
    writeDoc(docId, epoch, state) {
      docs.set(`${docId}:${epoch}`, state);
    },
    deleteDoc(docId) {
      for (const key of docs.keys()) if (key.startsWith(`${docId}:`)) docs.delete(key);
    },
  };
  const guard = createRebuildGuard({
    store,
    flush: options.flush ?? (async (writeMarker) => writeMarker()),
    instance: 'test-instance',
    watchBytes: options.watchBytes ?? 0,
    ...(options.lockTimeoutMs === undefined ? {} : { lockTimeoutMs: options.lockTimeoutMs }),
    log: {
      warn(fields) {
        if (fields.event === 'rebuild.refused') refusals.push(fields);
      },
    },
  });
  return {
    guard,
    store,
    refusals,
    markers,
    quarantine(docId, epoch) {
      docs.set(`${docId}:${epoch}`, {
        strikes: { open: 2 },
        quarantinedAt: 1,
        lastCaller: 'open',
        lastStoredBytes: 0,
      });
    },
    marker: () => marker,
  };
}

export function withTestRebuildGuard<T extends BrainDb>(db: T, guard: RebuildGuard): T {
  return new Proxy(db, {
    get(target, key) {
      if (key === 'rebuildGuard') return guard;
      return Reflect.get(target, key, target);
    },
  });
}
