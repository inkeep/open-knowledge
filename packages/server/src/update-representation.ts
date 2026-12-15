import * as Y from 'yjs';
import { isYjsUpdateIntegrated } from './yjs-update-integrated.ts';

type DecodedUpdate = ReturnType<typeof Y.decodeUpdate>;

type StructStore = Y.Doc['store'];

interface ClockRange {
  readonly clock: number;
  readonly end: number;
}

type RangesByClient = ReadonlyMap<number, readonly ClockRange[]>;

const NO_RANGES: RangesByClient = new Map();

export function hasUnresolvedUpdates(document: Y.Doc): boolean {
  return document.store.pendingStructs !== null || document.store.pendingDs !== null;
}

function mergedRanges(entries: Iterable<readonly [number, number, number]>): RangesByClient {
  const byClient = new Map<number, ClockRange[]>();
  for (const [client, clock, length] of entries) {
    if (length <= 0) continue;
    const ranges = byClient.get(client) ?? [];
    ranges.push({ clock, end: clock + length });
    byClient.set(client, ranges);
  }
  const merged = new Map<number, ClockRange[]>();
  for (const [client, ranges] of byClient) {
    ranges.sort((left, right) => left.clock - right.clock);
    const joined: ClockRange[] = [];
    for (const range of ranges) {
      const last = joined.at(-1);
      if (last !== undefined && range.clock <= last.end)
        joined[joined.length - 1] = { clock: last.clock, end: Math.max(last.end, range.end) };
      else joined.push(range);
    }
    merged.set(client, joined);
  }
  return merged;
}

function* structRanges(update: DecodedUpdate): Generator<readonly [number, number, number]> {
  for (const struct of update.structs)
    if (!(struct instanceof Y.Skip)) yield [struct.id.client, struct.id.clock, struct.length];
}

function* deleteRanges(update: DecodedUpdate): Generator<readonly [number, number, number]> {
  for (const [client, deletions] of update.ds.clients)
    for (const { clock, len } of deletions) yield [client, clock, len];
}

function decodedPending(store: StructStore): readonly DecodedUpdate[] {
  const pending: DecodedUpdate[] = [];
  if (store.pendingStructs !== null) pending.push(Y.decodeUpdateV2(store.pendingStructs.update));
  if (store.pendingDs !== null) pending.push(Y.decodeUpdateV2(store.pendingDs));
  return pending;
}

function covers(ranges: readonly ClockRange[] | undefined, clock: number, end: number): boolean {
  if (clock >= end) return true;
  return ranges?.some((range) => range.clock <= clock && range.end >= end) === true;
}

function structsAreRepresented(
  store: StructStore,
  update: DecodedUpdate,
  pending: RangesByClient,
): boolean {
  for (const struct of update.structs) {
    if (struct instanceof Y.Skip) continue;
    const { client, clock } = struct.id;
    const end = clock + struct.length;
    const state = Y.getState(store, client);
    if (!covers(pending.get(client), Math.max(clock, state), end)) return false;
  }
  return true;
}

type ClientStructs = NonNullable<ReturnType<StructStore['clients']['get']>>;

function appliedRangeIsDeleted(structs: ClientStructs, clock: number, end: number): boolean {
  let index = Y.findIndexSS(structs, clock);
  for (; index < structs.length && structs[index].id.clock < end; index++) {
    if (!structs[index].deleted) return false;
  }
  return true;
}

function deletionsAreRepresented(
  store: StructStore,
  update: DecodedUpdate,
  pending: RangesByClient,
): boolean {
  for (const [client, deletions] of update.ds.clients) {
    const structs = store.clients.get(client);
    const state = Y.getState(store, client);
    for (const { clock, len } of deletions) {
      if (len <= 0) return false;
      const end = clock + len;
      const appliedEnd = Math.min(end, state);
      if (
        clock < appliedEnd &&
        (structs === undefined || !appliedRangeIsDeleted(structs, clock, appliedEnd))
      )
        return false;
      if (!covers(pending.get(client), Math.max(clock, state), end)) return false;
    }
  }
  return true;
}

function decodedUpdateIsRepresentedOrThrow(document: Y.Doc, update: DecodedUpdate): boolean {
  const pending = decodedPending(document.store);
  const pendingStructs =
    pending.length === 0
      ? NO_RANGES
      : mergedRanges(pending.flatMap((each) => [...structRanges(each)]));
  const pendingDeletes =
    pending.length === 0
      ? NO_RANGES
      : mergedRanges(pending.flatMap((each) => [...deleteRanges(each)]));
  return (
    structsAreRepresented(document.store, update, pendingStructs) &&
    deletionsAreRepresented(document.store, update, pendingDeletes)
  );
}

export function decodedUpdateIsRepresented(document: Y.Doc, update: DecodedUpdate): boolean {
  if (!hasUnresolvedUpdates(document)) return isYjsUpdateIntegrated(document, update);
  return decodedUpdateIsRepresentedOrThrow(document, update);
}

export function updateIsRepresented(document: Y.Doc, update: Uint8Array): boolean {
  let decoded: DecodedUpdate;
  try {
    decoded = Y.decodeUpdate(update);
  } catch {
    return false;
  }
  try {
    return decodedUpdateIsRepresented(document, decoded);
  } catch {
    return false;
  }
}

function pendingIsRepresentedIn(source: Y.Doc, target: Y.Doc): boolean {
  try {
    return decodedPending(source.store).every((pending) =>
      decodedUpdateIsRepresented(target, pending),
    );
  } catch {
    return false;
  }
}

export function sameDocumentState(left: Y.Doc, right: Y.Doc): boolean {
  if (!Y.equalSnapshots(Y.snapshot(left), Y.snapshot(right))) return false;
  return pendingIsRepresentedIn(left, right) && pendingIsRepresentedIn(right, left);
}
