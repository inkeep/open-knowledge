import { context, createContextKey, propagation, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { expect, onTestFinished, test } from 'vitest';
import { restoreTestTelemetryAfter } from './test-telemetry.test-helper.ts';

for (const outcome of ['completed', 'unacquired', 'rejected'] as const) {
  test(`test-owned telemetry globals are restored after ${outcome} cleanup`, async () => {
    const unregister = () => {
      trace.disable();
      context.disable();
      propagation.disable();
    };
    onTestFinished(unregister);
    const exporter = new InMemorySpanExporter();
    trace.setGlobalTracerProvider(
      new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] }),
    );
    context.setGlobalContextManager(new AsyncLocalStorageContextManager());
    propagation.setGlobalPropagator(new W3CTraceContextPropagator());
    const key = createContextKey('owned-sdk-context');
    const ownedContext = context.active().setValue(key, 'owned');
    const before = trace.getTracer('sdk-state-test').startSpan('before');
    expect(before.isRecording()).toBe(true);
    expect(context.with(ownedContext, () => context.active().getValue(key))).toBe('owned');
    before.end();
    const calls: string[] = [];
    const error = new Error('Recorded non-delivering cleanup refusal');
    const missing: Record<string, unknown> = {};
    const result = await restoreTestTelemetryAfter(async () => {
      calls.push(outcome);
      if (outcome === 'unacquired') await Reflect.get(missing, 'server').cleanup();
      if (outcome === 'rejected') throw error;
    }, unregister).then(
      () => ({ kind: 'completed' as const }),
      (failure: unknown) => ({ kind: 'rejected' as const, failure }),
    );
    expect(calls).toEqual([outcome]);
    if (outcome === 'completed') expect(result).toEqual({ kind: 'completed' });
    else {
      expect(result.kind).toBe('rejected');
      if (result.kind !== 'rejected') throw new Error('Expected recorded cleanup failure');
      if (outcome === 'unacquired') expect(result.failure).toBeInstanceOf(TypeError);
      else expect(result.failure).toBe(error);
    }
    expect(trace.getTracer('sdk-state-test').startSpan('after').isRecording()).toBe(false);
    expect(context.with(ownedContext, () => context.active().getValue(key))).toBeUndefined();
  });
}
