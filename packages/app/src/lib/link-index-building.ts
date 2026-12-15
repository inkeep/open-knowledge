import {
  classifyPublicApiError,
  readLinkIndexUnavailable,
} from '@inkeep/openknowledge-core/public-api';
import { useEffect, useEffectEvent } from 'react';
import { ResourceError } from './data/resource-error';

export function linkIndexBuildingWaitMs(error: unknown): number | undefined {
  const failure = classifyPublicApiError(error instanceof ResourceError ? error.cause : error);
  const unavailable = failure.defined ? readLinkIndexUnavailable(failure.data) : undefined;
  return unavailable === undefined ? undefined : unavailable.retryAfterSeconds * 1000;
}

export function useLinkIndexBuilding(error: unknown, retry: () => void): boolean {
  const retryLatest = useEffectEvent(retry);
  useEffect(() => {
    const waitMs = linkIndexBuildingWaitMs(error);
    if (waitMs === undefined) return;
    const timer = window.setTimeout(retryLatest, waitMs);
    return () => window.clearTimeout(timer);
  }, [error]);
  return linkIndexBuildingWaitMs(error) !== undefined;
}
