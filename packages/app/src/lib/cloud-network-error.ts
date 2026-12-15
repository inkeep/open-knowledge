import { cloudUnavailableOfflineCopy, isCloudBrain } from './cloud-connection-copy';
import { isNetworkFailure } from './connectivity-retry';
import { ResourceError } from './data/resource-error';

function requestFailure(error: unknown): unknown {
  return error instanceof ResourceError && error.source === 'transport' ? error.cause : error;
}

export function isCloudNetworkError(error: unknown): boolean {
  if (!isCloudBrain()) return false;
  if (error === cloudUnavailableOfflineCopy()) return true;
  const failure = requestFailure(error);
  return (
    isNetworkFailure(failure) &&
    failure instanceof Error &&
    /^(Failed to fetch|Load failed|fetch failed|Network request failed|NetworkError when attempting to fetch resource\.?)(?: \(\S+\))?$/i.test(
      failure.message,
    )
  );
}

export function cloudLoadErrorMessage(error: unknown, fallback: string): string {
  if (isCloudNetworkError(error)) return cloudUnavailableOfflineCopy();
  return error instanceof Error ? error.message : fallback;
}
