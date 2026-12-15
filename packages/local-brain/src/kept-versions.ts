import type { ReconcileMergeOutcome } from '@inkeep/openknowledge-core';
import type { KeepBothOutcome } from '@inkeep/openknowledge-daemon';
import {
  countKeptBlocks,
  type KeptBlockCounts,
  reportOlderCopyKeptOut,
  reportReconcileBothKept,
  reportReconcileCheckFailed,
  reportReconcileKeptLive,
} from '@inkeep/openknowledge-server';
import type { BrainTransaction as ProjectTransaction } from '@inkeep/openknowledge-sqlite-storage/db/contract';
import { type KeptVersionTarget, recordKeptVersionNotice } from './document-notices.ts';

export type KeptVersionSite = 'watcher' | 'branch-switch' | 'agent-write';

export interface KeptVersions {
  readonly mergeOutcome: ReconcileMergeOutcome;
  readonly keptBlocks?: KeptBlockCounts;
  readonly report: () => void;
}

const NO_REPORT = (): void => undefined;

export const NOTHING_KEPT: KeptVersions = {
  mergeOutcome: 'clean',
  report: NO_REPORT,
};

export function noticeKeptVersions(
  tx: ProjectTransaction,
  document: KeptVersionTarget,
  outcome: Exclude<KeepBothOutcome, { kind: 'noop' }> | { readonly kind: 'older-copy' },
  site: KeptVersionSite,
): KeptVersions {
  switch (outcome.kind) {
    case 'clean':
      return NOTHING_KEPT;
    case 'merged': {
      if (outcome.kept.length === 0 && !outcome.propertiesKeptAside)
        return { mergeOutcome: 'merged', report: NO_REPORT };
      const counted = countKeptBlocks(outcome.kept);
      const keptBlocks: KeptBlockCounts = {
        ...counted,
        duplicated: counted.duplicated + (outcome.propertiesKeptAside ? 1 : 0),
      };
      recordKeptVersionNotice(tx, document, { kind: 'both_kept', kept: keptBlocks });
      return {
        mergeOutcome: 'both-kept',
        keptBlocks,
        report: () => reportReconcileBothKept(document.docName, outcome.kept, site),
      };
    }
    case 'kept-live': {
      const { reason } = outcome.refusal;
      return {
        mergeOutcome: 'kept-live',
        report: () => {
          reportReconcileCheckFailed(document.docName, outcome.refusal, site);
          reportReconcileKeptLive(document.docName, reason, site);
        },
      };
    }
    case 'older-copy':
      return {
        mergeOutcome: 'kept-live',
        report: () => reportOlderCopyKeptOut(document.docName, site),
      };
    case 'no-engine':
      return { mergeOutcome: 'kept-live', report: NO_REPORT };
  }
}
