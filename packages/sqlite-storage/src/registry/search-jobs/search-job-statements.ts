import { randomUUID } from 'node:crypto';
import type { BrainTransaction } from '../../db/contract.ts';
import { jsonArrayBatches } from '../../db/json-batches.ts';

export const SEARCH_JOB_MAX_ATTEMPTS = 8;
export const SEARCH_JOB_QUARANTINE_MS = 3_600_000;

function leaseBackoffMs(attempts: number): number {
  return Math.min(300_000, Math.max(30_000, 1_000 * 2 ** attempts));
}

function retryBackoffMs(attempts: number): number {
  return Math.min(300_000, 1_000 * 2 ** Math.min(attempts, 8));
}

export interface SearchJobRef {
  readonly docId: string;
  readonly generation: string;
}

export type SearchJobClaim = 'leased' | 'quarantined';

export function sqlEnqueueSearchJob(
  tx: BrainTransaction,
  job: {
    readonly docId: string;
    readonly epoch: string;
    readonly throughSeq: number;
    readonly now: number;
    readonly availableAt: number;
    readonly deadline: number;
  },
): void {
  tx.wrote('search-job');
  tx.query(
    `INSERT INTO search_jobs(doc_id,epoch,through_seq,generation,available_at,deadline,attempts)
     VALUES($1,$2,$3,$4,$6,$7,0) ON CONFLICT(doc_id) DO UPDATE SET
     epoch=excluded.epoch,through_seq=CASE WHEN search_jobs.epoch=excluded.epoch THEN MAX(search_jobs.through_seq,excluded.through_seq) ELSE excluded.through_seq END,generation=excluded.generation,
     available_at=CASE WHEN search_jobs.attempts>$8 THEN search_jobs.available_at WHEN search_jobs.deadline<=$5 THEN excluded.available_at ELSE MIN(search_jobs.deadline,excluded.available_at) END,
     deadline=CASE WHEN search_jobs.deadline<=$5 THEN excluded.deadline ELSE search_jobs.deadline END`,
    [
      job.docId,
      job.epoch,
      job.throughSeq,
      randomUUID(),
      job.now,
      job.availableAt,
      job.deadline,
      SEARCH_JOB_MAX_ATTEMPTS,
    ],
  );
}

export function sqlEnqueueSearchJobs(
  tx: BrainTransaction,
  jobs: readonly { readonly docId: string; readonly epoch: string; readonly throughSeq: number }[],
  timing: { readonly now: number; readonly availableAt: number; readonly deadline: number },
): void {
  if (jobs.length === 0) return;
  tx.wrote('search-job');
  for (const batch of jsonArrayBatches(
    jobs.map((job) => [job.docId, job.epoch, job.throughSeq, randomUUID()]),
  ))
    tx.query(
      `INSERT INTO search_jobs(doc_id,epoch,through_seq,generation,available_at,deadline,attempts)
       SELECT j.value ->> 0, j.value ->> 1, j.value ->> 2, j.value ->> 3, $3, $4, 0 FROM json_each($1) j WHERE true
       ON CONFLICT(doc_id) DO UPDATE SET
       epoch=excluded.epoch,through_seq=CASE WHEN search_jobs.epoch=excluded.epoch THEN MAX(search_jobs.through_seq,excluded.through_seq) ELSE excluded.through_seq END,generation=excluded.generation,
       available_at=CASE WHEN search_jobs.attempts>$5 THEN search_jobs.available_at WHEN search_jobs.deadline<=$2 THEN excluded.available_at ELSE MIN(search_jobs.deadline,excluded.available_at) END,
       deadline=CASE WHEN search_jobs.deadline<=$2 THEN excluded.deadline ELSE search_jobs.deadline END`,
      [batch, timing.now, timing.availableAt, timing.deadline, SEARCH_JOB_MAX_ATTEMPTS],
    );
}

export function sqlClaimSearchJob(
  tx: BrainTransaction,
  job: { readonly docId: string; readonly attempts: number },
  now: number,
): SearchJobClaim {
  tx.wrote('search-job');
  if (job.attempts === SEARCH_JOB_MAX_ATTEMPTS) {
    tx.query('UPDATE search_jobs SET available_at=?,attempts=? WHERE doc_id=?', [
      now + SEARCH_JOB_QUARANTINE_MS,
      SEARCH_JOB_MAX_ATTEMPTS + 1,
      job.docId,
    ]);
    return 'quarantined';
  }
  const attempts = Math.min(job.attempts + 1, SEARCH_JOB_MAX_ATTEMPTS);
  tx.query('UPDATE search_jobs SET available_at=?,attempts=? WHERE doc_id=?', [
    now + leaseBackoffMs(attempts),
    attempts,
    job.docId,
  ]);
  return 'leased';
}

export function sqlFinishSearchJob(tx: BrainTransaction, job: SearchJobRef): void {
  tx.wrote('search-job');
  tx.query('DELETE FROM search_jobs WHERE doc_id=? AND generation=?', [job.docId, job.generation]);
  tx.query('UPDATE search_jobs SET attempts=0 WHERE doc_id=?', [job.docId]);
}

export function sqlRetrySearchJob(
  tx: BrainTransaction,
  job: SearchJobRef & { readonly attempts: number },
  now: number,
): void {
  tx.wrote('search-job');
  tx.query('UPDATE search_jobs SET available_at=? WHERE doc_id=? AND generation=?', [
    now + retryBackoffMs(job.attempts),
    job.docId,
    job.generation,
  ]);
}
