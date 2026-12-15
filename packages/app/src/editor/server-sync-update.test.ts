import { MessageType } from '@hocuspocus/provider';
import { LINEAGE_EPOCH_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import {
  createEncoder,
  toUint8Array,
  writeVarString,
  writeVarUint,
  writeVarUint8Array,
} from 'lib0/encoding';
import { expect, test } from 'vitest';
import { messageYjsSyncStep1, messageYjsSyncStep2, messageYjsUpdate } from 'y-protocols/sync';
import * as Y from 'yjs';
import {
  carriesOtherLineageEpoch,
  readServerSnapshot,
  readServerStateVector,
  readServerSyncUpdate,
} from './server-sync-update';

function frame(update: Uint8Array, type = MessageType.Sync, syncType = messageYjsSyncStep2) {
  const encoder = createEncoder();
  writeVarString(encoder, 'document');
  writeVarUint(encoder, type);
  writeVarUint(encoder, syncType);
  writeVarUint8Array(encoder, update);
  return toUint8Array(encoder);
}

test('returns the server handshake update without modifying its frame', () => {
  const doc = new Y.Doc();
  doc.getText('source').insert(0, 'server bytes');
  const update = Y.encodeStateAsUpdate(doc);
  const packet = frame(update);
  const original = new Uint8Array(packet);
  expect(readServerSyncUpdate(packet)).toMatchObject({ kind: 'snapshot', update });
  expect(packet).toEqual(original);
  doc.destroy();
});

test('an acknowledgement is not a document handshake', () => {
  expect(readServerSyncUpdate(frame(new Uint8Array([0, 0]), MessageType.SyncStatus))).toBeNull();
});

test('an ordinary document update is not the initial handshake', () => {
  expect(
    readServerSyncUpdate(frame(new Uint8Array([0, 0]), MessageType.Sync, messageYjsUpdate)),
  ).toMatchObject({ kind: 'update', update: new Uint8Array([0, 0]) });
});

test('only an exactly formed server step-one frame yields a state vector', () => {
  const server = new Y.Doc();
  try {
    server.getText('source').insert(0, 'server bytes');
    const vector = Y.encodeStateVector(server);
    const packet = frame(vector, MessageType.Sync, messageYjsSyncStep1);
    expect(readServerStateVector(packet)).toEqual(new Map([[server.clientID, 12]]));
    expect(readServerStateVector(frame(vector))).toBeNull();
    expect(readServerStateVector(new Uint8Array([...packet, 0]))).toBeNull();
  } finally {
    server.destroy();
  }
});

test.each([
  new Uint8Array(),
  new Uint8Array([0]),
  frame(new Uint8Array([1]), MessageType.Sync, messageYjsSyncStep1),
])('malformed server state vectors cannot certify receipt', (packet) =>
  expect(readServerStateVector(packet)).toBeNull(),
);

test.each([new Uint8Array(), new Uint8Array([0]), frame(new Uint8Array([1, 2, 3]))])(
  'malformed frames cannot certify a snapshot',
  (packet) => {
    expect(readServerSyncUpdate(packet)).toBeNull();
  },
);

function lineageUpdate(epoch: string): Uint8Array {
  const doc = new Y.Doc();
  doc.getMap('lifecycle').set(LINEAGE_EPOCH_KEY, epoch);
  doc.getText('source').insert(0, 'body');
  const update = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return update;
}

test('only the handshake snapshot is read as the server snapshot', () => {
  const update = lineageUpdate('epoch');
  expect(readServerSnapshot(frame(update))).toEqual(update);
  expect(readServerSnapshot(frame(update, MessageType.Sync, messageYjsUpdate))).toBeNull();
  expect(readServerSnapshot(frame(update, MessageType.SyncStatus))).toBeNull();
  expect(readServerSnapshot(new Uint8Array([0]))).toBeNull();
});

test('a snapshot assigning another lineage epoch carries another document', () => {
  expect(carriesOtherLineageEpoch(lineageUpdate('current'), 'replaced')).toBe(true);
  expect(carriesOtherLineageEpoch(lineageUpdate('current'), 'current')).toBe(false);
});

test('a snapshot without a lineage epoch, or unreadable bytes, carries no other document', () => {
  const doc = new Y.Doc();
  doc.getText('source').insert(0, 'collaborator edit');
  expect(carriesOtherLineageEpoch(Y.encodeStateAsUpdate(doc), 'current')).toBe(false);
  expect(carriesOtherLineageEpoch(new Uint8Array([1, 2, 3]), 'current')).toBe(false);
  doc.destroy();
});
