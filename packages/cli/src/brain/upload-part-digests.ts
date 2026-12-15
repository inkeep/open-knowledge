import { createHash } from 'node:crypto';
import type { FileHandle } from 'node:fs/promises';
import type { PublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { servedDigester } from '@inkeep/openknowledge-core/server';
import {
  abortableUploadSleep,
  agentUploadIdempotencyKey,
  brainServerUploadLimits,
  CLOUD_UPLOAD_LIMITS,
  DEFAULT_UPLOAD_RETRY_POLICY,
  jitteredUploadDelay,
  planUpload,
  type UploadLimits,
} from '@inkeep/openknowledge-core/uploads';
import { relayedApiRetryable } from '@inkeep/openknowledge-server/brain-forwarding';

const HASH_CHUNK_BYTES = 1024 * 1024;
const LIMITS_READ_TIMEOUT_MS = 10_000;
const LIMITS_READ_ATTEMPTS = 4;

export interface UploadFileDigests {
  readonly sha256: string;
  readonly partSha256?: readonly string[];
}

export type UploadSleep = (ms: number, signal?: AbortSignal) => Promise<void>;

export async function advertisedUploadLimits(
  api: PublicApiClient,
  brainId: string,
  size: number,
  options: {
    readonly signal?: AbortSignal;
    readonly onUnreadable?: (error: unknown) => void;
    readonly sleep?: UploadSleep;
  } = {},
): Promise<UploadLimits> {
  const deadline = AbortSignal.timeout(LIMITS_READ_TIMEOUT_MS);
  const signal =
    options.signal === undefined ? deadline : AbortSignal.any([options.signal, deadline]);
  const answerNeeded = size > CLOUD_UPLOAD_LIMITS.singlePartMaxSize;
  const sleep = options.sleep ?? abortableUploadSleep;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const { uploadLimits } = await api.brains.server.get({ brainId }, { signal });
      return uploadLimits === null ? CLOUD_UPLOAD_LIMITS : brainServerUploadLimits(uploadLimits);
    } catch (error) {
      options.onUnreadable?.(error);
      if (options.signal?.aborted) throw error;
      if (!answerNeeded) return CLOUD_UPLOAD_LIMITS;
      if (attempt >= LIMITS_READ_ATTEMPTS || signal.aborted || !relayedApiRetryable(error, true))
        throw error;
      try {
        await sleep(
          jitteredUploadDelay(DEFAULT_UPLOAD_RETRY_POLICY.baseDelayMs * 2 ** (attempt - 1)),
          signal,
        );
      } catch {
        throw error;
      }
    }
  }
}

export async function hashUploadFile(
  handle: FileHandle,
  size: number,
  limits: UploadLimits,
): Promise<UploadFileDigests | undefined> {
  const planned = planUpload(size, limits);
  const partSize = planned.ok && planned.plan.mode === 'parts' ? planned.plan.partSize : null;
  const digester = servedDigester(partSize);
  const chunk = new Uint8Array(HASH_CHUNK_BYTES);
  for (let offset = 0; offset < size; ) {
    const { bytesRead } = await handle.read(
      chunk,
      0,
      Math.min(chunk.byteLength, size - offset),
      offset,
    );
    if (bytesRead === 0) return undefined;
    digester.update(chunk.subarray(0, bytesRead));
    offset += bytesRead;
  }
  const { bytesRead } = await handle.read(new Uint8Array(1), 0, 1, size);
  if (bytesRead !== 0) return undefined;
  const { sha256, partSha256s } = digester.finish();
  return partSize === null ? { sha256 } : { sha256, partSha256: partSha256s };
}

export async function uploadIdempotencyKey(
  request: Parameters<typeof agentUploadIdempotencyKey>[0],
  partSha256: readonly string[] | undefined,
): Promise<string> {
  const key = await agentUploadIdempotencyKey(request);
  return partSha256 === undefined
    ? key
    : `${key}-${createHash('sha256').update(partSha256.join(',')).digest('hex')}`;
}
