import {
  classifyOperationError,
  type OperationWork,
  traceDeferredOperation,
} from '@inkeep/openknowledge-server/operation-tracing';
import { type DocId, getLogger } from '@inkeep/openknowledge-server/storage-core';
import type { ArchiveStore } from '../archive/archive.ts';
import type { BrainDb, BrainTransaction } from '../db/contract.ts';
import { dbErrorFields } from '../db/error-fields.ts';
import {
  type ArchiveSealRun,
  type ArchiveSealSettings,
  type ArchiveSealStepObserver,
  sealArchive,
  sealShortfallFields,
} from './archive-seal.ts';
import {
  type ArchiveBackoff,
  type ArchiveBackoffSettings,
  DEFAULT_ARCHIVE_BACKOFF,
  DEFAULT_SEAL_THRESHOLDS,
  type SealThresholds,
} from './archive-settings.ts';
import {
  clearPassPacing,
  countsTowardGivingUp,
  endAttemptWithError,
  type PassError,
  type PassFailureSite,
  pacedUntilOf,
  pacedUntilSql,
  pacingLogFields,
  readPassPacing,
  recordPassOutage,
  reportedOutageFields,
} from './attempts.ts';
import { reportLogBlocked } from './blocked.ts';
import { holdLog, NEXT_HOLD_WAKE_SQL, readNextHoldWake, wakeDueHolds } from './log-state.ts';
import { readDueLogs } from './pending.ts';
import { applySealThresholds, sealThresholdsApplied } from './seal-thresholds.ts';
import { doclogSpanOutcome } from './span-outcome.ts';

const log = getLogger('sqlite-storage:seal');

export const SEAL_FAILED_EVENT = 'doclog.seal-failed';

interface SealDueQuery {
  readonly tables: readonly string[];
  readonly due: string;
  readonly params: readonly number[];
}

export function sealDueQuery(): SealDueQuery {
  return {
    tables: ['doc_log_state', 'docs', 'archive_pacing'],
    due: `SELECT MAX(
        (SELECT MIN(due) FROM (
          SELECT MIN(seal_due_at) AS due FROM doc_log_state WHERE seal_due_at IS NOT NULL
          UNION ALL ${NEXT_HOLD_WAKE_SQL})),
        COALESCE((${pacedUntilSql('seal')}), 0)) AS due`,
    params: [],
  };
}

export function readNextSealDue(tx: BrainTransaction): number | null {
  const query = sealDueQuery();
  const due = tx.query<{ due: number | null }>(query.due, query.params).rows[0]?.due;
  return due === null || due === undefined ? null : Number(due);
}

export type SealPass =
  | { readonly outcome: 'idle' }
  | { readonly outcome: 'waiting'; readonly retryAt: number }
  | {
      readonly outcome: 'ran';
      readonly docId: DocId;
      readonly epoch: string;
      readonly run: Exclude<ArchiveSealRun, { readonly outcome: 'backoff' | 'incomplete' }>;
    }
  | {
      readonly outcome: 'backed-off';
      readonly docId: DocId;
      readonly epoch: string;
      readonly cause: 'archive-unavailable';
      readonly backoff: ArchiveBackoff;
    }
  | {
      readonly outcome: 'backed-off';
      readonly docId: DocId;
      readonly epoch: string;
      readonly cause: 'seal-error' | 'seal-incomplete';
      readonly errors: number;
      readonly backoff: ArchiveBackoff;
    }
  | {
      readonly outcome: 'gave-up';
      readonly docId: DocId;
      readonly epoch: string;
      readonly cause: 'repeated-errors';
      readonly errors: number;
    };

export interface SealPassOptions {
  readonly db: Pick<BrainDb, 'transaction' | 'now'>;
  readonly archive: ArchiveStore;
  readonly brainId: string;
  readonly leaseKey: string;
  readonly thresholds?: SealThresholds;
  readonly backoff?: ArchiveBackoffSettings;
  readonly now?: () => number;
  readonly onStep?: ArchiveSealStepObserver;
  readonly settings?: ArchiveSealSettings;
}

export async function runSealPass(options: SealPassOptions): Promise<SealPass> {
  return traceDeferredOperation(
    'doclog.seal.pass',
    (work) => runSealPassInner(options, work),
    ({ outcome }) => ({ doclog_result: outcome, outcome: doclogSpanOutcome(outcome) }),
  );
}

async function runSealPassInner(options: SealPassOptions, work: OperationWork): Promise<SealPass> {
  const { db, brainId } = options;
  const now = options.now ?? db.now;
  const at = now();
  const thresholds = options.thresholds ?? DEFAULT_SEAL_THRESHOLDS;
  const read = () =>
    db.transaction(
      (tx) => ({
        applied: sealThresholdsApplied(tx, thresholds),
        pacing: readPassPacing(tx, brainId, 'seal'),
        due: readDueLogs(tx, at, 1)[0],
        wake: readNextHoldWake(tx),
      }),
      { mode: 'deferred' },
    );
  const backoffSettings = options.backoff ?? DEFAULT_ARCHIVE_BACKOFF;
  let planned = await read();
  const wakeDue = planned.wake !== null && planned.wake <= at;
  if (!planned.applied || wakeDue) {
    await work(() =>
      db.transaction(
        (tx) => {
          if (!planned.applied) applySealThresholds(tx, thresholds);
          if (wakeDue) wakeDueHolds(tx, at);
        },
        { mode: 'immediate' },
      ),
    );
    planned = await read();
  }
  const { pacing, due } = planned;
  const pacedUntil = pacedUntilOf(pacing);
  if (pacedUntil !== null && pacedUntil > at) return { outcome: 'waiting', retryAt: pacedUntil };
  if (due === undefined) return { outcome: 'idle' };
  const { docId, epoch } = due;
  const site = { brainId, pass: 'seal', docId, epoch } as const;
  let run: ArchiveSealRun;
  try {
    run = await work(() =>
      sealArchive({
        db,
        archive: options.archive,
        leaseKey: options.leaseKey,
        docId,
        epoch,
        now,
        onStep: options.onStep,
        settings: options.settings,
      }),
    );
  } catch (error) {
    const failed = await recordSealFailure(db, site, now(), backoffSettings).catch(
      (bookkeepingError: unknown) => {
        log.error(
          {
            event: SEAL_FAILED_EVENT,
            docId,
            epoch,
            error_kind: classifyOperationError(error),
            err: dbErrorFields(error),
            bookkeepingErr: dbErrorFields(bookkeepingError),
          },
          'document seal failed, and recording the failure failed too',
        );
        throw bookkeepingError;
      },
    );
    return settleSealFailure(failed, site, {
      cause: 'seal-error',
      fields: { error_kind: classifyOperationError(error), err: dbErrorFields(error) },
      gaveUpMessage: 'document seal failed again, so sealing gives the document up',
      backedOffMessage: 'document seal failed, so sealing backs off',
      blockedDetail: (errors) => `seal attempts ended in an error ${errors} times in a row`,
    });
  }
  if (run.outcome === 'incomplete') {
    const failed = await recordSealFailure(db, site, now(), backoffSettings);
    return settleSealFailure(failed, site, {
      cause: 'seal-incomplete',
      fields: sealShortfallFields(run.shortfall),
      gaveUpMessage:
        'document seal found incomplete receipts again, so sealing gives the document up',
      backedOffMessage: 'document seal found incomplete receipts, so sealing backs off',
      blockedDetail: (errors) => `seal commits found incomplete receipts ${errors} times in a row`,
    });
  }
  if (run.outcome === 'backoff') {
    const recorded = await db.transaction(
      (tx) => recordPassOutage(tx, site, now(), backoffSettings),
      { mode: 'immediate' },
    );
    const { backoff } = recorded;
    const outage = reportedOutageFields(recorded);
    if (outage !== null) {
      log.error(
        { event: SEAL_FAILED_EVENT, docId, epoch, ...outage },
        'the archive keeps answering unavailable, so sealing retries this document later',
      );
    }
    return { outcome: 'backed-off', docId, epoch, cause: 'archive-unavailable', backoff };
  }
  if (pacing !== null && run.outcome === 'committed') {
    await db.transaction((tx) => clearPassPacing(tx, brainId, 'seal'), { mode: 'immediate' });
  }
  return { outcome: 'ran', docId, epoch, run };
}

function settleSealFailure(
  failed: PassError,
  site: PassFailureSite,
  failure: {
    readonly cause: 'seal-error' | 'seal-incomplete';
    readonly fields: Readonly<Record<string, unknown>>;
    readonly gaveUpMessage: string;
    readonly backedOffMessage: string;
    readonly blockedDetail: (errors: number) => string;
  },
): SealPass {
  const { docId, epoch } = site;
  const { errors, backoff, pacing } = failed;
  const fields = {
    event: SEAL_FAILED_EVENT,
    docId,
    epoch,
    errors,
    ...pacingLogFields(pacing, countsTowardGivingUp(pacing)),
    ...failure.fields,
  };
  if (backoff === undefined) {
    log.error({ ...fields, blockCause: 'repeated-errors' }, failure.gaveUpMessage);
    reportLogBlocked({
      docId,
      epoch,
      cause: 'repeated-errors',
      detail: failure.blockedDetail(errors),
      errors,
    });
    return { outcome: 'gave-up', docId, epoch, cause: 'repeated-errors', errors };
  }
  log.error(
    { ...fields, failures: backoff.failures, retryAt: backoff.retryAt },
    failure.backedOffMessage,
  );
  return { outcome: 'backed-off', docId, epoch, cause: failure.cause, errors, backoff };
}

function recordSealFailure(
  db: Pick<BrainDb, 'transaction'>,
  site: PassFailureSite,
  failedAt: number,
  settings: ArchiveBackoffSettings,
): Promise<PassError> {
  return db.transaction(
    (tx) => {
      const failure = endAttemptWithError(tx, site, failedAt, settings);
      if (failure.backoff === undefined) {
        holdLog(tx, site.docId, site.epoch, 'repeated-errors', failure.pacing.failedAt);
      }
      return failure;
    },
    { mode: 'immediate' },
  );
}
