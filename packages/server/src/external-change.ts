import { getLogger } from './logger.ts';
import {
  incrementReconcileBothKept,
  incrementReconcileCheckFailed,
  incrementReconcileKeptLive,
  incrementStaleExternalWriteRefused,
} from './metrics.ts';
import {
  countKeptBlocks,
  type KeptBlockPair,
  type ReconcileOutcome,
  type ReconcileRefusalReason,
} from './reconciliation.ts';

export { FILE_WATCHER_ORIGIN } from './disk-content-intake.ts';

type ReconcileCheckSite =
  | 'watcher'
  | 'agent-write'
  | 'branch-switch'
  | 'skill-store'
  | 'skill-intake'
  | 'skill-file-save';

export function reportReconcileCheckFailed(
  docName: string,
  outcome: ReconcileOutcome,
  site: ReconcileCheckSite,
): void {
  if (outcome.kind !== 'refused' || outcome.reason !== 'check-failed') return;
  incrementReconcileCheckFailed();
  getLogger('reconcile').warn(
    { docName, site, failure: outcome.failure },
    `[reconcile] ${site} ${docName} merge output failed the fidelity check (${outcome.failure.check})`,
  );
}

export function reportReconcileBothKept(
  docName: string,
  kept: readonly KeptBlockPair[],
  site: ReconcileCheckSite,
): void {
  const counts = countKeptBlocks(kept);
  incrementReconcileBothKept(counts.duplicated);
  getLogger('reconcile').info(
    { docName, site, ...counts },
    `[reconcile] ${site} ${docName} kept both versions of ${counts.duplicated} block(s), restored ${counts.restoredDeletedHere} block(s) deleted here and ${counts.restoredDeletedOutside} block(s) deleted outside`,
  );
}

export function reportReconcileKeptLive(
  docName: string,
  reason: ReconcileRefusalReason,
  site: ReconcileCheckSite,
): void {
  incrementReconcileKeptLive();
  getLogger('reconcile').warn(
    { docName, site, reason },
    `[reconcile] ${site} ${docName} could not be merged (${reason}); the live version stays and the other version was not kept`,
  );
}

export function reportOlderCopyKeptOut(docName: string, site: ReconcileCheckSite): void {
  incrementStaleExternalWriteRefused();
  getLogger('reconcile').info(
    { docName, site, reason: 'older-copy' },
    `[reconcile] ${site} ${docName} is an older copy of a version replaced in the last 30 minutes; the newer version stays and the older copy was not kept`,
  );
}
