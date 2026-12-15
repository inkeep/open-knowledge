import {
  classifyPublicApiError,
  type PublicApiClient,
} from '@inkeep/openknowledge-core/public-api';
import type { DefaultError } from '@tanstack/react-query';
import { isNetworkFailure } from '@/lib/connectivity-retry';
import { isTransientFailure, retryTransientOnceWhileOnline } from '@/lib/data/resource-error';
import { connectPublicApiOutcome } from '@/lib/public-api-client';

const CREDENTIAL_RETRIES = 3;
const LOOKUP_RECOVERY_MS = 30_000;

class LookupClientMissing extends Error {
  readonly retry: boolean;

  constructor(missing: 'credential' | 'origin') {
    super(
      missing === 'credential'
        ? 'the Cloud API credential is not available yet'
        : 'this window cannot reach the Cloud API',
    );
    this.name = 'LookupClientMissing';
    this.retry = missing === 'credential';
  }
}

export async function connectForLookup(): Promise<PublicApiClient> {
  const outcome = await connectPublicApiOutcome({
    validation: 'except-outputs',
    cache: 'no-store',
  });
  if ('client' in outcome) return outcome.client;
  throw new LookupClientMissing(outcome.missing);
}

function canRecover(error: DefaultError): boolean {
  if (error instanceof LookupClientMissing) return error.retry;
  if (isNetworkFailure(error)) return true;
  const { status, source } = classifyPublicApiError(error);
  return isTransientFailure({ status: status ?? null, source });
}

interface LookupQuery {
  readonly state: { readonly status: string; readonly error: DefaultError | null };
}

function failedForGood(query: LookupQuery): boolean {
  const { status, error } = query.state;
  return status === 'error' && error !== null && !canRecover(error);
}

export function lookupRecoveryInterval(query: LookupQuery): number | false {
  return query.state.status === 'error' && !failedForGood(query) ? LOOKUP_RECOVERY_MS : false;
}

export function lookupRefetchOnReconnect(query: LookupQuery): boolean {
  return !failedForGood(query);
}

export function lookupRetry(failureCount: number, error: DefaultError): boolean {
  if (error instanceof LookupClientMissing) return error.retry && failureCount < CREDENTIAL_RETRIES;
  return retryTransientOnceWhileOnline(failureCount, error);
}
