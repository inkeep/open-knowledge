import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core/constants/product';
import {
  publicApiChangeMayHaveApplied,
  publicApiErrorKindForStatus,
  publicApiGatewayErrorKind,
} from '@inkeep/openknowledge-core/public-api';
import {
  agentUploadKeyGenerations,
  agentUploadReplayStep,
  CLOUD_UPLOAD_AGENT_HOLD_MS,
  type RunUploadOutcome,
  type UploadCallFailure,
  type UploadClient,
  type UploadCompleted,
} from '@inkeep/openknowledge-core/uploads';
import { uploadProblemKind } from './generator/exit-codes.ts';

const CLOUD = DESKTOP_PRODUCTS.cloud.productName;
const PROBE_TIMEOUT_MS = 5_000;
const DISCARD_TIMEOUT_MS = 5_000;
const HOLD_EXPIRY = `it may show as uploading until ${CLOUD_UPLOAD_AGENT_HOLD_MS / 60_000} minutes pass with no part arriving, when it is discarded.`;
export const UNCONFIRMED_DISCARD = `${CLOUD} did not confirm the upload was discarded, so ${HOLD_EXPIRY}`;
export const UNANSWERED_RESERVATION = `${CLOUD} had not answered the upload yet, so if it reserved the file, ${HOLD_EXPIRY}`;

const EVERY_KEY_GENERATION_ENDED = {
  ok: false,
  kind: 'problem',
  status: 409,
  problem: {
    type: 'urn:openknowledge:error:upload-state-conflict',
    title: 'Every earlier upload of this file under its idempotency key has ended.',
    status: 409,
  },
} as const satisfies UploadCallFailure & { readonly ok: false };

function landedAnswer(uploadId: string, result: UploadCompleted['result']) {
  if (result.kind === 'unknown') return result;
  if (result.kind === 'asset')
    return result.asset === null
      ? undefined
      : {
          kind: 'existing_asset' as const,
          asset: result.asset,
          uploadId,
          requestId: null,
          pageUrl: null,
        };
  return result.document === null
    ? undefined
    : {
        kind: 'existing_document' as const,
        document: result.document,
        requestId: null,
        pageUrl: null,
      };
}

export function convergingClient(
  client: UploadClient,
  onLanded?: (result: UploadCompleted['result']) => void,
): UploadClient {
  return {
    ...client,
    async create(request, options = {}) {
      const signal = options.signal === undefined ? {} : { signal: options.signal };
      for (const idempotencyKey of agentUploadKeyGenerations(
        options.idempotencyKey ?? crypto.randomUUID(),
      )) {
        const created = await client.create(request, { ...options, idempotencyKey });
        if (!created.ok || created.value.kind !== 'upload') return created;
        const current = await client.get(created.value.id, signal);
        const ended =
          !current.ok &&
          current.kind === 'problem' &&
          current.problem.type === 'urn:openknowledge:error:upload-not-found';
        if (!current.ok && !ended) return current;
        switch (agentUploadReplayStep(current.ok ? current.value.status : 'not-found')) {
          case 'next':
            continue;
          case 'resume':
            return created;
          case 'complete': {
            const read = current.ok ? current.value.result : null;
            const landed =
              read === null
                ? await client.complete(created.value.id, signal)
                : { ok: true as const, status: current.status, value: { result: read } };
            if (!landed.ok) return landed;
            const value = landedAnswer(created.value.id, landed.value.result);
            if (value === undefined) continue;
            onLanded?.(landed.value.result);
            return { ok: true, status: landed.status, value };
          }
        }
      }
      return EVERY_KEY_GENERATION_ENDED;
    },
  };
}

function mayHaveCommitted(failure: UploadCallFailure): boolean {
  switch (failure.kind) {
    case 'network':
      return publicApiChangeMayHaveApplied({ source: 'transport', kind: 'network' });
    case 'unserved':
      return false;
    case 'unexpected':
      return publicApiChangeMayHaveApplied(
        failure.status < 300
          ? { source: 'api', kind: 'malformed-response', status: failure.status }
          : failure.status >= 500
            ? { source: 'gateway', kind: publicApiGatewayErrorKind(failure.status) }
            : { source: 'api', kind: publicApiErrorKindForStatus(failure.status) },
      );
    case 'problem':
      return publicApiChangeMayHaveApplied({
        source: 'api',
        kind: uploadProblemKind(failure.problem.type),
        status: failure.status,
      });
  }
}

function provesNothingCommitted(failure: UploadCallFailure): boolean {
  return (
    failure.kind === 'problem' &&
    failure.problem.type === 'urn:openknowledge:error:upload-state-conflict' &&
    (failure.problem.missingParts?.length ?? 0) > 0
  );
}

export function watchingCompletion(client: UploadClient): {
  readonly client: UploadClient;
  readonly completionMayHaveCommitted: () => boolean;
} {
  let committed = false;
  return {
    client: {
      ...client,
      async complete(uploadId, options) {
        const before = committed;
        committed = true;
        const answer = await client.complete(uploadId, options);
        if (!answer.ok)
          committed = provesNothingCommitted(answer) ? false : before || mayHaveCommitted(answer);
        return answer;
      },
    },
    completionMayHaveCommitted: () => committed,
  };
}

interface UnreadLanding {
  readonly path?: string;
  readonly src?: string;
}

type EarlyEnd =
  | { readonly kind: 'landed'; readonly landed: UploadCompleted }
  | { readonly kind: 'landed-unread'; readonly landed: UnreadLanding }
  | { readonly kind: 'ended'; readonly discarded: boolean }
  | { readonly kind: 'unanswered' };

const COMPLETE_REPLAYS = 2;

function alreadyDiscarded(failure: UploadCallFailure): boolean {
  return (
    failure.kind === 'problem' &&
    failure.problem.type === 'urn:openknowledge:error:upload-not-found'
  );
}

export async function discardEarly(
  client: UploadClient,
  uploadId: string | undefined,
): Promise<boolean> {
  if (uploadId === undefined) return true;
  const discarded = await client.delete(uploadId, {
    signal: AbortSignal.timeout(DISCARD_TIMEOUT_MS),
  });
  return discarded.ok || alreadyDiscarded(discarded);
}

export async function endEarly(
  client: UploadClient,
  outcome: Extract<RunUploadOutcome, { readonly kind: 'refused' | 'aborted' }>,
  interrupt?: AbortSignal,
): Promise<EarlyEnd> {
  const { uploadId } = outcome;
  if (uploadId === undefined)
    return outcome.kind === 'aborted' ? { kind: 'unanswered' } : { kind: 'ended', discarded: true };
  const bounded = () =>
    AbortSignal.any([
      AbortSignal.timeout(PROBE_TIMEOUT_MS),
      ...(interrupt === undefined || interrupt.aborted ? [] : [interrupt]),
    ]);
  const landed = async (known: UnreadLanding): Promise<EarlyEnd> => {
    for (let replay = 0; replay < COMPLETE_REPLAYS; replay++) {
      const completed = await client.complete(uploadId, { signal: bounded() });
      if (completed.ok) return { kind: 'landed', landed: completed.value };
      if (interrupt?.aborted && completed.kind === 'network') break;
    }
    return { kind: 'landed-unread', landed: known };
  };
  const current = await client.get(uploadId, { signal: bounded() });
  if (current.ok && current.value.status === 'complete' && current.value.result !== null)
    return {
      kind: 'landed',
      landed: { ...current.value, status: 'complete', reason: null, result: current.value.result },
    };
  const known: UnreadLanding = current.ok
    ? {
        path: current.value.path,
        ...(current.value.status === 'complete' ? { src: current.value.name } : {}),
      }
    : {};
  if (current.ok && current.value.status === 'complete') return landed(known);
  const discarded = await client.delete(uploadId, {
    signal: AbortSignal.timeout(DISCARD_TIMEOUT_MS),
  });
  if (discarded.ok || alreadyDiscarded(discarded)) return { kind: 'ended', discarded: true };
  if (
    discarded.kind === 'problem' &&
    discarded.problem.type === 'urn:openknowledge:error:upload-state-conflict' &&
    discarded.problem.state === 'complete'
  )
    return landed(known);
  return { kind: 'ended', discarded: false };
}
