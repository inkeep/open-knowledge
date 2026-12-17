import { causeOf } from '../public-api/errors/causes/index.ts';
import type { UnknownVariant } from '../public-api/response-union.ts';
import {
  currentUploadProblemType,
  type UploadChannel,
  type UploadCompleted,
  type UploadCompletedAsset,
  type UploadCreated,
  type UploadCreateRequest,
  type UploadDigest,
  type UploadExistingAsset,
  type UploadExistingDocument,
  type UploadProblemType,
} from '../schemas/api/uploads.ts';
import type { UploadCallFailure, UploadCallResult, UploadClient } from './client.ts';
import { sameUploadDigest, sha256Hex, uploadDigestOf } from './digest.ts';
import { type UploadPartRange, type UploadPlan, uploadPartRange } from './plan.ts';
import { UPLOAD_PROBLEM_CODES } from './problem-answer.ts';

export interface UploadPartSource {
  readonly size: number;
  readPart(range: UploadPartRange): Promise<Uint8Array<ArrayBuffer>>;
}

export interface UploadProgress {
  readonly uploadId: string;
  readonly bytesSent: number;
  readonly totalBytes: number;
  readonly partsSent: number;
  readonly partCount: number;
}

export interface UploadRetryPolicy {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly maxCapacityWaitMs: number;
}

export const DEFAULT_UPLOAD_RETRY_POLICY: UploadRetryPolicy = Object.freeze({
  maxAttempts: 5,
  baseDelayMs: 500,
  maxDelayMs: 30_000,
  maxCapacityWaitMs: 15 * 60_000,
});

export interface RunUploadOptions {
  readonly client: UploadClient;
  readonly source: UploadPartSource;
  readonly request: UploadCreateRequest;
  readonly idempotencyKey?: string;
  readonly channel?: UploadChannel;
  readonly requestId?: string;
  readonly agentHold?: boolean;
  readonly partSha256?: readonly string[];
  readonly signal?: AbortSignal;
  readonly onCreated?: (created: UploadCreated) => void;
  readonly onProgress?: (progress: UploadProgress) => void;
  readonly retry?: Partial<UploadRetryPolicy>;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly newIdempotencyKey?: () => string;
}

export type UploadPhase = 'create' | 'part' | 'complete';

export type RunUploadOutcome =
  | UnknownVariant
  | { readonly kind: 'completed'; readonly completed: UploadCompleted }
  | { readonly kind: 'deduped'; readonly deduped: UploadExistingAsset }
  | { readonly kind: 'existing-document'; readonly existing: UploadExistingDocument }
  | {
      readonly kind: 'refused';
      readonly phase: UploadPhase;
      readonly failure: UploadCallFailure;
      readonly uploadId?: string;
    }
  | { readonly kind: 'aborted'; readonly uploadId?: string }
  | {
      readonly kind: 'digest-mismatch';
      readonly uploadId: string;
      readonly expected: UploadDigest;
      readonly received: UploadDigest;
      readonly completed: UploadCompletedAsset;
    };

const UPLOAD_PROBLEM_RETRYABLE = {
  'urn:openknowledge:error:brain-action-credential': false,
  'urn:openknowledge:error:brain-action-permission': false,
  'urn:openknowledge:error:brain-action-superseded': false,
  'urn:openknowledge:error:brain-action-stale': true,
  'urn:openknowledge:error:invalid-request': false,
  'urn:openknowledge:error:content-mismatch': false,
  'urn:openknowledge:error:part-size-mismatch': false,
  'urn:openknowledge:error:forbidden': false,
  'urn:openknowledge:error:membership-unavailable': false,
  'urn:openknowledge:error:upload-not-found': false,
  'urn:openknowledge:error:upload-state-conflict': false,
  'urn:openknowledge:error:idempotency-key-reused': false,
  'urn:openknowledge:error:concurrent-operation': true,
  'urn:openknowledge:error:asset-uploading': true,
  'urn:openknowledge:error:asset-not-ready': false,
  'urn:openknowledge:error:asset-not-found': false,
  'urn:openknowledge:error:document-not-found': false,
  'urn:openknowledge:error:asset-name-refused': false,
  'urn:openknowledge:error:not-a-folder': false,
  'urn:openknowledge:error:reserved-document-name': false,
  'urn:openknowledge:error:document-already-exists': false,
  'urn:openknowledge:error:name-collision': false,
  'urn:openknowledge:error:asset-precondition-failed': false,
  'urn:openknowledge:error:precondition-required': false,
  'urn:openknowledge:error:file-too-large': false,
  'urn:openknowledge:error:unsupported-asset-type': false,
  'urn:openknowledge:error:rate-limited': true,
  'urn:openknowledge:error:brain-busy': true,
  'urn:openknowledge:error:sync-not-active': false,
  'urn:openknowledge:error:request-timeout': true,
  'urn:openknowledge:error:api-timeout': false,
  'urn:openknowledge:error:payload-too-large': false,
  'urn:openknowledge:error:brain-importing': true,
  'urn:openknowledge:error:principal-mismatch': false,
  'urn:openknowledge:error:upgrade-required': false,
  'urn:openknowledge:error:folder-sync-binding-not-current': false,
  'urn:openknowledge:error:folder-sync-operation-required': false,
  'urn:openknowledge:error:unknown-brain': false,
  'urn:openknowledge:error:api-unavailable': false,
  'urn:openknowledge:error:storage-full': false,
  'urn:openknowledge:error:storage-quota-exceeded': false,
  'urn:openknowledge:error:storage-limit-reached': false,
  'urn:openknowledge:error:storage-error': true,
  'urn:openknowledge:error:upload-page-link-unavailable': true,
  'urn:openknowledge:error:internal': false,
  'urn:openknowledge:error:brain-open-failed': false,
} as const satisfies Record<UploadProblemType, boolean>;

function isUploadProblemType(type: string): type is UploadProblemType {
  return Object.hasOwn(UPLOAD_PROBLEM_RETRYABLE, type);
}

function registeredRetry(type: string) {
  const current = currentUploadProblemType(type);
  return Object.hasOwn(UPLOAD_PROBLEM_CODES, current)
    ? causeOf(UPLOAD_PROBLEM_CODES[current as keyof typeof UPLOAD_PROBLEM_CODES])?.retryable
    : undefined;
}

export function isRetryableUploadProblem(type: string): boolean {
  const current = currentUploadProblemType(type);
  if (!isUploadProblemType(current)) return false;
  const registered = registeredRetry(current);
  return typeof registered === 'boolean' ? registered : UPLOAD_PROBLEM_RETRYABLE[current];
}

export function isRetryableUploadFailure(failure: UploadCallFailure): boolean {
  switch (failure.kind) {
    case 'network':
      return true;
    case 'unexpected':
    case 'problem':
      return failure.retryAfterMs !== undefined;
    case 'unserved':
      return false;
  }
}

function uploadAlreadyComplete(failure: UploadCallFailure): boolean {
  return (
    failure.kind === 'problem' &&
    failure.status === 409 &&
    failure.problem.type === 'urn:openknowledge:error:upload-state-conflict' &&
    failure.problem.state === 'complete'
  );
}

function completingElsewhere(failure: UploadCallFailure): boolean {
  return (
    failure.kind === 'problem' &&
    failure.problem.type === 'urn:openknowledge:error:upload-not-found' &&
    failure.retryAfterMs !== undefined
  );
}

function completedOrCompleting(failure: UploadCallFailure): boolean {
  return uploadAlreadyComplete(failure) || completingElsewhere(failure);
}

export function isCapacityWaitExhausted(outcome: RunUploadOutcome): boolean {
  return (
    outcome.kind === 'refused' &&
    outcome.phase !== 'create' &&
    outcome.failure.kind === 'problem' &&
    outcome.failure.problem.type === 'urn:openknowledge:error:rate-limited'
  );
}

export function isChangedWhileSent(outcome: RunUploadOutcome): boolean {
  return (
    outcome.kind === 'refused' &&
    outcome.phase !== 'create' &&
    outcome.failure.kind === 'problem' &&
    (outcome.failure.problem.type === 'urn:openknowledge:error:content-mismatch' ||
      outcome.failure.problem.type === 'urn:openknowledge:error:part-size-mismatch')
  );
}

class UploadAbortedError extends Error {
  constructor() {
    super('The upload was aborted');
    this.name = 'UploadAbortedError';
  }
}

export const abortableUploadSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new UploadAbortedError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new UploadAbortedError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });

type FailureHandling =
  | { readonly kind: 'capacity'; readonly floorMs: number }
  | { readonly kind: 'fault'; readonly hintedMs: number | undefined }
  | { readonly kind: 'final' };

function handlingOf(
  failure: UploadCallFailure,
  policy: UploadRetryPolicy,
  waitsOutCapacity: boolean,
  final?: (failure: UploadCallFailure) => boolean,
): FailureHandling {
  if (final?.(failure) || !isRetryableUploadFailure(failure)) return { kind: 'final' };
  const hintedMs =
    failure.kind === 'problem' || failure.kind === 'unexpected' ? failure.retryAfterMs : undefined;
  if (
    waitsOutCapacity &&
    failure.kind === 'problem' &&
    failure.problem.type === 'urn:openknowledge:error:rate-limited'
  )
    return { kind: 'capacity', floorMs: Math.max(policy.baseDelayMs, hintedMs ?? 0) };
  return { kind: 'fault', hintedMs };
}

export function jitteredUploadDelay(ceilingMs: number): number {
  return Math.round(ceilingMs * (1 - Math.random() / 2));
}

async function withRetries<T>(
  call: () => Promise<UploadCallResult<T>>,
  policy: UploadRetryPolicy,
  sleep: (ms: number) => Promise<void>,
  waitOutCapacityWhile?: () => boolean,
  final?: (failure: UploadCallFailure) => boolean,
): Promise<UploadCallResult<T>> {
  let faults = 0;
  let capacityWaits = 0;
  let capacityWaitedMs = 0;
  for (;;) {
    const result = await call();
    if (result.ok) return result;
    const handling = handlingOf(result, policy, waitOutCapacityWhile !== undefined, final);
    switch (handling.kind) {
      case 'final':
        return result;
      case 'capacity': {
        if (!waitOutCapacityWhile?.()) return result;
        capacityWaits++;
        const ceiling = Math.min(policy.maxDelayMs, handling.floorMs * 2 ** capacityWaits);
        const waitMs = Math.max(handling.floorMs, jitteredUploadDelay(ceiling));
        capacityWaitedMs += waitMs;
        if (capacityWaitedMs > policy.maxCapacityWaitMs) return result;
        await sleep(waitMs);
        if (!waitOutCapacityWhile()) return result;
        break;
      }
      case 'fault': {
        faults++;
        if (faults >= policy.maxAttempts) return result;
        const ceiling = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (faults - 1));
        await sleep(
          handling.hintedMs === undefined
            ? jitteredUploadDelay(ceiling)
            : Math.min(policy.maxDelayMs, handling.hintedMs),
        );
        break;
      }
      default: {
        const exhaustive: never = handling;
        return exhaustive;
      }
    }
  }
}

export interface UploadCallRetryOptions {
  readonly retry?: Partial<UploadRetryPolicy>;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly signal?: AbortSignal;
}

export function retryUploadCall<T>(
  call: () => Promise<UploadCallResult<T>>,
  options: UploadCallRetryOptions = {},
): Promise<UploadCallResult<T>> {
  const sleepFor = options.sleep ?? abortableUploadSleep;
  return withRetries(call, { ...DEFAULT_UPLOAD_RETRY_POLICY, ...options.retry }, (ms) =>
    sleepFor(ms, options.signal),
  );
}

function planOf(created: UploadCreated, size: number): UploadPlan {
  return { mode: created.mode, size, partSize: created.partSize, partCount: created.partCount };
}

function generatedKey(): string {
  return crypto.randomUUID();
}

export async function runUpload(options: RunUploadOptions): Promise<RunUploadOutcome> {
  const policy: UploadRetryPolicy = { ...DEFAULT_UPLOAD_RETRY_POLICY, ...options.retry };
  const signal = options.signal;
  const sleepFor = options.sleep ?? abortableUploadSleep;
  const sleep = (ms: number) => sleepFor(ms, signal);
  const aborted = (uploadId?: string): RunUploadOutcome =>
    uploadId === undefined ? { kind: 'aborted' } : { kind: 'aborted', uploadId };
  const idempotencyKey = options.idempotencyKey ?? (options.newIdempotencyKey ?? generatedKey)();
  let uploadId: string | undefined;
  try {
    if (signal?.aborted) return aborted();
    const created = await withRetries(
      () =>
        options.client.create(options.request, {
          idempotencyKey,
          ...(options.channel === undefined ? {} : { channel: options.channel }),
          ...(options.requestId === undefined ? {} : { requestId: options.requestId }),
          ...(options.agentHold === true ? { agentHold: true } : {}),
          ...(options.partSha256 === undefined ? {} : { partSha256: options.partSha256 }),
          ...(signal === undefined ? {} : { signal }),
        }),
      policy,
      sleep,
    );
    if (signal?.aborted)
      return aborted(created.ok && created.value.kind === 'upload' ? created.value.id : undefined);
    if (!created.ok) return { kind: 'refused', phase: 'create', failure: created };
    const upload = created.value;
    if (upload.kind === 'unknown') {
      if (created.status === 200) return upload;
      return {
        kind: 'refused',
        phase: 'create',
        failure: {
          kind: 'unexpected',
          status: created.status,
          body: JSON.stringify(upload.raw).slice(0, 2048),
        },
      };
    }
    if (upload.kind === 'existing_asset') return { kind: 'deduped', deduped: upload };
    if (upload.kind === 'existing_document') return { kind: 'existing-document', existing: upload };
    const currentId = upload.id;
    uploadId = currentId;
    options.onCreated?.(upload);
    const plan = planOf(upload, options.source.size);
    const partSha256s = new Map<number, string>();
    let alreadyComplete = false;
    let bytesSent = 0;
    const sendPart = async (
      partNumber: number,
      live: () => boolean,
    ): Promise<UploadCallFailure | undefined> => {
      const range = uploadPartRange(plan, partNumber);
      if (range === undefined) throw new RangeError(`part ${partNumber} is outside the plan`);
      const bytes = await options.source.readPart(range);
      const sha256 = await sha256Hex(bytes);
      if (!alreadyComplete) {
        const sent = await withRetries(
          () =>
            options.client.putPart(currentId, partNumber, bytes, {
              sha256,
              ...(signal === undefined ? {} : { signal }),
            }),
          policy,
          sleep,
          live,
          completedOrCompleting,
        );
        if (!sent.ok) {
          if (!completedOrCompleting(sent)) {
            partSha256s.set(partNumber, sha256);
            return sent;
          }
          alreadyComplete = true;
        }
      }
      partSha256s.set(partNumber, sha256);
      if (alreadyComplete) return;
      bytesSent += bytes.byteLength;
      options.onProgress?.({
        uploadId: currentId,
        bytesSent,
        totalBytes: plan.size,
        partsSent: partSha256s.size,
        partCount: plan.partCount,
      });
      return undefined;
    };
    const sendParts = async (
      partNumbers: readonly number[],
    ): Promise<UploadCallFailure | undefined> => {
      const queue = [...partNumbers];
      let refusal: UploadCallFailure | undefined;
      const live = () => refusal === undefined && !alreadyComplete && !signal?.aborted;
      const lane = async (): Promise<void> => {
        while ((refusal === undefined || alreadyComplete) && !signal?.aborted) {
          const next = queue.shift();
          if (next === undefined) return;
          const failed = await sendPart(next, live);
          if (failed !== undefined) refusal ??= failed;
        }
      };
      const lanes = Math.max(1, Math.min(upload.maxConcurrentParts, partNumbers.length));
      await Promise.all(Array.from({ length: lanes }, lane));
      return alreadyComplete ? undefined : refusal;
    };
    const allParts = Array.from({ length: plan.partCount }, (_, index) => index + 1);
    let pending: readonly number[] = allParts;
    for (let round = 0; ; round++) {
      const refusal = await sendParts(pending);
      if (signal?.aborted) return aborted(currentId);
      if (refusal !== undefined)
        return { kind: 'refused', phase: 'part', failure: refusal, uploadId: currentId };
      const result = await withRetries(
        () => options.client.complete(currentId, signal === undefined ? undefined : { signal }),
        policy,
        sleep,
        () => !signal?.aborted,
      );
      if (signal?.aborted) return aborted(currentId);
      if (!result.ok) {
        const missing =
          result.kind === 'problem' &&
          result.problem.type === 'urn:openknowledge:error:upload-state-conflict'
            ? result.problem.missingParts
            : undefined;
        if (missing !== undefined && missing.length > 0 && round < policy.maxAttempts) {
          for (const partNumber of missing) partSha256s.delete(partNumber);
          pending = missing;
          continue;
        }
        return { kind: 'refused', phase: 'complete', failure: result, uploadId: currentId };
      }
      const published = result.value.result;
      if (published.kind === 'asset') {
        const expected = await uploadDigestOf(
          plan.mode,
          allParts.map((partNumber) => partSha256s.get(partNumber) ?? ''),
          plan.partSize,
        );
        if (!sameUploadDigest(expected, published.digest))
          return {
            kind: 'digest-mismatch',
            uploadId: currentId,
            expected,
            received: published.digest,
            completed: { ...result.value, result: published },
          };
      }
      return { kind: 'completed', completed: result.value };
    }
  } catch (error) {
    if (error instanceof UploadAbortedError || signal?.aborted) return aborted(uploadId);
    throw error;
  }
}
