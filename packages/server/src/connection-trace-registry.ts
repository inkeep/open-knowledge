import { isTransactionOrigin } from '@hocuspocus/server';
import type { Link, SpanContext } from '@opentelemetry/api';

const registry = new WeakMap<object, SpanContext>();

export function registerConnectionTraceContext(connection: object, spanContext: SpanContext): void {
  registry.set(connection, spanContext);
}

function connectionTraceContextForOrigin(origin: unknown): SpanContext | undefined {
  if (!isTransactionOrigin(origin) || origin.source !== 'connection') return undefined;
  return registry.get(origin.connection);
}

export function connectionTraceLinks(transactions: ReadonlyArray<{ origin: unknown }>): Link[] {
  const links: Link[] = [];
  for (const transaction of transactions) {
    const spanContext = connectionTraceContextForOrigin(transaction.origin);
    if (
      spanContext !== undefined &&
      !links.some(
        (link) =>
          link.context.traceId === spanContext.traceId &&
          link.context.spanId === spanContext.spanId,
      )
    ) {
      links.push({ context: spanContext });
    }
  }
  return links;
}
