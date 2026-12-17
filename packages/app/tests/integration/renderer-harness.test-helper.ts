import { HocuspocusProvider } from '@hocuspocus/provider';
import type { CC1DerivedViewPayload } from '@inkeep/openknowledge-core';
import * as Y from 'yjs';
import type { ProviderPool } from '../../src/editor/provider-pool.test-helper';
import { localBrainScope } from '../../src/editor/stored-names.test-helper';
import { getBrowserBrainId, setBrowserBrainId } from '../../src/lib/brain-capabilities';
import { dispatchCC1Stateless, SYSTEM_DOC_NAME } from '../../src/lib/cc1';
import { createSyncedReconnectGate, refreshServerInfo } from '../../src/lib/server-info-refresh';
import { getServerInstanceId } from '../../src/lib/server-instance-store';
import { readBrainServer } from '../brain-server.test-helper';
import { pollUntil, seedPoolServerInstanceId, wait } from './test-harness';

export async function seedClientPersistenceState(
  documentPath: string,
  updates: Uint8Array[],
  serverInstanceId: string,
  branch: string = 'main',
): Promise<void> {
  const { createClientPersistence } = await import('../../src/editor/client-persistence');
  const doc = new Y.Doc();
  const persistence = createClientPersistence({
    storageScope: localBrainScope(),
    branch,
    serverInstanceId,
    documentPath,
    doc,
  });
  try {
    await persistence.whenSynced;
    for (const update of updates) {
      Y.applyUpdate(doc, update);
    }
    await wait(0);
  } finally {
    await persistence.destroy();
    doc.destroy();
  }
}

type ServerRefresh = Promise<void> | ReturnType<typeof refreshServerInfo>;

interface SystemDocSubscriberHandle {
  ready: Promise<void>;
  filesSignals: readonly CC1DerivedViewPayload[];
  waitForFilesTick(opts?: { after?: number; timeoutMs?: number }): Promise<CC1DerivedViewPayload>;
  provider: HocuspocusProvider;
  whenRefreshed: () => ServerRefresh;
  dispose: () => Promise<void>;
}

export function attachSystemDocSubscriber(
  pool: ProviderPool,
  port: number,
): SystemDocSubscriberHandle {
  const url = `ws://127.0.0.1:${port}/collab`;
  const baseUrl = `http://127.0.0.1:${port}`;
  const doc = new Y.Doc();
  const filesSignals: CC1DerivedViewPayload[] = [];
  const provider = new HocuspocusProvider({
    token: JSON.stringify({ clientConnectionType: 'browser' }),
    url,
    name: SYSTEM_DOC_NAME,
    document: doc,
    onStateless: ({ payload }: { payload: string }) => {
      dispatchCC1Stateless(payload, {
        onServerInfo: (info) => {
          pool.setExpectedServerInstanceId(info.serverInstanceId);
        },
        onDiskAck: (p) => {
          pool.observeDiskAck(p.documentPath, p.sv);
        },
        onDerivedView: (p) => {
          if (p.ch === 'files') {
            filesSignals.push(p);
          }
        },
      });
    },
  });

  let pendingRefresh: ServerRefresh = Promise.resolve();
  const ready = new Promise<void>((resolve) => {
    provider.on('synced', () => resolve());
    if (provider.isSynced) resolve();
  });

  const onReconnectSynced = createSyncedReconnectGate(() => {
    pendingRefresh = refreshServerInfoAt(pool, baseUrl);
  });
  provider.on('synced', () => {
    onReconnectSynced();
  });

  return {
    ready,
    filesSignals,
    waitForFilesTick: async (opts = {}) => {
      const after = opts.after ?? filesSignals.length;
      const timeoutMs = opts.timeoutMs ?? 5000;
      try {
        await pollUntil(() => filesSignals.length > after, timeoutMs, 20);
      } catch {
        throw new Error(
          `waitForFilesTick: no files tick past index ${after} within ${timeoutMs}ms ` +
            `(observed ${filesSignals.length})`,
        );
      }
      return filesSignals[after];
    },
    provider,
    whenRefreshed: () => pendingRefresh,
    dispose: async () => {
      provider.destroy();
      doc.destroy();
    },
  };
}

type ProviderPoolCtor = typeof import('../../src/editor/provider-pool.test-helper').ProviderPool;

export interface MultiClientContext {
  pools: InstanceType<ProviderPoolCtor>[];
  documentPath: string;
  cleanup(): Promise<void>;
}

export async function createMultiClientContext(opts: {
  server: { port: number };
  documentPath: string;
  clientCount: number;
  recycleDebounceMs?: number;
}): Promise<MultiClientContext> {
  const { ProviderPool } = await import('../../src/editor/provider-pool.test-helper');
  const wsUrl = `ws://127.0.0.1:${opts.server.port}/collab`;
  const pools: InstanceType<ProviderPoolCtor>[] = [];
  for (let i = 0; i < opts.clientCount; i++) {
    const pool = new ProviderPool(3, wsUrl, { recycleDebounceMs: opts.recycleDebounceMs });
    await seedPoolServerInstanceId(opts.server, pool);
    pool.open(opts.documentPath);
    pool.setActive(opts.documentPath);
    pools.push(pool);
  }
  await pollUntil(() => pools.every((p) => p.getActive()?.provider.isSynced === true), 10_000, 50);
  await pollUntil(
    () => pools.every((p) => p.getActive()?.provider.unsyncedChanges === 0),
    10_000,
    50,
  );

  return {
    pools,
    documentPath: opts.documentPath,
    cleanup: async () => {
      for (const pool of pools) {
        try {
          pool.dispose();
        } catch {}
      }
    },
  };
}

let refreshesInFlight = 0;
let pageBeforeRefreshes: { window: PropertyDescriptor | undefined; brainId: string | null } = {
  window: undefined,
  brainId: null,
};

export async function refreshServerInfoAt(
  pool: ProviderPool,
  baseUrl: string,
): ReturnType<typeof refreshServerInfo> {
  if (refreshesInFlight === 0)
    pageBeforeRefreshes = {
      window: Object.getOwnPropertyDescriptor(globalThis, 'window'),
      brainId: getBrowserBrainId(),
    };
  refreshesInFlight += 1;
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: Object.assign(new EventTarget(), {
      location: new URL(baseUrl),
      Event,
      CustomEvent,
    }),
  });
  setBrowserBrainId('local');
  try {
    return await refreshServerInfo(pool);
  } finally {
    refreshesInFlight -= 1;
    if (refreshesInFlight === 0) {
      setBrowserBrainId(pageBeforeRefreshes.brainId);
      const page = pageBeforeRefreshes.window;
      if (page === undefined) Reflect.deleteProperty(globalThis, 'window');
      else Object.defineProperty(globalThis, 'window', page);
    }
  }
}

export async function refreshServerInfoAndAwaitMismatch(
  pool: ProviderPool,
  baseUrl: string,
): Promise<void> {
  const { serverInstanceId } = await readBrainServer(baseUrl);
  await refreshServerInfoAt(pool, baseUrl);
  const adopted = getServerInstanceId();
  if (adopted !== serverInstanceId) {
    throw new Error(
      `refreshServerInfoAndAwaitMismatch: refreshServerInfo did not adopt server instance ${serverInstanceId} from ${baseUrl} (store holds ${adopted})`,
    );
  }
  const poolInstanceId = await pool.whenServerInstanceKnown();
  if (poolInstanceId !== serverInstanceId) {
    throw new Error(
      `refreshServerInfoAndAwaitMismatch: pool holds server instance ${poolInstanceId} after refreshServerInfo, expected ${serverInstanceId}`,
    );
  }
  await pool.awaitMismatchSettled();
}
