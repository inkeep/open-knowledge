import { expect, test } from 'vitest';
import * as Y from 'yjs';
import { epochCarrierClientId } from './replay.ts';

const EPOCH = '0c4f2d1e-5a6b-4c7d-8e9f-a0b1c2d3e4f5';

test('the stamp client of a uuid document is the one stored documents were stamped with', () => {
  expect(epochCarrierClientId('9d428151-cd9d-4863-96e9-9c2760565891', EPOCH)).toBe(2774117487);
});

test('a doc_ document derives its own stamp client, a valid Yjs client id', () => {
  const clientId = epochCarrierClientId('doc_4x8a0n3kcx91hsdtcw4xg5cp4h', EPOCH);

  expect(clientId).toBe(255014512);
  const carrier = new Y.Doc();
  carrier.clientID = clientId;
  carrier.getMap('lifecycle').set('docId', 'doc_4x8a0n3kcx91hsdtcw4xg5cp4h');
  const stamped = new Y.Doc();
  Y.applyUpdate(stamped, Y.encodeStateAsUpdate(carrier));
  expect(stamped.getMap('lifecycle').get('docId')).toBe('doc_4x8a0n3kcx91hsdtcw4xg5cp4h');
  expect([...Y.decodeStateVector(Y.encodeStateVector(stamped)).keys()]).toEqual([clientId]);
});
