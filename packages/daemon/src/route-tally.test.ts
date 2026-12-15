import { metrics } from '@opentelemetry/api';
import { MeterProvider, MetricReader } from '@opentelemetry/sdk-metrics';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import type { RelPath } from './asset-model.ts';
import { RouteTally } from './route-tally.ts';
import { shutdownDaemonTelemetry } from './telemetry.ts';

class CollectingReader extends MetricReader {
  protected override async onForceFlush(): Promise<void> {}
  protected override async onShutdown(): Promise<void> {}
}

describe('RouteTally', () => {
  let reader: CollectingReader;
  let provider: MeterProvider;

  beforeEach(async () => {
    await shutdownDaemonTelemetry();
    reader = new CollectingReader();
    provider = new MeterProvider({ readers: [reader] });
    metrics.setGlobalMeterProvider(provider);
  });

  afterEach(async () => {
    metrics.disable();
    await provider.shutdown();
    await shutdownDaemonTelemetry();
  });

  async function routedTotal(): Promise<number> {
    const { resourceMetrics } = await reader.collect();
    return resourceMetrics.scopeMetrics
      .flatMap((scope) => scope.metrics)
      .filter((metric) => metric.descriptor.name === 'ok.daemon.asset.routed_total')
      .flatMap((metric) => metric.dataPoints)
      .reduce((sum, point) => sum + Number(point.value), 0);
  }

  test('a path counts once however often it is routed, and a file created again after a removal counts again', async () => {
    const tally = new RouteTally(() => false);
    const notes = { lane: 'document', relPath: 'notes.md' as RelPath } as const;

    tally.routed(notes);
    tally.routed(notes);
    expect(await routedTotal()).toBe(1);

    tally.unlinked('notes.md');
    tally.routed(notes);
    expect(await routedTotal()).toBe(2);
  });
});
