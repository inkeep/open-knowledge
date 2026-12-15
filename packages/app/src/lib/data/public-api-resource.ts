import {
  classifyPublicApiError,
  isPublicApiRouteNotFound,
} from '@inkeep/openknowledge-core/public-api';

export function isPublicApiResourceMissing(error: unknown): boolean {
  const failure = classifyPublicApiError(error);
  return (
    failure.source === 'api' && failure.code === 'NOT_FOUND' && !isPublicApiRouteNotFound(error)
  );
}
