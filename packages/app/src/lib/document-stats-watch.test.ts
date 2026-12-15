import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import type { DocumentStats } from './document-stats';
import { watchDocumentStats } from './document-stats-watch';

const workerScope: {
  onmessage: ((event: { data: string }) => void) | null;
  postMessage: (stats: DocumentStats) => void;
} = { onmessage: null, postMessage: () => undefined };

const workers: FakeWorker[] = [];
const sent: string[] = [];
const running = new Set<() => void>();

class FakeWorker {
  onmessage: ((event: { data: DocumentStats }) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessageerror: ((event: Event) => void) | null = null;
  readonly awaitingReply: string[] = [];
  terminated = false;

  constructor() {
    workers.push(this);
  }

  postMessage(source: string): void {
    sent.push(source);
    this.awaitingReply.push(source);
  }

  terminate(): void {
    this.terminated = true;
  }
}

function noteText(source: string): Y.Text {
  const text = new Y.Doc().getText('source');
  text.insert(0, source);
  return text;
}

function watch(text: Y.Text, plainText = false) {
  const emitted: (DocumentStats | 'pending')[] = [];
  const stop = watchDocumentStats(text, { plainText, onStats: (stats) => emitted.push(stats) });
  running.add(stop);
  return {
    emitted,
    stop: () => {
      running.delete(stop);
      stop();
    },
  };
}

function latestWorker(): FakeWorker {
  const worker = workers.at(-1);
  if (!worker) throw new Error('no counting worker was started');
  return worker;
}

function awaitingReply(): string[] {
  return workers.flatMap((worker) => worker.awaitingReply);
}

function replyToEarliestRequest(): void {
  const worker = latestWorker();
  if (worker.terminated) throw new Error('the counting worker was stopped');
  const source = worker.awaitingReply.shift();
  if (source === undefined) throw new Error('no count request is waiting for a reply');
  if (!workerScope.onmessage) throw new Error('the counting worker module did not load');
  workerScope.postMessage = (stats) => worker.onmessage?.({ data: stats });
  workerScope.onmessage({ data: source });
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('Worker', FakeWorker);
  vi.stubGlobal('self', workerScope);
  await import('./document-stats.worker');
});

afterEach(() => {
  for (const stop of running) stop();
  running.clear();
  workers.length = 0;
  sent.length = 0;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('watchDocumentStats', () => {
  test('an uncached note is counted after it is revealed, not while it is revealed', () => {
    const view = watch(noteText('**one** `two`'));

    expect(view.emitted).toEqual(['pending']);
    expect(sent).toEqual([]);

    vi.runOnlyPendingTimers();
    replyToEarliestRequest();

    expect(view.emitted).toEqual(['pending', { words: 2, chars: 7, tokens: 2 }]);
  });

  test('reopening unchanged content shows its counts at once without counting it again', () => {
    const first = noteText('**one** `two`');
    const firstView = watch(first);
    vi.runOnlyPendingTimers();
    replyToEarliestRequest();
    firstView.stop();
    const secondView = watch(noteText('one'));
    vi.runOnlyPendingTimers();
    replyToEarliestRequest();
    secondView.stop();

    const reopened = watch(first);

    expect(reopened.emitted).toEqual([{ words: 2, chars: 7, tokens: 2 }]);
    vi.runAllTimers();
    expect(reopened.emitted).toEqual([{ words: 2, chars: 7, tokens: 2 }]);
    expect(sent).toEqual(['**one** `two`', 'one']);
  });

  test('reopening content edited while hidden counts it again', () => {
    const text = noteText('**one** `two`');
    const firstView = watch(text);
    vi.runOnlyPendingTimers();
    replyToEarliestRequest();
    firstView.stop();
    text.insert(text.length, ' three');

    const reopened = watch(text);

    expect(reopened.emitted).toEqual(['pending']);
    vi.runOnlyPendingTimers();
    replyToEarliestRequest();
    expect(reopened.emitted).toEqual(['pending', { words: 3, chars: 13, tokens: 4 }]);
  });

  test('a replacement document cannot show the counts of the document it replaces', () => {
    const firstView = watch(noteText('one'));
    vi.runOnlyPendingTimers();
    replyToEarliestRequest();
    expect(firstView.emitted).toEqual(['pending', { words: 1, chars: 3, tokens: 1 }]);
    firstView.stop();

    const replacement = watch(noteText('one two'));

    expect(replacement.emitted).toEqual(['pending']);
    vi.runOnlyPendingTimers();
    replyToEarliestRequest();
    expect(replacement.emitted).toEqual(['pending', { words: 2, chars: 7, tokens: 2 }]);
  });

  test('counting the same content as literal text cannot reuse its Markdown counts', () => {
    const text = noteText('**one**');
    const markdownView = watch(text);
    vi.runOnlyPendingTimers();
    replyToEarliestRequest();
    expect(markdownView.emitted).toEqual(['pending', { words: 1, chars: 3, tokens: 1 }]);
    markdownView.stop();

    const literalView = watch(text, true);

    expect(literalView.emitted).toEqual(['pending']);
    vi.runOnlyPendingTimers();
    expect(literalView.emitted).toEqual(['pending', { words: 1, chars: 7, tokens: 2 }]);
  });

  test('an edit to the open note refreshes the counts it already shows', () => {
    const text = noteText('one');
    const view = watch(text);
    vi.runOnlyPendingTimers();
    replyToEarliestRequest();
    expect(view.emitted).toEqual(['pending', { words: 1, chars: 3, tokens: 1 }]);

    text.insert(3, ' two');
    vi.runOnlyPendingTimers();
    replyToEarliestRequest();

    expect(view.emitted).toEqual([
      'pending',
      { words: 1, chars: 3, tokens: 1 },
      { words: 2, chars: 7, tokens: 2 },
    ]);
  });

  test('a late reply for superseded content does not replace newer counts', () => {
    const text = noteText('one');
    const view = watch(text);
    vi.runOnlyPendingTimers();
    replyToEarliestRequest();
    text.insert(3, ' two');
    vi.runOnlyPendingTimers();
    expect(awaitingReply()).toEqual(['one two']);
    text.delete(3, 4);
    vi.runOnlyPendingTimers();
    expect(view.emitted.at(-1)).toEqual({ words: 1, chars: 3, tokens: 1 });

    replyToEarliestRequest();

    expect(view.emitted.at(-1)).toEqual({ words: 1, chars: 3, tokens: 1 });
    expect(view.emitted).not.toContainEqual({ words: 2, chars: 7, tokens: 2 });
  });

  test('an edit that falls due while a count is in flight is counted after its reply', () => {
    const text = noteText('one');
    const view = watch(text);
    vi.runOnlyPendingTimers();
    text.insert(3, ' two');
    vi.runOnlyPendingTimers();
    expect(awaitingReply()).toEqual(['one']);

    replyToEarliestRequest();

    expect(view.emitted).toEqual(['pending']);
    expect(awaitingReply()).toEqual(['one two']);
    replyToEarliestRequest();
    expect(view.emitted).toEqual(['pending', { words: 2, chars: 7, tokens: 2 }]);
  });

  test('a note edited from the moment it is revealed shows its counts while the editing continues', () => {
    const keystrokeIntervalMs = 100;
    const keystrokes = 30;
    const text = noteText('one');
    const view = watch(text);
    text.insert(text.length, ' t');

    for (let typed = 1; typed < keystrokes; typed++) {
      vi.advanceTimersByTime(keystrokeIntervalMs);
      if (awaitingReply().length > 0) replyToEarliestRequest();
      text.insert(text.length, 'w');
    }

    expect(text.toString()).toBe(`one t${'w'.repeat(keystrokes - 1)}`);
    expect(view.emitted[0]).toBe('pending');
    expect(view.emitted.at(-1)).toEqual(expect.objectContaining({ words: 2 }));
  });

  test('a worker that fails hands counting to the main thread', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const text = noteText('**one** `two`');
    const view = watch(text);
    vi.runOnlyPendingTimers();

    latestWorker().onerror?.(new Event('error'));

    expect(view.emitted).toEqual(['pending', { words: 2, chars: 7, tokens: 2 }]);
    text.insert(text.length, ' three');
    vi.runOnlyPendingTimers();
    expect(view.emitted.at(-1)).toEqual({ words: 3, chars: 13, tokens: 4 });
    expect(sent).toEqual(['**one** `two`']);
  });
});
