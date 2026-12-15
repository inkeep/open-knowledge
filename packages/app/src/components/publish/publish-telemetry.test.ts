import { trace } from '@opentelemetry/api';
import {
  BasicTracerProvider,
  InMemorySpanExporter,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { recordPublishTransition } from './publish-telemetry';

let exporter: InMemorySpanExporter;
let provider: BasicTracerProvider;

beforeEach(() => {
  exporter = new InMemorySpanExporter();
  provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(exporter)] });
  trace.disable();
  trace.setGlobalTracerProvider(provider);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await provider.shutdown();
  trace.disable();
});

test('each change of state emits one span naming the machine, the trigger, both states, the reason and the time spent', async () => {
  recordPublishTransition({
    machine: 'attempt',
    trigger: 'build-failed',
    from: 'building',
    to: 'failed',
    reason: 'build-failed:render_failed',
    snapshotId: 'snapshot-n2',
    durationMs: 1200,
  });
  recordPublishTransition({
    machine: 'page_read',
    trigger: 'page-read-answered',
    from: 'unread',
    to: 'read',
    reason: null,
    snapshotId: null,
    durationMs: 40,
  });

  await provider.forceFlush();
  expect(
    exporter.getFinishedSpans().map((span) => ({ name: span.name, attributes: span.attributes })),
  ).toEqual([
    {
      name: 'ok.publish.attempt.transition',
      attributes: {
        trigger: 'build-failed',
        from: 'building',
        to: 'failed',
        reason: 'build-failed:render_failed',
        snapshotId: 'snapshot-n2',
        durationMs: 1200,
      },
    },
    {
      name: 'ok.publish.page_read.transition',
      attributes: { trigger: 'page-read-answered', from: 'unread', to: 'read', durationMs: 40 },
    },
  ]);
});

test('a tracer that throws is logged and never reaches the publish flow', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(trace, 'getTracer').mockImplementation(() => {
    throw new Error('tracer unavailable');
  });

  expect(() =>
    recordPublishTransition({
      machine: 'page_read',
      trigger: 'page-read-answered',
      from: 'unread',
      to: 'read',
      reason: null,
      snapshotId: null,
      durationMs: 3,
    }),
  ).not.toThrow();
  expect(warn).toHaveBeenCalledWith('[publish-telemetry] span emit failed:', expect.any(Error));
});
