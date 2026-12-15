import { metrics } from '@opentelemetry/api';
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { getMetrics, resetMetrics } from './metrics.ts';
import { __resetTimelineTelemetryForTesting, recordHistoryRead } from './timeline-telemetry.ts';

interface Harness {
  exporter: InMemoryMetricExporter;
  flush: () => Promise<void>;
  cleanup: () => Promise<void>;
}

function setupHarness(): Harness {
  const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  const reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 });
  const provider = new MeterProvider({ readers: [reader] });
  metrics.setGlobalMeterProvider(provider);
  __resetTimelineTelemetryForTesting();
  resetMetrics();
  return {
    exporter,
    flush: () => reader.forceFlush(),
    async cleanup() {
      await provider.shutdown();
      metrics.disable();
      __resetTimelineTelemetryForTesting();
    },
  };
}

interface Point {
  attributes: Record<string, unknown>;
  value: unknown;
}

function points(h: Harness, name: string): Point[] {
  const out: Point[] = [];
  for (const rm of h.exporter.getMetrics()) {
    for (const sm of rm.scopeMetrics) {
      for (const metric of sm.metrics) {
        if (metric.descriptor.name !== name) continue;
        for (const dp of metric.dataPoints)
          out.push({ attributes: dp.attributes, value: dp.value });
      }
    }
  }
  return out;
}

const DURATION = 'ok.timeline.query_duration_ms';

describe('history-read duration', () => {
  let h: Harness;
  beforeEach(() => {
    h = setupHarness();
  });
  afterEach(async () => {
    await h.cleanup();
  });

  test('the cloud read carries only the bounded labels meaningful for it', async () => {
    recordHistoryRead({ durationMs: 4, saturated: false });
    await h.flush();

    const [cloud] = points(h, DURATION);
    expect(Object.keys(cloud?.attributes ?? {}).sort()).toEqual(['backend', 'capped']);
    expect(cloud?.attributes.backend).toBe('checkpoint-history');
    expect(cloud?.attributes.capped).toBe(false);
  });

  test('a cloud read mirrors onto the always-on reconciliation scalar', async () => {
    recordHistoryRead({ durationMs: 12, saturated: false });
    recordHistoryRead({ durationMs: 8, saturated: true });

    const m = getMetrics();
    expect(m.historyReadCount).toBe(2);
    expect(m.historyReadTotalMs).toBe(20);
    expect(m.historyReadMaxMs).toBe(12);
  });
});
