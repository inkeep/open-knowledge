import type { Attributes, Meter, Span, SpanOptions, Tracer } from '@opentelemetry/api';
import { context, metrics, SpanStatusCode, trace } from '@opentelemetry/api';

const TRACER_NAME = 'openknowledge-server';

export const shutdownHooks = new Set<() => void>();

export function onTelemetryShutdown(hook: () => void): void {
  shutdownHooks.add(hook);
}

export function getTracer(): Tracer {
  return trace.getTracer(TRACER_NAME);
}

export function getMeter(): Meter {
  return metrics.getMeter(TRACER_NAME);
}

export async function withSpan<T>(
  name: string,
  options: SpanOptions | undefined,
  fn: (span: Span) => Promise<T> | T,
): Promise<T> {
  const tracer = getTracer();
  return tracer.startActiveSpan(name, options ?? {}, async (span) => {
    try {
      return await fn(span);
    } catch (err) {
      span.recordException(err instanceof Error ? err : String(err));
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: err instanceof Error ? err.message : String(err),
      });
      throw err;
    } finally {
      span.end();
    }
  });
}

export function withSpanSync<T>(
  name: string,
  options: SpanOptions | undefined,
  fn: (span: Span) => T,
  isExpected?: (err: unknown) => boolean,
): T {
  const tracer = getTracer();
  return tracer.startActiveSpan(name, options ?? {}, (span) => {
    try {
      return fn(span);
    } catch (err) {
      if (isExpected?.(err)) throw err;
      span.recordException(err instanceof Error ? err : String(err));
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: err instanceof Error ? err.message : String(err),
      });
      throw err;
    } finally {
      span.end();
    }
  });
}

export function setActiveSpanAttributes(attrs: Attributes): void {
  const span = trace.getSpan(context.active());
  if (span) span.setAttributes(attrs);
}
