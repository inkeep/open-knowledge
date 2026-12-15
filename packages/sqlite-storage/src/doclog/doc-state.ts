import * as Y from 'yjs';

export type DocStateDifference = 'state-vector' | 'delete-set' | 'content';

export function docStateDifference(expected: Y.Doc, actual: Y.Doc): DocStateDifference | null {
  if (!sameBytes(Y.encodeStateVector(expected), Y.encodeStateVector(actual))) {
    return 'state-vector';
  }
  if (
    !Y.equalDeleteSets(
      Y.createDeleteSetFromStructStore(expected.store),
      Y.createDeleteSetFromStructStore(actual.store),
    )
  ) {
    return 'delete-set';
  }
  return visibleContent(expected) === visibleContent(actual) ? null : 'content';
}

function visibleContent(doc: Y.Doc): string {
  const snapshot = Y.snapshot(doc);
  const roots: unknown[] = [];
  for (const name of [...doc.share.keys()].sort()) {
    const type = doc.share.get(name);
    if (type === undefined) continue;
    const list = Y.typeListToArraySnapshot(type, snapshot).map(plainValue);
    const map = Object.entries(Y.typeMapGetAllSnapshot(type, snapshot))
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, value]) => [key, plainValue(value)]);
    roots.push([name, list, map]);
  }
  return JSON.stringify(roots);
}

function plainValue(value: unknown): unknown {
  if (value instanceof Y.AbstractType) return value.toJSON();
  if (value instanceof Uint8Array) return Array.from(value);
  if (value instanceof Y.Doc) return value.guid;
  return value;
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  return left.byteLength === right.byteLength && left.every((byte, index) => byte === right[index]);
}
