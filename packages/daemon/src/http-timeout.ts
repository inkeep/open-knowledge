export const HTTP_TIMEOUT_MS = 30_000;

export function httpTimeoutSignal(): AbortSignal {
  return AbortSignal.timeout(HTTP_TIMEOUT_MS);
}
