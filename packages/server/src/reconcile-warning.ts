import type { DiskEditReconciledWarning, ReconcileMergeOutcome } from '@inkeep/openknowledge-core';
import type { KeptBlockCounts } from './reconciliation.ts';

export interface ReconcileBeforeWriteResult {
  reconciled: boolean;
  baseBytes: number;
  diskBytes: number;
  mergeOutcome?: ReconcileMergeOutcome;
  keptBlocks?: KeptBlockCounts;
}

const RE_READ = 'Re-read the document (e.g. `exec("cat <path>")`)';

function blocks(count: number): string {
  return count === 1 ? '1 block' : `${count} blocks`;
}

function bothKeptHint(counts: KeptBlockCounts): string {
  const sentences: string[] = [];
  if (counts.duplicated > 0) {
    sentences.push(
      `An out-of-band edit changed ${blocks(counts.duplicated)} also edited here, so both versions were kept: the version here first, the out-of-band version directly under it.`,
    );
  }
  if (counts.restoredDeletedHere > 0) {
    sentences.push(
      `The deletion here of ${blocks(counts.restoredDeletedHere)} was undone because the out-of-band edit changed ${counts.restoredDeletedHere === 1 ? 'it' : 'them'}: the out-of-band version was restored.`,
    );
  }
  if (counts.restoredDeletedOutside > 0) {
    sentences.push(
      `The out-of-band deletion of ${blocks(counts.restoredDeletedOutside)} edited here was undone: the version here was kept.`,
    );
  }
  sentences.push('Your write landed; do not retry it.');
  const tidy = [
    ...(counts.duplicated > 0 ? ['remove the duplicate'] : []),
    ...(counts.restoredDeletedHere > 0 ? ['delete the restored block again'] : []),
  ];
  sentences.push(
    tidy.length > 0
      ? `${RE_READ} and, if your task calls for it, ${tidy.join(' or ')} with an ordinary edit.`
      : `${RE_READ} before continuing.`,
  );
  return sentences.join(' ');
}

function reconcileWarningHint(reconcile: ReconcileBeforeWriteResult): string {
  const outcome = reconcile.mergeOutcome;
  switch (outcome) {
    case 'merged':
      return 'An out-of-band edit was three-way merged into this document before your edit was applied on top; the merge may have interleaved content blocks. Re-read it (e.g. `exec("cat <path>")`) and review the combined result carefully before continuing.';
    case 'both-kept':
      return bothKeptHint(
        reconcile.keptBlocks ?? {
          duplicated: 1,
          restoredDeletedHere: 0,
          restoredDeletedOutside: 0,
        },
      );
    case 'kept-live':
      return 'An out-of-band edit to this file could not be merged safely, so the version here was kept and the out-of-band version was not kept. Your write landed; do not retry it. Re-read the document (e.g. `exec("cat <path>")`) before continuing.';
    case 'clean':
    case undefined:
      return 'An out-of-band edit was reconciled into this document before your edit was applied on top; the document now reflects that edit plus yours. Re-read it (e.g. `exec("cat <path>")`) to see the combined result before continuing.';
    default: {
      const unhandled: never = outcome;
      throw new Error(`unhandled merge outcome: ${String(unhandled)}`);
    }
  }
}

export function buildReconcileWarning(
  reconcile: ReconcileBeforeWriteResult,
): DiskEditReconciledWarning | undefined {
  if (!reconcile.reconciled) return undefined;
  const asksReRead =
    reconcile.mergeOutcome === 'both-kept' || reconcile.mergeOutcome === 'kept-live';
  return {
    kind: 'disk_edit_reconciled',
    intendedBytes: reconcile.baseBytes,
    actualBytes: reconcile.diskBytes,
    byteDelta: reconcile.diskBytes - reconcile.baseBytes,
    ...(reconcile.mergeOutcome ? { mergeOutcome: reconcile.mergeOutcome } : {}),
    ...(reconcile.keptBlocks === undefined
      ? {}
      : {
          duplicatedBlocks: reconcile.keptBlocks.duplicated,
          restoredDeletedHere: reconcile.keptBlocks.restoredDeletedHere,
          restoredDeletedOutside: reconcile.keptBlocks.restoredDeletedOutside,
        }),
    ...(asksReRead ? { nextStep: 're-read' as const } : {}),
    hint: reconcileWarningHint(reconcile),
  };
}
