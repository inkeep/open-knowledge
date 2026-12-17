import { beforeEach, expect, test, vi } from 'vitest';
import { copyLabels, createMarkdownCopy } from './markdown-copy';

const path = '/docs/features/skills.md';

beforeEach(({ onTestFinished }) => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
});

function setupCopy() {
  let label = 'Copy page';
  const action = createMarkdownCopy((status) => {
    label = copyLabels[status];
  });
  const writes: string[] = [];
  vi.stubGlobal('navigator', {
    clipboard: {
      async writeText(text: string) {
        writes.push(text);
      },
    },
  });
  return { action, label: () => label, writes };
}

test('reports a failed Markdown request without copying the error page', async () => {
  const { action, label, writes } = setupCopy();
  vi.stubGlobal('fetch', async () => new Response('Unavailable', { status: 503 }));
  await action.copy(path);
  expect(label()).toBe('Copy failed');
  expect(writes).toEqual([]);
});

test('reports Copy failed when the clipboard denies a write', async () => {
  const { action, label } = setupCopy();
  vi.stubGlobal('fetch', async () => new Response('# Skills'));
  vi.stubGlobal('navigator', {
    clipboard: {
      writeText: async () => {
        throw new DOMException('Clipboard access denied', 'NotAllowedError');
      },
    },
  });
  await action.copy(path);
  expect(label()).toBe('Copy failed');
  vi.advanceTimersByTime(2000);
  expect(label()).toBe('Copy page');
});

test('copies the page and dispose cancels its reset timer', async () => {
  const { action, label, writes } = setupCopy();
  vi.stubGlobal('fetch', async (url: string) =>
    url === path ? new Response('# Skills') : Response.error(),
  );
  await action.copy(path);
  expect(writes).toEqual(['# Skills']);
  expect(label()).toBe('Copied');
  expect(vi.getTimerCount()).toBe(1);
  action.dispose();
  expect(vi.getTimerCount()).toBe(0);
});

test('a late response cannot overwrite the latest copy or its status', async () => {
  const { action, label, writes } = setupCopy();
  const first = Promise.withResolvers<Response>();
  const request = vi
    .fn<typeof fetch>()
    .mockReturnValueOnce(first.promise)
    .mockResolvedValueOnce(new Response('# New'));
  vi.stubGlobal('fetch', request);
  const previous = action.copy(path);
  expect(request).toHaveBeenCalledWith(path);
  await action.copy(path);
  expect(writes).toEqual(['# New']);
  vi.advanceTimersByTime(1000);
  first.resolve(new Response('# Old'));
  await previous;
  expect(writes).toEqual(['# New']);
  expect(label()).toBe('Copied');
  vi.advanceTimersByTime(1000);
  expect(label()).toBe('Copy page');
  expect(vi.getTimerCount()).toBe(0);
});

test('an earlier clipboard completion cannot replace a newer failure', async () => {
  const { action, label } = setupCopy();
  const pending = Promise.withResolvers<void>();
  const started = Promise.withResolvers<string>();
  vi.stubGlobal('navigator', {
    clipboard: {
      writeText(text: string) {
        started.resolve(text);
        return pending.promise;
      },
    },
  });
  vi.stubGlobal(
    'fetch',
    vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('# First'))
      .mockResolvedValueOnce(Response.error()),
  );
  const previous = action.copy(path);
  expect(await started.promise).toBe('# First');
  await action.copy(path);
  expect(label()).toBe('Copy failed');
  pending.resolve();
  await previous;
  expect(label()).toBe('Copy failed');
  expect(vi.getTimerCount()).toBe(1);
});

test('starts a ClipboardItem write synchronously before fetch resolves for WebKit', async () => {
  const { action, label } = setupCopy();
  const response = Promise.withResolvers<Response>();
  vi.stubGlobal('fetch', () => response.promise);

  const itemCalls: unknown[][] = [];
  class FakeClipboardItem {
    items: Record<string, Blob | Promise<Blob>>;
    constructor(items: Record<string, Blob | Promise<Blob>>) {
      this.items = items;
    }
  }
  vi.stubGlobal('ClipboardItem', FakeClipboardItem);
  vi.stubGlobal('navigator', {
    clipboard: {
      async write(items: unknown[]) {
        itemCalls.push(items);
        const first = items[0] as FakeClipboardItem;
        const blob = await first.items['text/plain'];
        expect(await blob.text()).toBe('# Safari');
      },
      async writeText() {
        throw new Error('writeText should not be called when ClipboardItem succeeds');
      },
    },
  });

  const pending = action.copy(path);
  expect(itemCalls).toHaveLength(1);
  response.resolve(new Response('# Safari'));
  await pending;
  expect(label()).toBe('Copied');
});

test('falls back to writeText when ClipboardItem write rejects', async () => {
  const { action, label } = setupCopy();
  const writes: string[] = [];
  class FakeClipboardItem {
    items: Record<string, Blob | Promise<Blob>>;
    constructor(items: Record<string, Blob | Promise<Blob>>) {
      this.items = items;
    }
  }
  vi.stubGlobal('ClipboardItem', FakeClipboardItem);
  vi.stubGlobal('fetch', async () => new Response('# Fallback'));
  vi.stubGlobal('navigator', {
    clipboard: {
      async write() {
        throw new TypeError('Promise values unsupported');
      },
      async writeText(text: string) {
        writes.push(text);
      },
    },
  });

  await action.copy(path);
  expect(writes).toEqual(['# Fallback']);
  expect(label()).toBe('Copied');
});

test('emits no unhandled rejection when ClipboardItem write rejects before reading the blob', async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => {
    unhandled.push(reason);
  };
  process.on('unhandledRejection', onUnhandled);
  try {
    class FakeClipboardItem {
      items: Record<string, Blob | Promise<Blob>>;
      constructor(items: Record<string, Blob | Promise<Blob>>) {
        this.items = items;
      }
    }
    vi.stubGlobal('ClipboardItem', FakeClipboardItem);

    const { action, label } = setupCopy();
    vi.stubGlobal('navigator', {
      clipboard: {
        async write() {
          throw new DOMException('Write permission denied', 'NotAllowedError');
        },
        async writeText() {
          throw new DOMException('Write permission denied', 'NotAllowedError');
        },
      },
    });

    const failedResponse = Promise.withResolvers<Response>();
    vi.stubGlobal('fetch', () => failedResponse.promise);
    const failedCopy = action.copy(path);
    failedResponse.resolve(new Response('Unavailable', { status: 503 }));
    await failedCopy;
    expect(label()).toBe('Copy failed');

    const disposedResponse = Promise.withResolvers<Response>();
    vi.stubGlobal('fetch', () => disposedResponse.promise);
    const disposedCopy = action.copy(path);
    action.dispose();
    disposedResponse.resolve(new Response('# Late'));
    await disposedCopy;

    await Promise.resolve();
    await Promise.resolve();
    expect(unhandled).toEqual([]);
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});
