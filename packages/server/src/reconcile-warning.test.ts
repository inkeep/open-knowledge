import { describe, expect, test } from 'vitest';
import { buildReconcileWarning } from './reconcile-warning.ts';

describe('buildReconcileWarning', () => {
  const reconciled = { reconciled: true, baseBytes: 10, diskBytes: 14 } as const;

  test('asks for a re-read only on the both-kept and kept-live outcomes', () => {
    expect(
      buildReconcileWarning({ ...reconciled, mergeOutcome: 'merged' })?.nextStep,
    ).toBeUndefined();
    expect(
      buildReconcileWarning({ ...reconciled, mergeOutcome: 'clean' })?.nextStep,
    ).toBeUndefined();
    expect(
      buildReconcileWarning({
        ...reconciled,
        mergeOutcome: 'both-kept',
        keptBlocks: { duplicated: 1, restoredDeletedHere: 0, restoredDeletedOutside: 0 },
      })?.nextStep,
    ).toBe('re-read');
    expect(buildReconcileWarning({ ...reconciled, mergeOutcome: 'kept-live' })?.nextStep).toBe(
      're-read',
    );
    expect(
      buildReconcileWarning({ reconciled: false, baseBytes: 0, diskBytes: 0 }),
    ).toBeUndefined();
  });

  const bothKept = (
    duplicated: number,
    restoredDeletedHere: number,
    restoredDeletedOutside: number,
  ) =>
    buildReconcileWarning({
      ...reconciled,
      mergeOutcome: 'both-kept',
      keptBlocks: { duplicated, restoredDeletedHere, restoredDeletedOutside },
    });

  test('duplicates only: names the duplicate and asks to remove it', () => {
    const warning = bothKept(2, 0, 0);
    expect(warning).toMatchObject({
      duplicatedBlocks: 2,
      restoredDeletedHere: 0,
      restoredDeletedOutside: 0,
    });
    expect(warning?.hint).toBe(
      'An out-of-band edit changed 2 blocks also edited here, so both versions were kept: the version here first, the out-of-band version directly under it. Your write landed; do not retry it. Re-read the document (e.g. `exec("cat <path>")`) and, if your task calls for it, remove the duplicate with an ordinary edit.',
    );
  });

  test('a deletion here undone: names this side as the one whose deletion was undone', () => {
    const warning = bothKept(0, 1, 0);
    expect(warning).toMatchObject({ duplicatedBlocks: 0, restoredDeletedHere: 1 });
    expect(warning?.hint).toBe(
      'The deletion here of 1 block was undone because the out-of-band edit changed it: the out-of-band version was restored. Your write landed; do not retry it. Re-read the document (e.g. `exec("cat <path>")`) and, if your task calls for it, delete the restored block again with an ordinary edit.',
    );
  });

  test('an out-of-band deletion undone beside duplicates: both sentences, no invitation to delete', () => {
    const warning = bothKept(1, 0, 1);
    expect(warning).toMatchObject({ duplicatedBlocks: 1, restoredDeletedOutside: 1 });
    expect(warning?.hint).toBe(
      'An out-of-band edit changed 1 block also edited here, so both versions were kept: the version here first, the out-of-band version directly under it. The out-of-band deletion of 1 block edited here was undone: the version here was kept. Your write landed; do not retry it. Re-read the document (e.g. `exec("cat <path>")`) and, if your task calls for it, remove the duplicate with an ordinary edit.',
    );
  });
});
