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
  documentPath: string,
  outcome: ReconcileOutcome,
  site: ReconcileCheckSite,
): void {
  if (outcome.kind !== 'refused' || outcome.reason !== 'check-failed') return;
  incrementReconcileCheckFailed();
  getLogger('reconcile').warn(
    { documentPath, site, failure: outcome.failure },
    `[reconcile] ${site} ${documentPath} merge output failed the fidelity check (${outcome.failure.check})`,
  );
}

export function reportReconcileBothKept(
  documentPath: string,
  kept: readonly KeptBlockPair[],
  site: ReconcileCheckSite,
): void {
  const counts = countKeptBlocks(kept);
  incrementReconcileBothKept(counts.duplicated);
  getLogger('reconcile').info(
    { documentPath, site, ...counts },
    `[reconcile] ${site} ${documentPath} kept both versions of ${counts.duplicated} block(s), restored ${counts.restoredDeletedHere} block(s) deleted here and ${counts.restoredDeletedOutside} block(s) deleted outside`,
  );
}

export function reportReconcileKeptLive(
  documentPath: string,
  reason: ReconcileRefusalReason,
  site: ReconcileCheckSite,
): void {
  incrementReconcileKeptLive();
  getLogger('reconcile').warn(
    { documentPath, site, reason },
    `[reconcile] ${site} ${documentPath} could not be merged (${reason}); the live version stays and the other version was not kept`,
  );
}

export function reportOlderCopyKeptOut(documentPath: string, site: ReconcileCheckSite): void {
  incrementStaleExternalWriteRefused();
  getLogger('reconcile').info(
    { documentPath, site, reason: 'older-copy' },
    `[reconcile] ${site} ${documentPath} is an older copy of a version replaced in the last 30 minutes; the newer version stays and the older copy was not kept`,
  );
}
