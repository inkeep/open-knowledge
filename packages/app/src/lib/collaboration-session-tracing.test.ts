import { context, propagation, ROOT_CONTEXT, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { expect, test } from 'vitest';
import { CollaborationLifecycle } from './collaboration-lifecycle';
import { CollaborationSession } from './collaboration-session';

test('shared session trace has no active navigation parent and is exported before disposal', async () => {
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  trace.disable();
  context.disable();
  propagation.disable();
  trace.setGlobalTracerProvider(provider);
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new W3CTraceContextPropagator());
  const navigation = trace.getTracer('test').startSpan('navigation', {}, ROOT_CONTEXT);
  try {
    const session = context.with(
      trace.setSpan(ROOT_CONTEXT, navigation),
      () => new CollaborationSession('ws://localhost:1/collab', new CollaborationLifecycle()),
    );
    const traceparent = new URL(session.websocket.configuration.url).searchParams.get(
      'traceparent',
    );
    expect(traceparent).toBeTruthy();
    expect(traceparent).not.toContain(navigation.spanContext().traceId);
    await provider.forceFlush();
    const span = exporter
      .getFinishedSpans()
      .find((item) => item.name === 'ok.collaboration.session');
    session.dispose();
    expect(span).toBeDefined();
    expect(span?.parentSpanContext).toBeUndefined();
    expect(traceparent).toContain(span?.spanContext().traceId);
    expect(session.traceId).toBe(span?.spanContext().traceId);
  } finally {
    navigation.end();
    await provider.shutdown();
    trace.disable();
    context.disable();
    propagation.disable();
  }
});
