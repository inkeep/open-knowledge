import type { StoredFileReason } from '@inkeep/openknowledge-core/schemas/api';
import type { UploadCallFailure, UploadRefusal } from '@inkeep/openknowledge-core/uploads';
import type { StorageRefusedLimit } from '@/lib/workspace-storage-refusal';

export interface CloudUploadLink {
  readonly path: string;
  readonly src: string;
  readonly deduped: boolean;
  readonly documentPath?: string;
  readonly storedFileReason?: StoredFileReason;
}

export type CloudUploadFailure =
  | { readonly kind: 'too-large'; readonly maxSize: number }
  | { readonly kind: 'unreadable' }
  | { readonly kind: 'refused'; readonly failure: UploadCallFailure }
  | { readonly kind: 'refusal'; readonly refusal: UploadRefusal }
  | { readonly kind: 'not-a-folder' }
  | { readonly kind: 'denied'; readonly access: 'permission' | 'sign-in' }
  | { readonly kind: 'out-of-storage'; readonly limit: StorageRefusedLimit }
  | { readonly kind: 'stayed-busy'; readonly failure: UploadCallFailure }
  | { readonly kind: 'digest-mismatch' }
  | { readonly kind: 'import-saved' }
  | { readonly kind: 'import-unconfirmed' }
  | { readonly kind: 'internal' };

export interface CreatedUpload {
  readonly uploadId: string;
  readonly path: string;
  readonly totalBytes: number;
}

export interface UploadBackoff {
  readonly sleeps: number;
}

export type QueuedReason = 'new' | 'rate-limited';

export type CloudUploadPhase =
  | { readonly kind: 'queued'; readonly notBefore: number; readonly reason: QueuedReason }
  | {
      readonly kind: 'creating';
      readonly backoff?: UploadBackoff;
      readonly importSent?: true;
      readonly retrying?: true;
    }
  | { readonly kind: 'cancelling'; readonly importSent?: true }
  | {
      readonly kind: 'uploading';
      readonly uploadId: string;
      readonly path: string;
      readonly bytesSent: number;
      readonly totalBytes: number;
      readonly backoff?: UploadBackoff;
    }
  | {
      readonly kind: 'completing';
      readonly uploadId: string;
      readonly path: string;
      readonly totalBytes: number;
      readonly backoff?: UploadBackoff;
    }
  | ({ readonly kind: 'done'; readonly afterListing: number } & CloudUploadLink)
  | {
      readonly kind: 'waiting';
      readonly retryAtMs: number;
      readonly wasRetrying?: true;
      readonly upload?: never;
    }
  | {
      readonly kind: 'waiting';
      readonly retryAtMs: number;
      readonly upload: CreatedUpload;
      readonly wasRetrying?: never;
    }
  | { readonly kind: 'failed'; readonly failure: CloudUploadFailure }
  | { readonly kind: 'cancelled'; readonly uploadId?: string; readonly path?: string }
  | { readonly kind: 'ended'; readonly uploadId: string; readonly path: string };

type SendingPhase = Extract<CloudUploadPhase, { kind: 'creating' | 'uploading' | 'completing' }>;

export interface CloudUploadJob {
  readonly id: string;
  readonly name: string;
  readonly folder?: string;
  readonly phase: CloudUploadPhase;
}

export type CloudUploadJobs = ReadonlyMap<string, CloudUploadJob>;

export type CloudUploadOutcome =
  | ({ readonly kind: 'done' } & CloudUploadLink)
  | { readonly kind: 'failed'; readonly failure: CloudUploadFailure }
  | { readonly kind: 'rate-limited'; readonly retryAfterMs: number }
  | { readonly kind: 'unreachable'; readonly retryAfterMs: number }
  | { readonly kind: 'aborted' };

export type CloudUploadEvent =
  | {
      readonly type: 'enqueued';
      readonly id: string;
      readonly name: string;
      readonly folder?: string;
      readonly at: number;
    }
  | {
      readonly type: 'refused-before-create';
      readonly id: string;
      readonly failure: CloudUploadFailure;
    }
  | { readonly type: 'started'; readonly id: string }
  | {
      readonly type: 'created';
      readonly id: string;
      readonly uploadId: string;
      readonly path: string;
      readonly totalBytes: number;
    }
  | {
      readonly type: 'progressed';
      readonly id: string;
      readonly bytesSent: number;
      readonly partsSent: number;
      readonly partCount: number;
    }
  | {
      readonly type: 'settled';
      readonly id: string;
      readonly outcome: CloudUploadOutcome;
      readonly at: number;
      readonly listing: number;
    }
  | { readonly type: 'cancel-requested'; readonly id: string }
  | { readonly type: 'retry-wait'; readonly id: string }
  | { readonly type: 'retry-wait-ended'; readonly id: string }
  | { readonly type: 'import-sent'; readonly id: string }
  | { readonly type: 'retired'; readonly id: string }
  | { readonly type: 'listing-applied'; readonly request: number }
  | { readonly type: 'reconnected'; readonly at: number }
  | { readonly type: 'page-hidden' };

function sendingPhase(phase: CloudUploadPhase): SendingPhase | undefined {
  switch (phase.kind) {
    case 'creating':
    case 'uploading':
    case 'completing':
      return phase;
    case 'queued':
    case 'cancelling':
    case 'done':
    case 'waiting':
    case 'failed':
    case 'cancelled':
    case 'ended':
      return undefined;
    default: {
      const exhaustive: never = phase;
      return exhaustive;
    }
  }
}

export function isActiveUploadPhase(phase: CloudUploadPhase): boolean {
  return phase.kind === 'cancelling' || sendingPhase(phase) !== undefined;
}

export function isPendingUploadPhase(phase: CloudUploadPhase): boolean {
  return phase.kind === 'queued' || phase.kind === 'waiting' || sendingPhase(phase) !== undefined;
}

export function createdUploadOf(phase: CloudUploadPhase): CreatedUpload | undefined {
  switch (phase.kind) {
    case 'uploading':
    case 'completing':
      return { uploadId: phase.uploadId, path: phase.path, totalBytes: phase.totalBytes };
    case 'waiting':
      return phase.upload;
    default:
      return undefined;
  }
}

function backoffOf(phase: SendingPhase): { readonly backoff?: UploadBackoff } {
  return phase.backoff === undefined ? {} : { backoff: phase.backoff };
}

function withBackoff(phase: SendingPhase, backoff: UploadBackoff | undefined): SendingPhase {
  const { backoff: _previous, ...rest } = phase;
  return backoff === undefined ? rest : { ...rest, backoff };
}

function asRetry(phase: SendingPhase): SendingPhase {
  if (phase.kind !== 'creating') return phase;
  const { importSent: _sent, ...rest } = phase;
  return { ...rest, retrying: true };
}

function isCreateRetry(phase: CloudUploadPhase): boolean {
  switch (phase.kind) {
    case 'queued':
      return phase.reason === 'rate-limited';
    case 'creating':
      return phase.retrying === true;
    case 'waiting':
      return phase.wasRetrying === true;
    default:
      return false;
  }
}

function isSettledPhase(phase: CloudUploadPhase): boolean {
  return (
    phase.kind === 'done' ||
    phase.kind === 'failed' ||
    phase.kind === 'cancelled' ||
    phase.kind === 'ended'
  );
}

function withoutDoneAt(jobs: CloudUploadJobs, path: string, keep: string): CloudUploadJobs {
  let next: Map<string, CloudUploadJob> | undefined;
  for (const job of jobs.values()) {
    if (job.id === keep || job.phase.kind !== 'done' || job.phase.path !== path) continue;
    next ??= new Map(jobs);
    next.delete(job.id);
  }
  return next ?? jobs;
}

function uploadingFrom(
  upload: CreatedUpload,
  carried: { readonly backoff?: UploadBackoff } = {},
): CloudUploadPhase {
  return { kind: 'uploading', ...upload, bytesSent: 0, ...carried };
}

function withJob(jobs: CloudUploadJobs, job: CloudUploadJob): CloudUploadJobs {
  const next = new Map(jobs);
  next.set(job.id, job);
  return next;
}

function settledPhase(
  phase: CloudUploadPhase,
  outcome: CloudUploadOutcome,
  at: number,
  listing: number,
): CloudUploadPhase {
  if (outcome.kind === 'done') return { ...outcome, afterListing: listing };
  if (outcome.kind === 'failed') return { kind: 'failed', failure: outcome.failure };
  if (outcome.kind === 'rate-limited')
    return { kind: 'queued', notBefore: at + outcome.retryAfterMs, reason: 'rate-limited' };
  const upload = createdUploadOf(phase);
  if (outcome.kind === 'unreachable') {
    const retryAtMs = at + outcome.retryAfterMs;
    if (upload !== undefined) return { kind: 'waiting', retryAtMs, upload };
    return isCreateRetry(phase)
      ? { kind: 'waiting', retryAtMs, wasRetrying: true }
      : { kind: 'waiting', retryAtMs };
  }
  if (upload !== undefined)
    return { kind: 'cancelled', uploadId: upload.uploadId, path: upload.path };
  return { kind: 'cancelled' };
}

export function reduceCloudUploads(
  jobs: CloudUploadJobs,
  event: CloudUploadEvent,
): CloudUploadJobs {
  if (event.type === 'page-hidden') {
    let next: Map<string, CloudUploadJob> | undefined;
    for (const job of jobs.values()) {
      if (!isPendingUploadPhase(job.phase)) continue;
      const upload = createdUploadOf(job.phase);
      if (upload === undefined) continue;
      next ??= new Map(jobs);
      next.set(job.id, {
        ...job,
        phase: { kind: 'ended', uploadId: upload.uploadId, path: upload.path },
      });
    }
    return next ?? jobs;
  }
  if (event.type === 'reconnected') {
    let next: Map<string, CloudUploadJob> | undefined;
    for (const job of jobs.values()) {
      if (job.phase.kind !== 'waiting' || job.phase.retryAtMs <= event.at) continue;
      next ??= new Map(jobs);
      next.set(job.id, { ...job, phase: { ...job.phase, retryAtMs: event.at } });
    }
    return next ?? jobs;
  }
  if (event.type === 'listing-applied') {
    let next: Map<string, CloudUploadJob> | undefined;
    for (const job of jobs.values()) {
      if (job.phase.kind !== 'done' || job.phase.afterListing >= event.request) continue;
      next ??= new Map(jobs);
      next.delete(job.id);
    }
    return next ?? jobs;
  }
  if (event.type === 'enqueued')
    return withJob(jobs, {
      id: event.id,
      name: event.name,
      ...(event.folder === undefined ? {} : { folder: event.folder }),
      phase: { kind: 'queued', notBefore: event.at, reason: 'new' },
    });
  const job = jobs.get(event.id);
  if (job === undefined) return jobs;
  const phase = job.phase;
  switch (event.type) {
    case 'refused-before-create':
      return phase.kind === 'queued'
        ? withJob(jobs, { ...job, phase: { kind: 'failed', failure: event.failure } })
        : jobs;
    case 'started':
      if (phase.kind === 'waiting' && phase.upload !== undefined)
        return withJob(jobs, { ...job, phase: uploadingFrom(phase.upload) });
      if (phase.kind !== 'queued' && phase.kind !== 'waiting') return jobs;
      return withJob(jobs, {
        ...job,
        phase: isCreateRetry(phase) ? { kind: 'creating', retrying: true } : { kind: 'creating' },
      });
    case 'created': {
      const created: CreatedUpload = {
        uploadId: event.uploadId,
        path: event.path,
        totalBytes: event.totalBytes,
      };
      const createdFrom = (sending: SendingPhase): CloudUploadJobs =>
        withJob(withoutDoneAt(jobs, event.path, event.id), {
          ...job,
          phase: uploadingFrom(created, backoffOf(sending)),
        });
      if (phase.kind === 'creating') return createdFrom(phase);
      return phase.kind === 'uploading' && phase.uploadId !== event.uploadId
        ? createdFrom(phase)
        : jobs;
    }
    case 'import-sent':
      return phase.kind === 'creating' && phase.importSent !== true
        ? withJob(jobs, { ...job, phase: { ...phase, importSent: true } })
        : jobs;
    case 'progressed':
      if (phase.kind !== 'uploading') return jobs;
      return withJob(jobs, {
        ...job,
        phase:
          event.partsSent >= event.partCount
            ? {
                kind: 'completing',
                uploadId: phase.uploadId,
                path: phase.path,
                totalBytes: phase.totalBytes,
                ...backoffOf(phase),
              }
            : { ...phase, bytesSent: event.bytesSent },
      });
    case 'retry-wait': {
      const sending = sendingPhase(phase);
      if (sending === undefined) return jobs;
      return withJob(jobs, {
        ...job,
        phase: withBackoff(asRetry(sending), {
          sleeps: (sending.backoff?.sleeps ?? 0) + 1,
        }),
      });
    }
    case 'retry-wait-ended': {
      const sending = sendingPhase(phase);
      if (sending?.backoff === undefined) return jobs;
      const sleeps = sending.backoff.sleeps - 1;
      return withJob(jobs, {
        ...job,
        phase: withBackoff(sending, sleeps > 0 ? { sleeps } : undefined),
      });
    }
    case 'cancel-requested': {
      if (phase.kind === 'queued') return withJob(jobs, { ...job, phase: { kind: 'cancelled' } });
      if (phase.kind === 'creating')
        return withJob(jobs, {
          ...job,
          phase:
            phase.importSent === true
              ? { kind: 'cancelling', importSent: true }
              : { kind: 'cancelling' },
        });
      if (phase.kind !== 'uploading' && phase.kind !== 'waiting') return jobs;
      const upload = createdUploadOf(phase);
      return withJob(jobs, {
        ...job,
        phase:
          upload === undefined
            ? { kind: 'cancelled' }
            : { kind: 'cancelled', uploadId: upload.uploadId, path: upload.path },
      });
    }
    case 'settled':
      if (phase.kind === 'cancelling')
        return withJob(jobs, { ...job, phase: { kind: 'cancelled' } });
      if (!isPendingUploadPhase(phase)) return jobs;
      return withJob(
        event.outcome.kind === 'done' ? withoutDoneAt(jobs, event.outcome.path, event.id) : jobs,
        { ...job, phase: settledPhase(phase, event.outcome, event.at, event.listing) },
      );
    case 'retired': {
      if (!isSettledPhase(phase)) return jobs;
      const next = new Map(jobs);
      next.delete(event.id);
      return next;
    }
    default: {
      const exhaustive: never = event;
      return exhaustive;
    }
  }
}

export function joinFolder(folder: string, name: string): string {
  return folder === '' ? name : `${folder}/${name}`;
}

function isRetrying(phase: CloudUploadPhase): boolean {
  if (phase.kind !== 'waiting' && isCreateRetry(phase)) return true;
  return sendingPhase(phase)?.backoff !== undefined;
}

export function landedPathOf(phase: CloudUploadPhase): string | undefined {
  return phase.kind === 'done' ? phase.path : createdUploadOf(phase)?.path;
}

function jobPath(job: CloudUploadJob): string | undefined {
  return (
    landedPathOf(job.phase) ??
    (job.folder === undefined ? undefined : joinFolder(job.folder, job.name))
  );
}

function pathsOfJobs(
  jobs: CloudUploadJobs,
  counts: (phase: CloudUploadPhase) => boolean,
): ReadonlySet<string> {
  const paths = new Set<string>();
  for (const job of jobs.values()) {
    if (!counts(job.phase)) continue;
    const path = jobPath(job);
    if (path !== undefined) paths.add(path);
  }
  return paths;
}

export function cloudUploadOwnedPaths(jobs: CloudUploadJobs): ReadonlySet<string> {
  return pathsOfJobs(jobs, (phase) => phase.kind === 'done' || isPendingUploadPhase(phase));
}

export function cloudUploadWaitingPaths(jobs: CloudUploadJobs): ReadonlySet<string> {
  return pathsOfJobs(jobs, (phase) => phase.kind === 'waiting' || isRetrying(phase));
}

export function cloudUploadRetryingPaths(jobs: CloudUploadJobs): ReadonlySet<string> {
  return pathsOfJobs(jobs, isRetrying);
}
