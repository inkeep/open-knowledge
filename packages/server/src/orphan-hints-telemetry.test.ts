import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { metrics } from '@opentelemetry/api';
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { computeOrphanHints, type OrphanHintSources } from './orphan-hints.ts';
import { createWriteAdvisoryGate, WRITE_ADVISORY_DEADLINE_MS } from './write-advisory-gate.ts';

let exporter: InMemoryMetricExporter;
let reader: PeriodicExportingMetricReader;
let provider: MeterProvider;

beforeAll(() => {
  exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 });
  provider = new MeterProvider({ readers: [reader] });
  metrics.setGlobalMeterProvider(provider);
});

afterAll(async () => {
  await provider.shutdown();
  metrics.disable();
});

async function deferredOrphanHints(): Promise<Record<string, number>> {
  await reader.forceFlush();
  const counts: Record<string, number> = {};
  for (const point of exporter
    .getMetrics()
    .slice(-1)
    .flatMap((resource) => resource.scopeMetrics)
    .flatMap((scope) => scope.metrics)
    .filter((metric) => metric.descriptor.name === 'ok.write_advisory.deferred')
    .flatMap((metric) => metric.dataPoints)) {
    if (point.attributes.advisory !== 'orphan-hints') continue;
    const reason = String(point.attributes.reason);
    counts[reason] = (counts[reason] ?? 0) + Number(point.value);
  }
  return counts;
}

function sources(hasBacklinks: OrphanHintSources['hasBacklinks']): OrphanHintSources {
  return {
    hasBacklinks,
    documents: () =>
      ['notes/README.md', 'notes/orphan.md', 'notes/other.md'].map(storedDocumentPath),
    gate: createWriteAdvisoryGate(),
  };
}

test('an orphan hint deferred at the deadline, then skipped while the lookup is overdue, counts one deadline and one busy deferral', async () => {
  const stalled = sources(() => new Promise(() => {}));
  vi.useFakeTimers();
  try {
    const first = computeOrphanHints(storedDocumentPath('notes/orphan.md'), stalled);
    await vi.advanceTimersByTimeAsync(WRITE_ADVISORY_DEADLINE_MS);
    expect(await first).toBeUndefined();
    expect(await computeOrphanHints(storedDocumentPath('notes/other.md'), stalled)).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
  const counts = await deferredOrphanHints();
  expect(counts.deadline).toBe(1);
  expect(counts.busy).toBe(1);
});

test('an orphan hint lookup that fails counts a failed deferral', async () => {
  const failing = sources(async () => {
    throw new Error('Link index is rebuilding.');
  });
  const before = (await deferredOrphanHints()).failed ?? 0;
  expect(await computeOrphanHints(storedDocumentPath('notes/orphan.md'), failing)).toBeUndefined();
  expect((await deferredOrphanHints()).failed).toBe(before + 1);
});
