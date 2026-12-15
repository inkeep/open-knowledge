import { type Context, type Tracer, trace } from '@opentelemetry/api';
import { afterEach, beforeEach, expect, type Mock, test, vi } from 'vitest';
import { openFileConnectionTrace, trackFileConnection } from './file-connection-telemetry';

const spans: { name: string; attributes: unknown; parent: Context | undefined }[] = [];
let startSpanThrows = false;
let recording = true;
let getTracerSpy: Mock<typeof trace.getTracer>;

beforeEach(() => {
  spans.length = 0;
  startSpanThrows = false;
  recording = true;
  getTracerSpy = vi.spyOn(trace, 'getTracer').mockImplementation(
    () =>
      ({
        startSpan: (name: string, options: { attributes?: unknown }, parent?: Context) => {
          if (startSpanThrows) throw new Error('otel provider fault');
          spans.push({ name, attributes: options.attributes, parent });
          const isRecording = recording;
          return { end: () => undefined, isRecording: () => isRecording };
        },
      }) as unknown as Tracer,
  );
});

afterEach(() => {
  getTracerSpy.mockRestore();
});

function pageSpanContext(): Context | undefined {
  return spans.find((span) => span.name.endsWith('.transition'))?.parent;
}

test('each change of state records one span naming its trigger, cause and time in the old state', () => {
  let now = 0;
  const page = openFileConnectionTrace();
  const tracker = trackFileConnection<'live' | 'refused', 'rejected', 'doc-deleted'>(
    'live',
    'live',
    page,
    () => now,
  );
  expect(spans).toEqual([]);
  now = 1_500;
  tracker.enter('live', 'rejected', null);
  tracker.enter('refused', 'rejected', 'doc-deleted');
  tracker.enter('refused', 'rejected', 'doc-deleted');
  expect(spans.map(({ name, attributes }) => ({ name, attributes }))).toEqual([
    { name: 'ok.cloud.file_connection.page', attributes: undefined },
    {
      name: 'ok.cloud.file_connection.live.transition',
      attributes: {
        trigger: 'rejected',
        from: 'live',
        to: 'refused',
        cause: 'doc-deleted',
        durationMs: 1_500,
      },
    },
  ]);
});

test("one page's lookup and live transitions share that page's trace, and another page gets its own", () => {
  const page = openFileConnectionTrace();
  const lookup = trackFileConnection<'opening' | 'open', 'derived', never>(
    'lookup',
    'opening',
    page,
  );
  const live = trackFileConnection<'live' | 'retrying', 'retry-requested', never>(
    'live',
    'live',
    page,
  );
  lookup.enter('open', 'derived', null);
  live.enter('retrying', 'retry-requested', null);
  const transitions = spans.filter((span) => span.name.endsWith('.transition'));
  expect(transitions.map((span) => span.name)).toEqual([
    'ok.cloud.file_connection.lookup.transition',
    'ok.cloud.file_connection.live.transition',
  ]);
  expect(transitions[0]?.parent).toBe(transitions[1]?.parent);
  expect(trace.getSpan(transitions[0]?.parent as Context)).toBeDefined();
  expect(openFileConnectionTrace().parent()).not.toBe(transitions[0]?.parent);
});

test('a page opened before tracing records starts its trace once tracing records', () => {
  recording = false;
  const page = openFileConnectionTrace();
  const lookup = trackFileConnection<'opening' | 'open' | 'refused', 'derived', never>(
    'lookup',
    'opening',
    page,
  );
  lookup.enter('open', 'derived', null);
  recording = true;
  spans.length = 0;
  lookup.enter('refused', 'derived', null);
  lookup.enter('open', 'derived', null);
  const parents = spans.filter((span) => span.name.endsWith('.transition')).map((s) => s.parent);
  expect(parents).toHaveLength(2);
  expect(parents[0]).toBe(parents[1]);
  expect(trace.getSpan(pageSpanContext() as Context)).toBeDefined();
});

test('a page trace that reaches its span limit continues in a new page trace', () => {
  const page = openFileConnectionTrace(2);
  const lookup = trackFileConnection<'could-not-connect' | 'retrying', 'derived', never>(
    'lookup',
    'could-not-connect',
    page,
  );
  lookup.enter('retrying', 'derived', null);
  lookup.enter('could-not-connect', 'derived', null);
  lookup.enter('retrying', 'derived', null);
  expect(spans.map((span) => span.name)).toEqual([
    'ok.cloud.file_connection.page',
    'ok.cloud.file_connection.lookup.transition',
    'ok.cloud.file_connection.lookup.transition',
    'ok.cloud.file_connection.page',
    'ok.cloud.file_connection.lookup.transition',
  ]);
  const parents = spans.filter((span) => span.name.endsWith('.transition')).map((s) => s.parent);
  expect(parents[0]).toBe(parents[1]);
  expect(parents[2]).not.toBe(parents[1]);
  expect(trace.getSpan(parents[2] as Context)).toBeDefined();
});

test('a tracer fault does not escape', () => {
  startSpanThrows = true;
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const tracker = trackFileConnection<'opening' | 'open', 'derived', never>(
    'lookup',
    'opening',
    openFileConnectionTrace(),
  );
  expect(() => tracker.enter('open', 'derived', null)).not.toThrow();
  expect(warn).toHaveBeenCalled();
  warn.mockRestore();
});
