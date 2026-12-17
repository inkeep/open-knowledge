import type { HocuspocusProvider } from '@hocuspocus/provider';
import { isEditableTextDocFile } from '@inkeep/openknowledge-core';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import * as Y from 'yjs';
import { type DocumentStats, EMPTY_STATS } from '@/lib/document-stats';
import { useDocumentStats } from './use-document-stats';

function fakeProvider(source: string, documentPath: string): HocuspocusProvider {
  const document = new Y.Doc();
  document.getText('source').insert(0, source);
  return {
    document,
    configuration: { name: documentPath },
  } as unknown as HocuspocusProvider;
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function observeWorkerCounts(signal: AbortSignal) {
  let nextReply = Promise.withResolvers<unknown>();
  const replies: DocumentStats[] = [];
  const send = Worker.prototype.postMessage;
  const requests = vi.spyOn(Worker.prototype, 'postMessage').mockImplementation(function (
    this: Worker,
    source,
    options,
  ) {
    const reply = nextReply;
    this.addEventListener(
      'message',
      (event: MessageEvent<DocumentStats>) => {
        replies.push(event.data);
        reply.resolve(source);
      },
      { once: true, signal },
    );
    Reflect.apply(send, this, [source, options]);
  });
  async function waitForReply(source: string) {
    signal.throwIfAborted();
    const reply = nextReply;
    const abort = () => reply.reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    try {
      await act(async () => {
        expect(await reply.promise).toBe(source);
      });
    } finally {
      signal.removeEventListener('abort', abort);
    }
    nextReply = Promise.withResolvers<unknown>();
  }
  return { requests, replies, waitForReply };
}

describe('useDocumentStats', () => {
  test('reopening unchanged content reuses its derived statistics', async ({ signal }) => {
    const { requests, replies, waitForReply } = observeWorkerCounts(signal);
    const first = fakeProvider('**one** `two`', 'first');
    const second = fakeProvider('one', 'second');
    const { result, rerender } = renderHook(
      ({ provider, documentPath }) => useDocumentStats(provider, documentPath),
      { initialProps: { provider: first, documentPath: 'first' } },
    );
    expect(result.current).toBe('pending');
    expect(requests).not.toHaveBeenCalled();
    await waitForReply('**one** `two`');
    expect(result.current).toEqual({ words: 2, chars: 7, tokens: 2 });
    rerender({ provider: second, documentPath: 'second' });
    expect(requests.mock.calls.map(([source]) => source)).toEqual(['**one** `two`']);
    expect(result.current).toBe('pending');
    await waitForReply('one');
    expect(result.current).toEqual({ words: 1, chars: 3, tokens: 1 });
    rerender({ provider: first, documentPath: 'first' });
    expect(result.current).toEqual({ words: 2, chars: 7, tokens: 2 });
    expect(requests.mock.calls.map(([source]) => source)).toEqual(['**one** `two`', 'one']);
    expect(replies).toEqual([
      { words: 2, chars: 7, tokens: 2 },
      { words: 1, chars: 3, tokens: 1 },
    ]);
  });

  test('reopening content edited while hidden recomputes its statistics', async ({ signal }) => {
    const { requests, replies, waitForReply } = observeWorkerCounts(signal);
    const first = fakeProvider('**one** `two`', 'first');
    const second = fakeProvider('one', 'second');
    const { result, rerender } = renderHook(
      ({ provider, documentPath }) => useDocumentStats(provider, documentPath),
      { initialProps: { provider: first, documentPath: 'first' } },
    );
    await waitForReply('**one** `two`');
    expect(result.current).toEqual({ words: 2, chars: 7, tokens: 2 });
    rerender({ provider: second, documentPath: 'second' });
    await waitForReply('one');
    expect(result.current).toEqual({ words: 1, chars: 3, tokens: 1 });
    first.document.getText('source').insert(first.document.getText('source').length, ' three');
    rerender({ provider: first, documentPath: 'first' });
    expect(requests.mock.calls.map(([source]) => source)).toEqual(['**one** `two`', 'one']);
    expect(replies).toEqual([
      { words: 2, chars: 7, tokens: 2 },
      { words: 1, chars: 3, tokens: 1 },
    ]);
    expect(result.current).toBe('pending');
    await waitForReply('**one** `two` three');
    expect(result.current).toEqual({ words: 3, chars: 13, tokens: 4 });
    expect(requests.mock.calls.map(([source]) => source)).toEqual([
      '**one** `two`',
      'one',
      '**one** `two` three',
    ]);
    expect(replies.at(-1)).toEqual({ words: 3, chars: 13, tokens: 4 });
  });

  test('an active edit still refreshes statistics', async ({ signal }) => {
    const { waitForReply } = observeWorkerCounts(signal);
    const provider = fakeProvider('one', 'first');
    const { result } = renderHook(() => useDocumentStats(provider, 'first'));
    await waitForReply('one');
    expect(result.current).toEqual({ words: 1, chars: 3, tokens: 1 });
    act(() => provider.document.getText('source').insert(3, ' two'));
    await waitForReply('one two');
    expect(result.current).toEqual({ words: 2, chars: 7, tokens: 2 });
  });

  test.for([
    { source: 'one', expected: { words: 1, chars: 3, tokens: 1 } },
    { source: 'one two', expected: { words: 2, chars: 7, tokens: 2 } },
  ])(
    'a new document with the same name must count its own source: $source',
    async ({ source, expected }, { signal }) => {
      const { waitForReply } = observeWorkerCounts(signal);
      const first = fakeProvider('one', 'first');
      const replacement = fakeProvider(source, 'first');
      const { result, rerender } = renderHook(
        ({ provider }) => useDocumentStats(provider, 'first'),
        {
          initialProps: { provider: first },
        },
      );
      await waitForReply('one');
      expect(result.current).toEqual({ words: 1, chars: 3, tokens: 1 });
      rerender({ provider: replacement });
      expect(result.current).toBe('pending');
      await waitForReply(source);
      expect(result.current).toEqual(expected);
    },
  );

  test('a README whose kind the listing has not settled reports no statistics of either kind', ({
    signal,
  }) => {
    const { requests } = observeWorkerCounts(signal);
    const provider = fakeProvider('**one** two', 'README');
    const read = vi.spyOn(provider.document.getText('source'), 'toString');
    const { result } = renderHook(() => useDocumentStats(provider, 'README'));
    expect(result.current).toEqual(EMPTY_STATS);
    expect(read).not.toHaveBeenCalled();
    expect(requests).not.toHaveBeenCalled();
  });

  test('changing the file kind cannot reuse Markdown statistics for literal text', async ({
    signal,
  }) => {
    const { waitForReply } = observeWorkerCounts(signal);
    const provider = fakeProvider('**one**', 'first');
    const { result, rerender } = renderHook(
      ({ documentPath }) => useDocumentStats(provider, documentPath),
      {
        initialProps: { documentPath: 'first.md' },
      },
    );
    await waitForReply('**one**');
    expect(result.current).toEqual({ words: 1, chars: 3, tokens: 1 });
    rerender({ documentPath: 'first.csv' });
    expect(result.current).toBe('pending');
    await waitFor(() => expect(result.current).toEqual({ words: 1, chars: 7, tokens: 2 }));
  });

  test.each([
    {
      documentPath: 'glossary.csv',
      source: 'name,description\nwidget,**bold**\n',
      expected: { words: 2, chars: 33, tokens: 9 },
    },
    {
      documentPath: 'settings.json',
      source: '---\n{"name":"widget"}\n---\n',
      expected: { words: 1, chars: 26, tokens: 7 },
    },
  ])(
    '$documentPath counts its literal source instead of interpreting Markdown',
    async ({ documentPath, source, expected }) => {
      expect(isEditableTextDocFile(documentPath)).toBe(true);
      const provider = fakeProvider(source, documentPath);
      const { result } = renderHook(() => useDocumentStats(provider, documentPath));

      await waitFor(() => expect(result.current).toEqual(expected));
    },
  );
});
