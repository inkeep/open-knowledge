import { Hocuspocus, type LocalTransactionOrigin } from '@hocuspocus/server';
import { expect, test, vi } from 'vitest';

test('persists edits queued during an active store without overlapping storage hooks', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const firstStarted = Promise.withResolvers<void>();
  const releaseFirst = Promise.withResolvers<void>();
  const finalStored = Promise.withResolvers<void>();
  const persisted: string[] = [];
  let activeStores = 0;
  let maxActiveStores = 0;
  const server = new Hocuspocus({
    quiet: true,
    debounce: 20,
    maxDebounce: 100,
    async onStoreDocument({ document }) {
      activeStores++;
      maxActiveStores = Math.max(maxActiveStores, activeStores);
      const content = document.getText('source').toString();
      try {
        if (content === 'first') {
          firstStarted.resolve();
          await releaseFirst.promise;
        }
        persisted.push(content);
        if (content === 'first second third') finalStored.resolve();
      } finally {
        activeStores--;
      }
    },
  });
  const connection = await server.openDirectConnection('queued-stores');
  const document = connection.document;
  if (!document) throw new Error('Direct connection has no document');
  const origin: LocalTransactionOrigin = { source: 'local', context: { actor: 'test' } };
  const append = (text: string) => {
    document.transact(() => {
      const source = document.getText('source');
      source.insert(source.length, text);
    }, origin);
  };
  try {
    append('first');
    await vi.advanceTimersByTimeAsync(20);
    await firstStarted.promise;
    append(' second');
    await vi.advanceTimersByTimeAsync(20);
    append(' third');
    expect(persisted).toEqual([]);
    expect(activeStores).toBe(1);

    releaseFirst.resolve();
    await vi.advanceTimersByTimeAsync(20);
    await finalStored.promise;

    expect(persisted[0]).toBe('first');
    expect(persisted.at(-1)).toBe('first second third');
    expect(maxActiveStores).toBe(1);
    expect(activeStores).toBe(0);
  } finally {
    releaseFirst.resolve();
    try {
      await vi.advanceTimersByTimeAsync(100);
      await connection.disconnect();
    } finally {
      vi.useRealTimers();
      document.destroy();
    }
  }
});
