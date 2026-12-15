import { sharedExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { act, cleanup, renderHook } from '@testing-library/react';
import { getSchema } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { prepareSourceDiff } from './prepare-source-diff';
import {
  type DiffJob,
  type DiffReply,
  JOB_DEADLINE_MS,
  MAIN_PREVIEW_SCAN_CEILING,
  PREVIEW_INPUT_CEILING,
  RAW_PREVIEW_CEILING,
  WORKER_STARTUP_DEADLINE_MS,
  type WorkerMessage,
} from './protocol';
import { useDiffPresentation } from './use-diff-presentation';

vi.mock('../rendered-diff/diff-extensions', () => ({ diffSchema: getSchema(sharedExtensions) }));

class FakeWorker {
  static workers: FakeWorker[] = [];
  onmessage: ((event: MessageEvent<WorkerMessage>) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  request!: DiffJob;
  terminate = vi.fn();
  constructor() {
    FakeWorker.workers.push(this);
  }
  postMessage(request: DiffJob) {
    this.request = request;
  }
  ready() {
    this.onmessage?.({ data: { kind: 'ready' } } as MessageEvent<WorkerMessage>);
  }
  reply(reply: DiffReply) {
    this.onmessage?.({ data: reply } as MessageEvent<DiffReply>);
  }
}

const input = { identity: 'one', before: 'old\n', after: 'new\n' };
function sourceReply(worker: FakeWorker): DiffReply {
  const diff = prepareSourceDiff(worker.request.before, worker.request.after);
  if (!diff) throw new Error('fixture exceeds budget');
  return { mode: 'source', ok: true, diff };
}
function latest() {
  const worker = FakeWorker.workers.at(-1);
  if (!worker) throw new Error('Expected a comparison worker');
  if (!worker.request) act(() => worker.ready());
  return worker;
}

beforeEach(() => {
  FakeWorker.workers = [];
  vi.stubGlobal('Worker', FakeWorker);
  vi.useFakeTimers();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('comparison worker lifecycle', () => {
  test('Source preempts occupied rendered work and suppresses queued stale replies', () => {
    const { result, rerender, unmount } = renderHook(
      ({ mode }) => useDiffPresentation(input, mode),
      { initialProps: { mode: 'rendered' as 'rendered' | 'source' } },
    );
    const rendered = latest();
    const stale = rendered.onmessage;
    rerender({ mode: 'source' });
    expect(rendered.terminate).toHaveBeenCalledOnce();
    expect(latest().request.mode).toBe('source');
    act(() =>
      stale?.({
        data: { mode: 'rendered', ok: false, reason: 'parse' },
      } as MessageEvent<DiffReply>),
    );
    expect(FakeWorker.workers).toHaveLength(2);
    const source = latest();
    act(() => source.reply(sourceReply(source)));
    expect(result.current.body.status).toBe('source');
    expect(source.terminate).toHaveBeenCalledOnce();
    unmount();
    expect(source.terminate).toHaveBeenCalledOnce();
  });
  test('retry restarts Rendered after an automatic Source fallback', () => {
    const { result } = renderHook(() => useDiffPresentation(input, 'rendered'));
    act(() => latest().onerror?.(new ErrorEvent('error', { message: 'worker failed' })));
    const source = latest();
    expect(result.current.effectiveMode).toBe('source');
    act(() => result.current.retry());
    expect(source.terminate).toHaveBeenCalledOnce();
    expect(latest().request.mode).toBe('rendered');
    expect(result.current.effectiveMode).toBe('rendered');
    expect(result.current.fallbackReason).toBeNull();
    expect(result.current.body.status).toBe('loading');
  });
  test('each ready mode has a compute deadline, ending in bounded raw previews', () => {
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const large = { ...input, after: 'x'.repeat(RAW_PREVIEW_CEILING + 1) };
    const { result } = renderHook(() => useDiffPresentation(large, 'rendered'));
    const first = latest();
    act(() => vi.advanceTimersByTime(JOB_DEADLINE_MS));
    expect(first.terminate).toHaveBeenCalledOnce();
    expect(result.current.effectiveMode).toBe('source');
    expect(latest().request.mode).toBe('source');
    const second = latest();
    act(() => vi.advanceTimersByTime(JOB_DEADLINE_MS));
    expect(second.terminate).toHaveBeenCalledOnce();
    expect(result.current.body).toEqual({
      status: 'raw',
      before: 'old\n',
      after: 'x'.repeat(RAW_PREVIEW_CEILING),
      truncated: true,
      nearFirstChange: true,
    });
    expect(result.current.fallbackReason).toBe('budget');
    expect(log.mock.calls).toEqual(
      ['rendered', 'source'].map((mode) => [
        '[diff-presentation] comparison failed',
        {
          mode,
          reason: 'budget',
          beforeLength: large.before.length,
          afterLength: large.after.length,
          diagnostic: {
            phase: 'deadline',
            name: 'MainThreadDeadline',
            message: `Worker did not reply after ${JOB_DEADLINE_MS} ms; the main-thread bound is ${JOB_DEADLINE_MS} ms`,
          },
        },
      ]),
    );
    log.mockRestore();
    act(() => vi.advanceTimersByTime(JOB_DEADLINE_MS * 3));
    expect(FakeWorker.workers).toHaveLength(2);
  });
  test.each(['onerror', 'onmessageerror'] as const)(
    '%s explicitly falls back and terminates',
    (event) => {
      const { result } = renderHook(() => useDiffPresentation(input, 'source'));
      const worker = latest();
      act(() => worker[event]?.(new ErrorEvent('error', { message: 'worker failed' })));
      expect(worker.terminate).toHaveBeenCalledOnce();
      expect(result.current.body.status).toBe('raw');
      expect(result.current.fallbackReason).toBe('worker');
    },
  );
  test('a Source ceiling preserves retry of a transient Rendered failure', () => {
    const { result } = renderHook(() => useDiffPresentation(input, 'rendered'));
    const rendered = latest();
    act(() => vi.advanceTimersByTime(JOB_DEADLINE_MS));
    const source = latest();
    act(() => source.reply({ mode: 'source', ok: false, reason: 'ceiling' }));
    expect(rendered.terminate).toHaveBeenCalledOnce();
    expect(result.current.fallbackReason).toBe('ceiling');
    expect(result.current.retryReason).toBe('budget');
    act(() => result.current.retry());
    expect(latest().request.mode).toBe('rendered');
    expect(result.current.fallbackReason).toBeNull();
  });
  test('a Rendered startup timeout reaches raw within one startup window', () => {
    const { result } = renderHook(() => useDiffPresentation(input, 'rendered'));
    const worker = FakeWorker.workers[0];
    act(() => vi.advanceTimersByTime(WORKER_STARTUP_DEADLINE_MS));
    expect(result.current.body.status).toBe('raw');
    expect(result.current.fallbackReason).toBe('startup');
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(FakeWorker.workers).toHaveLength(1);
  });
  test.each(['parse', 'compute', 'ceiling'] as const)(
    'deterministic %s failures do not offer the same-input retry',
    (reason) => {
      const { result } = renderHook(() => useDiffPresentation(input, 'source'));
      const worker = latest();
      act(() => worker.reply({ mode: 'source', ok: false, reason }));
      expect(result.current.body.status).toBe('raw');
      expect(result.current.retryReason).toBeNull();
    },
  );
  test.each([
    {
      error: new TypeError('Worker schema initialization failed'),
      reason: 'initialization',
      retryReason: null,
    },
    {
      error: new TypeError(
        'Failed to fetch dynamically imported module: https://app.example/worker.js',
      ),
      reason: 'load',
      retryReason: 'load',
    },
  ] as const)(
    'pre-ready detailed errors classify $reason without another startup attempt',
    ({ error, reason, retryReason }) => {
      const { result } = renderHook(() => useDiffPresentation(input, 'rendered'));
      const worker = FakeWorker.workers[0];
      act(() => worker.onerror?.(new ErrorEvent('error', { error, message: error.message })));
      expect(result.current.body.status).toBe('raw');
      expect(result.current.fallbackReason).toBe(reason);
      expect(result.current.retryReason).toBe(retryReason);
      expect(FakeWorker.workers).toHaveLength(1);
      expect(worker.terminate).toHaveBeenCalledOnce();
    },
  );
  test('a plain pre-ready fetch error offers load recovery after one worker', () => {
    const { result } = renderHook(() => useDiffPresentation(input, 'rendered'));
    const worker = FakeWorker.workers[0];
    act(() => worker.onerror?.(new Event('error')));
    expect(result.current.body.status).toBe('raw');
    expect(result.current.fallbackReason).toBe('load');
    expect(result.current.retryReason).toBe('load');
    expect(FakeWorker.workers).toHaveLength(1);
    expect(worker.terminate).toHaveBeenCalledOnce();
    act(() => result.current.retry());
    expect(latest().request.mode).toBe('rendered');
  });
  test('a plain post-ready error remains a retryable transport failure', () => {
    const { result } = renderHook(() => useDiffPresentation(input, 'source'));
    const worker = latest();
    act(() => worker.onerror?.(new Event('error')));
    expect(result.current.body.status).toBe('raw');
    expect(result.current.fallbackReason).toBe('worker');
    expect(result.current.retryReason).toBe('worker');
    expect(worker.terminate).toHaveBeenCalledOnce();
  });
  test('a pre-ready messageerror does not open a second startup window', () => {
    const { result } = renderHook(() => useDiffPresentation(input, 'rendered'));
    const worker = FakeWorker.workers[0];
    act(() => worker.onmessageerror?.());
    expect(result.current.body.status).toBe('raw');
    expect(result.current.fallbackReason).toBe('initialization');
    expect(FakeWorker.workers).toHaveLength(1);
  });
  test('worker-unavailable recovery centres moderate inputs within a finite main scan budget', () => {
    const prefix = 'x'.repeat(MAIN_PREVIEW_SCAN_CEILING - 1);
    const pair = { ...input, before: `${prefix}old`, after: `${prefix}new` };
    const { result } = renderHook(() => useDiffPresentation(pair, 'source'));
    const worker = latest();
    act(() => worker.onerror?.(new ErrorEvent('error', { message: 'transport failed' })));
    expect(result.current.body).toMatchObject({
      status: 'raw',
      nearFirstChange: true,
      truncated: true,
    });
    if (result.current.body.status === 'raw') {
      expect(result.current.body.before).toContain('old');
      expect(result.current.body.after).toContain('new');
    }
  });
  test('asset startup does not consume the computation deadline', () => {
    const { result } = renderHook(() => useDiffPresentation(input, 'source'));
    const worker = FakeWorker.workers[0];
    act(() => vi.advanceTimersByTime(JOB_DEADLINE_MS + 500));
    expect(result.current.body.status).toBe('loading');
    expect(worker.request).toBeUndefined();
    act(() => worker.ready());
    act(() => vi.advanceTimersByTime(JOB_DEADLINE_MS - 1));
    act(() => worker.reply(sourceReply(worker)));
    expect(result.current.body.status).toBe('source');
  });
  test('a worker that never becomes ready has a finite startup bound', () => {
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { result } = renderHook(() => useDiffPresentation(input, 'source'));
    const worker = FakeWorker.workers[0];
    act(() => vi.advanceTimersByTime(WORKER_STARTUP_DEADLINE_MS));
    expect(worker.terminate).toHaveBeenCalledOnce();
    expect(worker.request).toBeUndefined();
    expect(result.current.fallbackReason).toBe('startup');
    expect(result.current.body.status).toBe('raw');
    expect(log).toHaveBeenCalledWith(
      '[diff-presentation] comparison failed',
      expect.objectContaining({
        reason: 'startup',
        diagnostic: {
          phase: 'startup',
          name: 'MainThreadDeadline',
          message: `Worker was not ready after ${WORKER_STARTUP_DEADLINE_MS} ms; the main-thread bound is ${WORKER_STARTUP_DEADLINE_MS} ms`,
        },
      }),
    );
    log.mockRestore();
  });
  test('oversized inputs still show an early change within the finite main scan budget', () => {
    const prefix = 'x'.repeat(50_000);
    const suffix = 'y'.repeat(PREVIEW_INPUT_CEILING / 2);
    const pair = { ...input, before: `${prefix}old${suffix}`, after: `${prefix}new${suffix}` };
    const { result } = renderHook(() => useDiffPresentation(pair, 'source'));
    expect(result.current.body.status).toBe('raw');
    expect(FakeWorker.workers).toHaveLength(0);
    if (result.current.body.status === 'raw') {
      expect(result.current.body.before).toContain('old');
      expect(result.current.body.after).toContain('new');
      expect(result.current.body.nearFirstChange).toBe(true);
      expect(result.current.body.before.length).toBeLessThanOrEqual(RAW_PREVIEW_CEILING);
    }
  });
  test('preview admission prevents cloning unlimited source snapshots', () => {
    const prefix = 'x'.repeat(PREVIEW_INPUT_CEILING / 2);
    const pair = { ...input, before: `${prefix}old`, after: `${prefix}new` };
    const { result } = renderHook(() => useDiffPresentation(pair, 'source'));
    expect(FakeWorker.workers).toHaveLength(0);
    expect(result.current.fallbackReason).toBe('ceiling');
    expect(result.current.body).toMatchObject({
      status: 'raw',
      nearFirstChange: false,
      truncated: true,
    });
  });
  test('constructor failures are handled without a synchronous comparison retry', () => {
    vi.stubGlobal(
      'Worker',
      class {
        constructor() {
          throw new Error('blocked');
        }
      },
    );
    const { result } = renderHook(() => useDiffPresentation(input, 'rendered'));
    expect(result.current.body.status).toBe('raw');
    expect(result.current.effectiveMode).toBe('source');
  });
  test('postMessage failure terminates the constructed worker', () => {
    vi.spyOn(FakeWorker.prototype, 'postMessage').mockImplementationOnce(() => {
      throw new Error('clone');
    });
    const { result } = renderHook(() => useDiffPresentation(input, 'source'));
    expect(latest().terminate).toHaveBeenCalledOnce();
    expect(result.current.body.status).toBe('raw');
  });
  test('selection and content changes mask the previous result during render', () => {
    const observations: string[] = [];
    const { rerender } = renderHook(
      ({ pair }) => {
        const presentation = useDiffPresentation(pair, 'source');
        observations.push(`${pair.identity}:${presentation.body.status}`);
        return presentation;
      },
      { initialProps: { pair: input } },
    );
    act(() => latest().reply(sourceReply(latest())));
    observations.length = 0;
    rerender({ pair: { ...input, identity: 'two' } });
    expect(observations[0]).toBe('two:loading');
    act(() => latest().reply(sourceReply(latest())));
    observations.length = 0;
    rerender({ pair: { ...input, identity: 'two', after: 'different\n' } });
    expect(observations[0]).toBe('two:loading');
  });
  test('unmount terminates an occupied worker and clears its deadline', () => {
    const { unmount } = renderHook(() => useDiffPresentation(input, 'rendered'));
    const worker = latest();
    unmount();
    expect(worker.terminate).toHaveBeenCalledOnce();
    act(() => vi.advanceTimersByTime(JOB_DEADLINE_MS * 3));
    expect(FakeWorker.workers).toHaveLength(1);
  });
  test('content the schema rejects falls back to Source without logging document text', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { result } = renderHook(() => useDiffPresentation(input, 'rendered'));
    const worker = latest();
    act(() =>
      worker.reply({
        mode: 'rendered',
        ok: true,
        beforeDoc: { type: 'doc', content: [{ type: 'text', text: 'leak-marker' }] },
        afterDoc: { type: 'doc', content: [{ type: 'paragraph' }] },
        changes: [],
        markChanges: [],
        stat: null,
      }),
    );
    expect(result.current.fallbackReason).toBe('schema');
    expect(latest().request.mode).toBe('source');
    expect(log).toHaveBeenCalledWith(
      '[diff-presentation] comparison failed',
      expect.objectContaining({ diagnostic: expect.objectContaining({ phase: 'hydrate' }) }),
    );
    expect(JSON.stringify(log.mock.calls)).not.toContain('leak-marker');
    log.mockRestore();
  });
  test('invalid rendered JSON falls back instead of silently discarding schema nodes', () => {
    const { result } = renderHook(() => useDiffPresentation(input, 'rendered'));
    const worker = latest();
    act(() =>
      worker.reply({
        mode: 'rendered',
        ok: true,
        beforeDoc: { type: 'doc', content: [{ type: 'unknown' }] },
        afterDoc: { type: 'doc' },
        changes: [],
        markChanges: [],
        stat: null,
      }),
    );
    expect(result.current.fallbackReason).toBe('schema');
    expect(latest().request.mode).toBe('source');
  });
});
