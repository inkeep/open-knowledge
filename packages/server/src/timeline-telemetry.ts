import type { Histogram } from '@opentelemetry/api';
import { recordHistoryReadMs } from './metrics.ts';
import { getMeter } from './telemetry-api.ts';

let _queryDuration: Histogram | null = null;

function queryDurationHist(): Histogram {
  _queryDuration ||= getMeter().createHistogram('ok.timeline.query_duration_ms', {
    description:
      'Wall-clock duration of one history query. Bounded labels: backend (checkpoint-history), capped (the scan ceiling was hit).',
    unit: 'ms',
  });
  return _queryDuration;
}

export function recordHistoryRead(event: { durationMs: number; saturated: boolean }): void {
  const durationMs = Math.max(0, event.durationMs);
  queryDurationHist().record(durationMs, {
    backend: 'checkpoint-history',
    capped: event.saturated,
  });
  recordHistoryReadMs(durationMs);
}

export function __resetTimelineTelemetryForTesting(): void {
  _queryDuration = null;
}
