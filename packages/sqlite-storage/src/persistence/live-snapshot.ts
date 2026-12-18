import * as Y from 'yjs';

export interface Baseline {
  readonly seq: number;
  readonly snapshot: Y.Snapshot;
}

export interface LiveSnapshot {
  readonly snapshot: Y.Snapshot;
  readonly carrierClock: number | undefined;
}

export type SnapshotDivergence = 'live-ahead' | 'stored-ahead' | 'delete-set';

export type LiveMiss =
  | 'not-resident'
  | 'no-baseline'
  | 'pending'
  | 'stored-gap'
  | 'stamp-client-content'
  | SnapshotDivergence
  | 'deferrals-exhausted';

export function hasPending(doc: Y.Doc): boolean {
  return doc.store.pendingStructs !== null || doc.store.pendingDs !== null;
}

export function baselineOf(doc: Y.Doc, seq: number, carrier: number): Baseline | undefined {
  if (hasPending(doc)) return undefined;
  return { seq, snapshot: liveSnapshotWithoutCarrier(doc, carrier).snapshot };
}

export function advanceSnapshot(
  baseline: Baseline,
  tail: readonly Uint8Array[],
): Y.Snapshot | undefined {
  const ranges = new Map<number, [number, number][]>();
  const deleteSets = [baseline.snapshot.ds];
  for (const update of tail) {
    const { structs, ds } = Y.decodeUpdate(update);
    for (const struct of structs) {
      if (struct instanceof Y.Skip) continue;
      const clientRanges = ranges.get(struct.id.client) ?? [];
      clientRanges.push([struct.id.clock, struct.id.clock + struct.length]);
      ranges.set(struct.id.client, clientRanges);
    }
    deleteSets.push(ds);
  }
  const sv = new Map(baseline.snapshot.sv);
  for (const [client, clientRanges] of ranges) {
    let reach = sv.get(client) ?? 0;
    for (const [start, end] of clientRanges.sort((a, b) => a[0] - b[0])) {
      if (start > reach) return undefined;
      reach = Math.max(reach, end);
    }
    sv.set(client, reach);
  }
  return new Y.Snapshot(Y.mergeDeleteSets(deleteSets), sv);
}

export function liveSnapshotWithoutCarrier(doc: Y.Doc, carrier: number): LiveSnapshot {
  const snapshot = Y.snapshot(doc);
  const sv = new Map(snapshot.sv);
  const carrierClock = sv.get(carrier);
  sv.delete(carrier);
  return { snapshot: new Y.Snapshot(snapshot.ds, sv), carrierClock };
}

export function diffSnapshots(
  live: Y.Snapshot,
  stored: Y.Snapshot,
): SnapshotDivergence | undefined {
  let storedAhead = false;
  for (const client of new Set([...live.sv.keys(), ...stored.sv.keys()])) {
    const liveClock = live.sv.get(client) ?? 0;
    const storedClock = stored.sv.get(client) ?? 0;
    if (liveClock > storedClock) return 'live-ahead';
    if (storedClock > liveClock) storedAhead = true;
  }
  if (storedAhead) return 'stored-ahead';
  return Y.equalDeleteSets(live.ds, stored.ds) ? undefined : 'delete-set';
}

export function encodeLiveKeyframe(
  doc: Y.Doc,
  carrier: number,
  carrierClock: number | undefined,
): Buffer {
  const known = new Map(carrierClock === undefined ? [] : [[carrier, carrierClock]]);
  const encoded = Y.encodeStateAsUpdate(doc, Y.encodeStateVector(known));
  return Buffer.from(encoded.buffer, encoded.byteOffset, encoded.byteLength);
}
