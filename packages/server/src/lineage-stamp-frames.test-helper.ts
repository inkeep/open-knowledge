import { LIFECYCLE_ROOT, LINEAGE_DOC_ID_KEY, LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core';
import * as encoding from 'lib0/encoding';
import * as Y from 'yjs';

export type StampKey = typeof LINEAGE_EPOCH_KEY | typeof LINEAGE_DOC_ID_KEY;

export interface PageStamp {
  readonly epoch: unknown;
  readonly docId: unknown;
}

const ANY_CONTENT = 8;
const HAS_ORIGIN = 0x80;
const HAS_RIGHT_ORIGIN = 0x40;

export function stampOf(doc: Y.Doc): PageStamp {
  const lifecycle = doc.getMap(LIFECYCLE_ROOT);
  return { epoch: lifecycle.get(LINEAGE_EPOCH_KEY), docId: lifecycle.get(LINEAGE_DOC_ID_KEY) };
}

function stampItem(doc: Y.Doc, key: StampKey): Y.Item {
  const item = doc.getMap(LIFECYCLE_ROOT)._map.get(key);
  if (item === undefined) throw new Error(`the document carries no ${key} stamp`);
  return item;
}

export function stampClientOf(doc: Y.Doc): number {
  return stampItem(doc, LINEAGE_EPOCH_KEY).id.client;
}

function copyOf(doc: Y.Doc): Y.Doc {
  const copy = new Y.Doc();
  Y.applyUpdate(copy, Y.encodeStateAsUpdate(doc));
  return copy;
}

function transactionUpdate(doc: Y.Doc, change: (copy: Y.Doc) => void): Uint8Array {
  const copy = copyOf(doc);
  let update: Uint8Array | undefined;
  copy.on('update', (emitted: Uint8Array) => {
    update = emitted;
  });
  copy.transact(() => change(copy));
  copy.destroy();
  if (update === undefined) throw new Error('the change emitted no update');
  return update;
}

function appendText(doc: Y.Doc, text: string): void {
  const source = doc.getText('source');
  source.insert(source.length, text);
}

export function editFrame(doc: Y.Doc, text: string): Uint8Array {
  return transactionUpdate(doc, (copy) => appendText(copy, text));
}

export function wholeCacheEchoFrame(doc: Y.Doc, text: string): Uint8Array {
  const copy = copyOf(doc);
  appendText(copy, text);
  const echo = Y.encodeStateAsUpdate(copy);
  copy.destroy();
  return echo;
}

export function restatedStampFrame(doc: Y.Doc, stamp: PageStamp, text: string): Uint8Array {
  const restated = new Y.Doc();
  restated.clientID = stampClientOf(doc);
  restated.getMap(LIFECYCLE_ROOT).set(LINEAGE_EPOCH_KEY, stamp.epoch);
  restated.getMap(LIFECYCLE_ROOT).set(LINEAGE_DOC_ID_KEY, stamp.docId);
  const frame = Y.mergeUpdates([Y.encodeStateAsUpdate(restated), editFrame(doc, text)]);
  restated.destroy();
  return frame;
}

export function textUnderStampClientFrame(doc: Y.Doc, text: string): Uint8Array {
  const typist = new Y.Doc();
  typist.clientID = stampClientOf(doc);
  typist.getText('source').insert(0, text);
  const frame = Y.encodeStateAsUpdate(typist);
  typist.destroy();
  return frame;
}

export function stampWriteFrame(
  doc: Y.Doc,
  key: StampKey,
  value: string,
  text: string,
): Uint8Array {
  return transactionUpdate(doc, (copy) => {
    copy.getMap(LIFECYCLE_ROOT).set(key, value);
    appendText(copy, text);
  });
}

export function anchoredStampWriteFrame(
  doc: Y.Doc,
  key: StampKey,
  value: string,
  options: { readonly client: number; readonly anchor: 'origin' | 'right-origin' },
): Uint8Array {
  const anchor = stampItem(doc, key).id;
  const encoder = encoding.createEncoder();
  encoding.writeVarUint(encoder, 1);
  encoding.writeVarUint(encoder, 1);
  encoding.writeVarUint(encoder, options.client);
  encoding.writeVarUint(encoder, 0);
  encoding.writeUint8(
    encoder,
    ANY_CONTENT | (options.anchor === 'origin' ? HAS_ORIGIN : HAS_RIGHT_ORIGIN),
  );
  encoding.writeVarUint(encoder, anchor.client);
  encoding.writeVarUint(encoder, anchor.clock);
  encoding.writeVarUint(encoder, 1);
  encoding.writeAny(encoder, value);
  encoding.writeVarUint(encoder, 0);
  return encoding.toUint8Array(encoder);
}

export function stampDeletionFrame(doc: Y.Doc, key: StampKey): Uint8Array {
  return transactionUpdate(doc, (copy) => copy.getMap(LIFECYCLE_ROOT).delete(key));
}
