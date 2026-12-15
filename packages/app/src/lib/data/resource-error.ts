import {
  classifyPublicApiError,
  type PublicApiErrorSource,
} from '@inkeep/openknowledge-core/public-api';
import { type DefaultError, onlineManager } from '@tanstack/react-query';

const TRANSIENT_STATUSES: ReadonlySet<number> = new Set([429, 502, 503, 504]);

export function isTransientFailure(failure: {
  readonly status: number | null;
  readonly source: PublicApiErrorSource;
}): boolean {
  return failure.status === null
    ? failure.source === 'transport'
    : TRANSIENT_STATUSES.has(failure.status);
}

function isRetryableReadFailure(failure: {
  readonly status: number | null;
  readonly source: PublicApiErrorSource;
}): boolean {
  return failure.status !== 429 && isTransientFailure(failure);
}

export function retryTransientOnceWhileOnline(failureCount: number, error: DefaultError): boolean {
  if (failureCount >= 1 || !onlineManager.isOnline()) return false;
  const { status, source } = classifyPublicApiError(error);
  return isRetryableReadFailure({ status: status ?? null, source });
}

export class ResourceError extends Error {
  readonly status: number | null;
  readonly source: PublicApiErrorSource;
  readonly transient: boolean;
  readonly retryAfterMs: number | undefined;

  constructor(
    message: string,
    failure: {
      readonly status: number | null;
      readonly source: PublicApiErrorSource;
      readonly retryAfterMs?: number;
    },
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = 'ResourceError';
    this.status = failure.status;
    this.source = failure.source;
    this.transient = isTransientFailure(failure);
    this.retryAfterMs = failure.retryAfterMs;
  }
}
