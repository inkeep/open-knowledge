import {
  type Attributes,
  INVALID_SPAN_CONTEXT,
  type Span,
  type SpanOptions,
  trace,
} from '@opentelemetry/api';
import { setActiveSpanAttributes, withSpanSync } from './telemetry-api.ts';

export type ObserverTelemetryMode = 'live' | 'silent';

export function createObserverTelemetry(mode: ObserverTelemetryMode = 'live') {
  const enabled = mode === 'live';
  return {
    enabled,
    effect(emit: () => void): void {
      if (enabled) emit();
    },
    attributes(attributes: Attributes): void {
      if (enabled) setActiveSpanAttributes(attributes);
    },
    span<T>(name: string, options: SpanOptions | undefined, run: (span: Span) => T): T {
      return enabled
        ? withSpanSync(name, options, run)
        : run(trace.wrapSpanContext(INVALID_SPAN_CONTEXT));
    },
  };
}
