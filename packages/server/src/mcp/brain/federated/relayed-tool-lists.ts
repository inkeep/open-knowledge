import type { FederatedRelay } from './types.ts';

const advertisingRelayedList = new WeakSet<FederatedRelay>();

export function advertisesRelayedToolList(relay: FederatedRelay): boolean {
  return advertisingRelayedList.has(relay);
}

export function recordAdvertisedToolList(relay: FederatedRelay, relayed: boolean): void {
  if (relayed) advertisingRelayedList.add(relay);
  else advertisingRelayedList.delete(relay);
}
