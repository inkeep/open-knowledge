import { type Span, type SpanOptions, type Tracer, trace } from '@opentelemetry/api';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { reportOutboxRecordTransition } from './outbox-record-telemetry';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('transition telemetry', () => {
  test('each record transition emits one span naming the trigger and both states', () => {
    const spans: Array<{ name: string; attributes: SpanOptions['attributes'] }> = [];
    vi.spyOn(trace, 'getTracer').mockReturnValue({
      startSpan: (name: string, options?: SpanOptions) => {
        spans.push({ name, attributes: options?.attributes });
        return {
          end: () => undefined,
          isRecording: () => true,
          spanContext: () => ({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1 }),
        } as unknown as Span;
      },
    } as unknown as Tracer);
    reportOutboxRecordTransition('operation-traced', 'queued', 'enqueued');
    reportOutboxRecordTransition('operation-traced', 'queued', 'claimed');
    reportOutboxRecordTransition('operation-traced', 'claimed', 'claimed');
    reportOutboxRecordTransition('operation-traced', 'listed', 'listed');
    reportOutboxRecordTransition('operation-traced', 'queued', 'enqueued');
    expect(
      spans
        .filter(({ name }) => name === 'ok.comments.outbox_record.transition')
        .map(({ name, attributes }) => [
          name,
          attributes?.trigger,
          attributes?.from,
          attributes?.to,
        ]),
    ).toEqual([
      ['ok.comments.outbox_record.transition', 'enqueued', 'opened', 'queued'],
      ['ok.comments.outbox_record.transition', 'claimed', 'queued', 'claimed'],
      ['ok.comments.outbox_record.transition', 'listed', 'claimed', 'listed'],
      ['ok.comments.outbox_record.transition', 'enqueued', 'opened', 'queued'],
    ]);
  });
});
