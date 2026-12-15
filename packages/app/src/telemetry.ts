export const frontendTelemetryConfigured = import.meta.env.VITE_OTEL_ENABLED === 'true';

// precedent #project-scope-as-one-unit app-wide: the tracing SDK is loaded once per page and serves every project
let loadedTelemetry: typeof import('./telemetry-impl') | undefined;
// precedent #project-scope-as-one-unit app-wide: follows the signed-in account, which outlives project switches
let accountSignedIn = false;

export function setFrontendTelemetrySignedIn(signedIn: boolean): void {
  accountSignedIn = signedIn;
  if (!frontendTelemetryConfigured) return;
  if (loadedTelemetry) {
    loadedTelemetry.setRecordingEnabled(signedIn);
    return;
  }
  if (!signedIn) return;
  import('./telemetry-impl').then(
    (m) => {
      loadedTelemetry = m;
      m.setRecordingEnabled(accountSignedIn);
    },
    (error: unknown) => console.warn('[otel] The tracing SDK could not be loaded', error),
  );
}

export function flushFrontendTelemetry(): void {
  loadedTelemetry
    ?.flushSpans()
    .catch((error: unknown) => console.warn('[otel] The tracing SDK could not flush', error));
}
