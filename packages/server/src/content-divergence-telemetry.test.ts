import { metrics } from '@opentelemetry/api';
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { recordContentDivergenceGate } from './brain-responses.ts';

let exporter: InMemoryMetricExporter;
let reader: PeriodicExportingMetricReader;
let provider: MeterProvider;

beforeEach(() => {
  exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
  reader = new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 });
  provider = new MeterProvider({ readers: [reader] });
  metrics.setGlobalMeterProvider(provider);
});

afterEach(async () => {
  await provider.shutdown();
  metrics.disable();
});

function counterPoints(name: string) {
  return exporter
    .getMetrics()
    .flatMap((resource) => resource.scopeMetrics)
    .flatMap((scope) => scope.metrics)
    .filter((metric) => metric.descriptor.name === name)
    .flatMap((metric) => metric.dataPoints);
}

describe('recordContentDivergenceGate', () => {
  test('records every gate call and only divergent writes with bounded labels', async () => {
    const divergence = {
      intendedBytes: 7,
      actualBytes: 6,
      byteDelta: -1,
      divergenceType: 'replace-content-mismatch',
      currentState: { kind: 'inline' as const, content: 'actual' },
    };
    recordContentDivergenceGate('agent-write-md', undefined);
    recordContentDivergenceGate('acp-document-write', divergence);
    recordContentDivergenceGate('agent-patch', divergence);
    recordContentDivergenceGate('rollback', divergence);
    await reader.forceFlush();

    const gate = counterPoints('ok.agent_write.gate_fired_total');
    expect(gate).toHaveLength(4);
    expect(gate.map((point) => point.attributes)).toEqual([
      { handler: 'agent-write-md' },
      { handler: 'acp-document-write' },
      { handler: 'agent-patch' },
      { handler: 'rollback' },
    ]);
    expect(gate.map((point) => point.value)).toEqual([1, 1, 1, 1]);

    const divergencePoints = counterPoints('ok.agent_write.content_divergence_total');
    expect(divergencePoints).toHaveLength(3);
    expect(divergencePoints.map(({ attributes, value }) => ({ attributes, value }))).toEqual([
      {
        attributes: {
          handler: 'acp-document-write',
          divergence_type: 'replace-content-mismatch',
        },
        value: 1,
      },
      {
        attributes: { handler: 'agent-patch', divergence_type: 'replace-content-mismatch' },
        value: 1,
      },
      {
        attributes: { handler: 'rollback', divergence_type: 'replace-content-mismatch' },
        value: 1,
      },
    ]);
  });
});
