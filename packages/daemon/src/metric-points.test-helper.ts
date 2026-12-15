import { type Attributes, metrics } from '@opentelemetry/api';
import { DataPointType, MeterProvider, MetricReader } from '@opentelemetry/sdk-metrics';
import { FOLDER_SYNC_METRIC_LABELS } from './folder-sync-telemetry.ts';
import { shutdownDaemonTelemetry } from './telemetry.ts';

class CollectingReader extends MetricReader {
  protected override async onForceFlush(): Promise<void> {}
  protected override async onShutdown(): Promise<void> {}
}

export interface MetricPoint {
  readonly metric: string;
  readonly attributes: Attributes;
  readonly value: number;
  readonly sum: number;
}

export interface MetricsRig {
  points(prefix?: string): Promise<MetricPoint[]>;
  dispose(): Promise<void>;
}

export async function installMetricsRig(): Promise<MetricsRig> {
  await shutdownDaemonTelemetry();
  const reader = new CollectingReader();
  const provider = new MeterProvider({ readers: [reader] });
  metrics.setGlobalMeterProvider(provider);
  return {
    async points(prefix = '') {
      const { resourceMetrics } = await reader.collect();
      return resourceMetrics.scopeMetrics.flatMap((scope) =>
        scope.metrics
          .filter((metric) => metric.descriptor.name.startsWith(prefix))
          .flatMap((metric) =>
            metric.dataPoints.map((point): MetricPoint => {
              if (metric.dataPointType === DataPointType.HISTOGRAM) {
                const histogram = point.value as { count: number; sum?: number };
                return {
                  metric: metric.descriptor.name,
                  attributes: point.attributes,
                  value: histogram.count,
                  sum: histogram.sum ?? 0,
                };
              }
              const value = point.value as number;
              return {
                metric: metric.descriptor.name,
                attributes: point.attributes,
                value,
                sum: value,
              };
            }),
          ),
      );
    },
    async dispose() {
      metrics.disable();
      await provider.shutdown();
      await shutdownDaemonTelemetry();
    },
  };
}

function keyOf(metric: string, attributes: Attributes): string {
  const sorted = Object.keys(attributes)
    .sort()
    .map((key) => `${key}=${String(attributes[key])}`);
  return `${metric}{${sorted.join(',')}}`;
}

export function pointFor(
  points: readonly MetricPoint[],
  metric: string,
  attributes: Attributes = {},
): MetricPoint | undefined {
  const key = keyOf(metric, attributes);
  return points.find((point) => keyOf(point.metric, point.attributes) === key);
}

export function grewBy(
  before: readonly MetricPoint[],
  after: readonly MetricPoint[],
  metric: string,
  attributes: Attributes = {},
): { readonly value: number; readonly sum: number } {
  const was = pointFor(before, metric, attributes);
  const now = pointFor(after, metric, attributes);
  return {
    value: (now?.value ?? 0) - (was?.value ?? 0),
    sum: (now?.sum ?? 0) - (was?.sum ?? 0),
  };
}

export function unboundedAttributes(
  points: readonly MetricPoint[],
  forbidden: readonly string[],
): string[] {
  const problems: string[] = [];
  for (const point of points) {
    for (const [key, value] of Object.entries(point.attributes)) {
      const allowed = FOLDER_SYNC_METRIC_LABELS[key];
      const text = String(value);
      if (allowed === undefined) problems.push(`${point.metric}: unexpected attribute ${key}`);
      else if (!allowed.includes(text))
        problems.push(`${point.metric}: ${key}=${text} is not a declared label`);
      for (const needle of forbidden)
        if (needle !== '' && text.includes(needle))
          problems.push(`${point.metric}: ${key} carries ${needle}`);
    }
  }
  return problems;
}
