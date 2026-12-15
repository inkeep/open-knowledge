import { type Span, type SpanOptions, type Tracer, trace } from '@opentelemetry/api';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { consumePendingDocPanelTabRequest } from '@/components/doc-panel-events';
import {
  cancelThreadCardFocus,
  emitOpenThread,
  getActiveThread,
  getOpenThread,
  requestThreadCardFocus,
  subscribeOpenThread,
  takeThreadCardFocusRequest,
  toggleThread,
} from './thread-bus';

afterEach(() => {
  vi.restoreAllMocks();
  consumePendingDocPanelTabRequest();
});

function record(): { seen: (string | null)[]; stop: () => void } {
  const seen: (string | null)[] = [];
  const stop = subscribeOpenThread((id) => seen.push(id));
  return { seen, stop };
}

describe('the open-thread bus', () => {
  test('carries an id when a thread opens', () => {
    const bus = record();
    emitOpenThread('t1');
    expect(bus.seen).toEqual(['t1']);
    bus.stop();
  });

  test('carries null when it closes, so mirrors can clear', () => {
    const bus = record();
    emitOpenThread('t1');
    emitOpenThread(null);
    expect(bus.seen).toEqual(['t1', null]);
    bus.stop();
  });

  test('switching threads reports the new id, not a close first', () => {
    const bus = record();
    emitOpenThread('t1');
    emitOpenThread('t2');
    expect(bus.seen).toEqual(['t1', 't2']);
    bus.stop();
  });

  test('an unsubscribed listener stops hearing', () => {
    const bus = record();
    emitOpenThread('t1');
    bus.stop();
    emitOpenThread('t2');
    expect(bus.seen).toEqual(['t1']);
  });

  test('every listener sees the same signal', () => {
    const a = record();
    const b = record();
    emitOpenThread('t1');
    emitOpenThread(null);
    expect(a.seen).toEqual(b.seen);
    a.stop();
    b.stop();
  });
});

describe('opening a thread opens the Comments tab beside it', () => {
  test('an id requests the tab; a close leaves the panel alone', () => {
    consumePendingDocPanelTabRequest();
    emitOpenThread('t1');
    expect(consumePendingDocPanelTabRequest()).toBe('comments');

    emitOpenThread(null);
    expect(consumePendingDocPanelTabRequest()).toBeNull();
  });
});

describe('a brain switch', () => {
  test('closes the open thread and tells every mirror', async () => {
    const { getBrainScope, switchBrainScope } = await import('@/lib/brain-scope');
    emitOpenThread('t1');
    const bus = record();

    switchBrainScope(getBrainScope());

    expect(getOpenThread()).toBeNull();
    expect(getActiveThread()).toBeNull();
    expect(bus.seen).toEqual([null]);
    bus.stop();
  });
});

describe('a card focus request from a thread link', () => {
  test('is taken once by the thread it names', () => {
    requestThreadCardFocus('linked');
    emitOpenThread('linked');

    expect(takeThreadCardFocusRequest('linked')).toBe(true);
    expect(takeThreadCardFocusRequest('linked')).toBe(false);
  });

  test('is dropped when another thread opens before the linked card takes it', () => {
    requestThreadCardFocus('linked');
    emitOpenThread('other');
    emitOpenThread('linked');

    expect(takeThreadCardFocusRequest('linked')).toBe(false);
  });

  test('expires when the linked card never takes it', () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      requestThreadCardFocus('never-listed');
      vi.advanceTimersByTime(31_000);
      emitOpenThread('never-listed');

      expect(takeThreadCardFocusRequest('never-listed')).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('a card focus request released by its link', () => {
  test('is gone once it is cancelled', () => {
    requestThreadCardFocus('linked');
    cancelThreadCardFocus('linked');
    emitOpenThread('linked');

    expect(takeThreadCardFocusRequest('linked')).toBe(false);
  });
});

describe('the selection transitions it reports', () => {
  test('a brain switch is reported as a close, so the next open is reported too', async () => {
    const { getBrainScope, switchBrainScope } = await import('@/lib/brain-scope');
    emitOpenThread(null);
    const moves: unknown[] = [];
    vi.spyOn(trace, 'getTracer').mockReturnValue({
      startSpan: (name: string, options?: SpanOptions) => {
        if (name === 'ok.comments.thread_selection.transition') {
          const { trigger, from, to } = options?.attributes ?? {};
          moves.push({ trigger, from, to });
        }
        return {
          end: () => undefined,
          isRecording: () => true,
          spanContext: () => ({ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), traceFlags: 1 }),
        } as unknown as Span;
      },
    } as unknown as Tracer);

    emitOpenThread('t1');
    switchBrainScope(getBrainScope());
    emitOpenThread('t1');

    expect(moves).toEqual([
      { trigger: 'opened', from: 'closed', to: 'open' },
      { trigger: 'reset', from: 'open', to: 'closed' },
      { trigger: 'opened', from: 'closed', to: 'open' },
    ]);
    emitOpenThread(null);
  });
});

describe('the one toggle rule', () => {
  test('leaves opening to the caller and closes the open thread itself', () => {
    emitOpenThread(null);
    const open = vi.fn(() => emitOpenThread('a'));

    toggleThread('a', open);
    expect(open).toHaveBeenCalledOnce();
    expect(getOpenThread()).toBe('a');

    toggleThread('a', open);
    expect(open).toHaveBeenCalledOnce();
    expect(getOpenThread()).toBeNull();
  });
});
