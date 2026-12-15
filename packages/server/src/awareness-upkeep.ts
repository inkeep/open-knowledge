import type { Document, Extension } from '@hocuspocus/server';
import { type Awareness, outdatedTimeout, removeAwarenessStates } from 'y-protocols/awareness';

const AWARENESS_SWEEP_INTERVAL_MS = outdatedTimeout / 10;
const LOCAL_STATE_RENEWAL_AGE_MS = outdatedTimeout / 2;

export interface AwarenessUpkeep {
  readonly extension: Extension;
  destroy(): void;
}

interface AwarenessChange {
  readonly added: readonly number[];
  readonly updated: readonly number[];
  readonly removed: readonly number[];
}

function stopBuiltInCheck(awareness: Awareness): void {
  // UPSTREAM(y-protocols@1.0.7): Awareness arms its renewal and timeout interval in its constructor and offers no way to build one without it.
  clearInterval(awareness._checkInterval);
}

export function createAwarenessUpkeep(): AwarenessUpkeep {
  const lastUpdates = new Map<Document, Map<number, number>>();
  const renewing = new Set<Document>();
  let sweep: ReturnType<typeof setInterval> | undefined;

  const renewDueLocalState = (document: Document, now: number) => {
    const { awareness } = document;
    const state = awareness.getLocalState();
    const updatedAt = lastUpdates.get(document)?.get(awareness.clientID) ?? 0;
    if (state !== null && now - updatedAt >= LOCAL_STATE_RENEWAL_AGE_MS)
      awareness.setLocalState(state);
  };
  const removeStaleRemoteStates = (
    document: Document,
    updates: Map<number, number>,
    now: number,
  ) => {
    const { awareness } = document;
    const stale = [...updates]
      .filter(
        ([clientId, updatedAt]) =>
          clientId !== awareness.clientID &&
          awareness.states.has(clientId) &&
          now - updatedAt >= outdatedTimeout,
      )
      .map(([clientId]) => clientId);
    if (stale.length > 0) removeAwarenessStates(awareness, stale, 'timeout');
  };
  const run = () => {
    const now = Date.now();
    for (const document of renewing) renewDueLocalState(document, now);
    for (const [document, updates] of lastUpdates) removeStaleRemoteStates(document, updates, now);
  };
  const review = (document: Document) => {
    if (
      lastUpdates.has(document) &&
      document.awareness.getLocalState() !== null &&
      document.connections.size > 0
    )
      renewing.add(document);
    else renewing.delete(document);
    if (renewing.size > 0) sweep ??= setInterval(run, AWARENESS_SWEEP_INTERVAL_MS);
    else if (sweep !== undefined) {
      clearInterval(sweep);
      sweep = undefined;
    }
  };
  const record = (document: Document, { added, updated, removed }: AwarenessChange) => {
    const updates = lastUpdates.get(document);
    if (!updates) return;
    const now = Date.now();
    for (const clientId of [...added, ...updated]) updates.set(clientId, now);
    for (const clientId of removed) updates.delete(clientId);
  };

  return {
    extension: {
      extensionName: 'awareness-upkeep',
      async onLoadDocument({ document }) {
        stopBuiltInCheck(document.awareness);
      },
      async afterLoadDocument({ document }) {
        lastUpdates.set(document, new Map());
        document.awareness.on('update', (change: AwarenessChange) => {
          record(document, change);
          review(document);
        });
        document.on('destroy', () => {
          lastUpdates.delete(document);
          review(document);
        });
      },
      async connected({ connection }) {
        review(connection.document);
      },
      async onDisconnect({ document }) {
        review(document);
      },
    },
    destroy() {
      lastUpdates.clear();
      renewing.clear();
      if (sweep !== undefined) clearInterval(sweep);
      sweep = undefined;
    },
  };
}
