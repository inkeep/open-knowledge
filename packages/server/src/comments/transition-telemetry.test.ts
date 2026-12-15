import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { expect, onTestFinished, test } from 'vitest';
import { setRuntimeLoggerFactory } from '../runtime-logger.ts';
import { reportCommentsTransition } from './transition-telemetry.ts';

test('a transition carries the same fields in its log line and its span event', async () => {
  const contextManager = new AsyncLocalStorageContextManager().enable();
  context.setGlobalContextManager(contextManager);
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  trace.setGlobalTracerProvider(provider);
  const logged: unknown[] = [];
  const previous = setRuntimeLoggerFactory(() => ({
    error: () => undefined,
    warn: () => undefined,
    info: (data) => logged.push(data),
    debug: () => undefined,
  }));
  onTestFinished(async () => {
    setRuntimeLoggerFactory(previous);
    await provider.shutdown();
    trace.disable();
    context.disable();
  });

  trace.getTracer('test').startActiveSpan('comments.update', (span) => {
    reportCommentsTransition('invalidation', {
      trigger: 'workspace',
      from: 'resolving',
      to: 'signalled',
      audience: 'last-known-commenters',
      durationMs: 12,
    });
    span.end();
  });

  const fields = {
    trigger: 'workspace',
    from: 'resolving',
    to: 'signalled',
    audience: 'last-known-commenters',
    durationMs: 12,
  };
  expect(logged).toEqual([{ event: 'comments.invalidation.transition', ...fields }]);
  expect(
    exporter
      .getFinishedSpans()
      .flatMap((span) => span.events.map(({ name, attributes }) => ({ name, attributes }))),
  ).toEqual([{ name: 'comments.invalidation.transition', attributes: fields }]);
});
