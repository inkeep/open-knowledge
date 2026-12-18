import { expect, test } from 'vitest';
import * as Y from 'yjs';
import { encodeEpochCarrier, epochCarrierClientId } from './epoch-carrier.ts';

const EPOCH = '0c4f2d1e-5a6b-4c7d-8e9f-a0b1c2d3e4f5';

test('the stamp client of a uuid document is the one stored documents were stamped with', () => {
  expect(epochCarrierClientId('9d428151-cd9d-4863-96e9-9c2760565891', EPOCH)).toBe(2774117487);
});

test('a doc_ document derives its own stamp client and is stamped by it alone', () => {
  const clientId = epochCarrierClientId('doc_4x8a0n3kcx91hsdtcw4xg5cp4h', EPOCH);

  expect(clientId).toBe(255014512);
  const stamped = new Y.Doc();
  Y.applyUpdate(stamped, encodeEpochCarrier('doc_4x8a0n3kcx91hsdtcw4xg5cp4h', EPOCH));
  expect(stamped.getMap('lifecycle').toJSON()).toEqual({
    epoch: EPOCH,
    docId: 'doc_4x8a0n3kcx91hsdtcw4xg5cp4h',
  });
  expect([...Y.decodeStateVector(Y.encodeStateVector(stamped)).keys()]).toEqual([clientId]);
});
