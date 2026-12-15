import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { expect, onTestFinished, test } from 'vitest';
import type { PinoLogger } from '../logger.ts';
import { reportAcpTransition } from './transition-telemetry.ts';

test('a thread status transition carries the same fields in its log line and its span event', () => {
  const contextManager = new AsyncLocalStorageContextManager().enable();
  context.setGlobalContextManager(contextManager);
  const exporter = new InMemorySpanExporter();
  const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  trace.setGlobalTracerProvider(provider);
  onTestFinished(async () => {
    await provider.shutdown();
    trace.disable();
    context.disable();
  });
  const logged: unknown[] = [];
  const log = { info: (data: unknown) => logged.push(data) } as unknown as PinoLogger;

  const fields = {
    threadId: '0a1b2c3d-0000-4000-8000-000000000001',
    agentId: 'claude-acp',
    trigger: 'prompt-failed',
    from: 'running',
    to: 'error',
    reason: 'prompt',
    durationMs: 12,
  } as const;
  trace.getTracer('test').startActiveSpan('acp.prompt', (span) => {
    reportAcpTransition(log, 'thread_status', fields);
    span.end();
  });

  expect(logged).toEqual([{ event: 'acp.thread_status.transition', ...fields }]);
  expect(
    exporter
      .getFinishedSpans()
      .flatMap((span) => span.events.map(({ name, attributes }) => ({ name, attributes }))),
  ).toEqual([{ name: 'acp.thread_status.transition', attributes: fields }]);
});
