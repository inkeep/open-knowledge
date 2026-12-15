import type { HocuspocusProvider } from '@hocuspocus/provider';

export const SETTLED_RESYNC_INTERVAL_MS = 60_000;
export const QUIET_SOCKET_RESYNC_MS = 20_000;
export const UNACKNOWLEDGED_RESYNC_MS = 5_000;

type ResyncSignals = Pick<
  HocuspocusProvider,
  'synced' | 'hasUnsyncedChanges' | 'unsyncedChanges'
> & {
  on(event: 'unsyncedChanges', listener: (change: { number: number }) => void): unknown;
};

export interface ResyncCadence {
  eventDriven?: () => boolean;
  now?: () => number;
}

export function resyncWhenDue(
  provider: ResyncSignals,
  canForceSync: () => boolean,
  lastInboundAt: () => number,
  cadence: ResyncCadence = {},
): () => boolean {
  const now = cadence.now ?? Date.now;
  const eventDriven = cadence.eventDriven ?? (() => false);
  let lastForcedAt = now();
  let pending = provider.unsyncedChanges;
  let unacknowledgedSince = pending > 0 ? lastForcedAt : null;
  provider.on('unsyncedChanges', ({ number }) => {
    if (number === 0) unacknowledgedSince = null;
    else if (unacknowledgedSince === null || number < pending) unacknowledgedSince = now();
    pending = number;
  });
  return () => {
    if (!canForceSync()) return false;
    const at = now();
    if (eventDriven()) {
      return (
        !provider.synced ||
        (unacknowledgedSince !== null && at - unacknowledgedSince >= UNACKNOWLEDGED_RESYNC_MS)
      );
    }
    const settled = provider.synced && !provider.hasUnsyncedChanges;
    const inbound = lastInboundAt();
    const quiet = inbound > 0 && at - inbound >= QUIET_SOCKET_RESYNC_MS;
    if (settled && !quiet && at - lastForcedAt < SETTLED_RESYNC_INTERVAL_MS) return false;
    lastForcedAt = at;
    return true;
  };
}
