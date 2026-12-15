export type PublicApiModule = typeof import('@inkeep/openknowledge-core/public-api');
export type PublicApiFailure = ReturnType<PublicApiModule['classifyPublicApiError']>;

export function definedFailureData(failure: PublicApiFailure): unknown {
  return failure.defined ? failure.data : undefined;
}
