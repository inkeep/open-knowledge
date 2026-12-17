import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { afterAll, expect, test } from 'vitest';
import type { FolderSyncRegisteredOperation } from '../storage/folder-sync-store.ts';
import {
  createFolderSyncFinalizeVerification,
  FOLDER_SYNC_CHECK_LEASE_MS,
  type FolderSyncFinalizeSnapshot,
  type FolderSyncFinalizeVerdict,
  type FolderSyncFinalizeVerification,
} from './finalize-verification.ts';

setFlagsFromString('--expose-gc');
const collectGarbage = runInNewContext('gc') as () => void;
afterAll(() => setFlagsFromString('--no-expose-gc'));

async function collectAfterTurns(): Promise<void> {
  for (let turn = 0; turn < 3; turn += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    collectGarbage();
  }
}

function snapshot(batchId: string): FolderSyncFinalizeSnapshot {
  return {
    brainId: 'brain',
    principalId: 'owner',
    bindingId: 'binding',
    incarnationId: 'incarnation',
    batchId,
    manifestHash: `sha256:${'0'.repeat(64)}`,
    pagesReceived: 1,
  };
}

const mismatch = async (): Promise<FolderSyncFinalizeVerdict> => ({ kind: 'mismatch' });

function verificationAt(clock: { now: number }): FolderSyncFinalizeVerification {
  return createFolderSyncFinalizeVerification({ monotonicNow: () => clock.now });
}

async function abandonPreparedCheck(
  verification: FolderSyncFinalizeVerification,
  batchId: string,
): Promise<WeakRef<readonly FolderSyncRegisteredOperation[]>> {
  const operations: FolderSyncRegisteredOperation[] = [];
  const check = verification.check(snapshot(batchId), async () => ({
    kind: 'prepared',
    pages: 1,
    operations,
  }));
  if (check.kind !== 'leading') throw new Error(`Expected a leading check, got ${check.kind}`);
  await check.verdict;
  return new WeakRef(operations);
}

test('a prepared verdict whose leader never releases it is let go once its lease has run out', async () => {
  const clock = { now: 0 };
  const verification = verificationAt(clock);
  const abandoned = await abandonPreparedCheck(verification, 'abandoned');
  await collectAfterTurns();
  expect(abandoned.deref()).toBeDefined();
  clock.now += FOLDER_SYNC_CHECK_LEASE_MS;
  expect(verification.check(snapshot('next'), mismatch).kind).toBe('leading');
  await collectAfterTurns();
  expect(abandoned.deref()).toBeUndefined();
});

test('a finalize of the same snapshot joins a settled check its leader has not released while the lease runs', async () => {
  const clock = { now: 0 };
  const verification = verificationAt(clock);
  const leading = verification.check(snapshot('committing'), async () => ({
    kind: 'prepared',
    pages: 1,
    operations: [],
  }));
  if (leading.kind !== 'leading') throw new Error(`Expected a leading check, got ${leading.kind}`);
  const prepared = await leading.verdict;
  clock.now += FOLDER_SYNC_CHECK_LEASE_MS - 1;
  expect(verification.check(snapshot('other'), mismatch).kind).toBe('leading');
  const again = verification.check(snapshot('committing'), mismatch);
  expect(again.kind).toBe('joined');
  if (again.kind !== 'joined') return;
  expect(await again.verdict).toBe(prepared);
});

test('a check that settles after its lease ran out leaves the slot with the check that replaced it', async () => {
  const clock = { now: 0 };
  const verification = verificationAt(clock);
  const stalled = Promise.withResolvers<FolderSyncFinalizeVerdict>();
  const replacement = Promise.withResolvers<FolderSyncFinalizeVerdict>();
  expect(verification.check(snapshot('stalled'), () => stalled.promise).kind).toBe('leading');
  clock.now += FOLDER_SYNC_CHECK_LEASE_MS;
  expect(verification.check(snapshot('replacement'), () => replacement.promise).kind).toBe(
    'leading',
  );
  stalled.resolve({ kind: 'mismatch' });
  await stalled.promise;
  expect(verification.check(snapshot('stalled'), mismatch).kind).toBe('remembered');
  expect(verification.check(snapshot('third'), mismatch).kind).toBe('busy');
  replacement.resolve({ kind: 'mismatch' });
  await replacement.promise;
  expect(verification.check(snapshot('third'), mismatch).kind).toBe('leading');
});
