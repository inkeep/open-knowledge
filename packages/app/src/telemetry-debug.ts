export function telemetryDebugEnabled(): boolean {
  return import.meta.env.DEV && import.meta.env.VITE_TELEMETRY_DEBUG === 'true';
}

export function previewTelemetry<T>(service: 'posthog' | 'sentry' | 'otel', payload: T): T {
  if (telemetryDebugEnabled()) console.dir({ [service]: payload });
  return payload;
}
