import { describe, expect, it } from 'vitest';
import { followLiveDocument } from './live-viewer-reads';

type ContentListener = (documentPaths: readonly string[] | undefined) => void;

function openLiveDocument(documentPath: string) {
  const contentListeners = new Set<ContentListener>();
  const reconnectListeners = new Set<() => void>();
  let reads = 0;
  const follower = followLiveDocument({
    documentPath,
    requestRead: () => {
      reads += 1;
    },
    subscribeContent: (listener) => {
      contentListeners.add(listener);
      return () => contentListeners.delete(listener);
    },
    subscribeReconnect: (listener) => {
      reconnectListeners.add(listener);
      return () => reconnectListeners.delete(listener);
    },
  });
  return {
    follower,
    reads: () => reads,
    contentChanged: (documentPaths: readonly string[] | undefined) => {
      for (const listener of contentListeners) listener(documentPaths);
    },
    reconnected: () => {
      for (const listener of reconnectListeners) listener();
    },
  };
}

describe('followLiveDocument', () => {
  it('reads again when the open file changes and no read is running', () => {
    const page = openLiveDocument('notes/log.txt');

    page.contentChanged(['notes/log.txt']);

    expect(page.reads()).toBe(1);
  });

  it.each([
    ['a change to every file', undefined],
    ['a batch naming the open file after another', ['notes/other.txt', 'notes/log.txt']],
  ])('reads again for %s', (_form, documentPaths) => {
    const page = openLiveDocument('notes/log.txt');

    page.contentChanged(documentPaths);

    expect(page.reads()).toBe(1);
  });

  it.each([
    ['a change to every file', undefined],
    ['a batch naming the open file after another', ['notes/other.txt', 'notes/log.txt']],
  ])(
    'reads once after a running read finishes when it was followed by %s',
    (_form, documentPaths) => {
      const page = openLiveDocument('notes/log.txt');
      page.follower.readStarted();

      page.contentChanged(documentPaths);
      page.follower.readSettled();

      expect(page.reads()).toBe(1);
    },
  );

  it('does not read when a different file changes', () => {
    const page = openLiveDocument('notes/log.txt');

    page.contentChanged(['notes/other.txt']);

    expect(page.reads()).toBe(0);
  });

  it('lets a running read finish and then reads once for every change that arrived meanwhile', () => {
    const page = openLiveDocument('notes/log.txt');
    page.follower.readStarted();

    page.contentChanged(['notes/log.txt']);
    page.contentChanged(undefined);
    page.contentChanged(['notes/other.txt', 'notes/log.txt']);

    expect(page.reads()).toBe(0);

    page.follower.readSettled();

    expect(page.reads()).toBe(1);

    page.follower.readStarted();
    page.follower.readSettled();

    expect(page.reads()).toBe(1);
  });

  it('reads once when the content connection comes back', () => {
    const page = openLiveDocument('notes/log.txt');

    page.reconnected();

    expect(page.reads()).toBe(1);
  });

  it('stops reading after the page closes', () => {
    const page = openLiveDocument('notes/log.txt');

    page.follower.dispose();
    page.contentChanged(['notes/log.txt']);
    page.contentChanged(undefined);
    page.reconnected();

    expect(page.reads()).toBe(0);
  });
});
