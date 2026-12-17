import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { replaceRoute } from '@/lib/app-route';
import { hashFromThreadId, threadIdFromHash } from '@/lib/doc-hash';

const fixture = vi.hoisted(() => ({ documentPath: '' }));

vi.mock('./v1-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./v1-client')>()),
  readCommentThread: async () => ({ ok: true, value: { path: `${fixture.documentPath}.md` } }),
}));

import { emitOpenThread, getThreadCardFocusRequest } from './thread-bus';
import { openThreadLink } from './thread-link';

const THREAD_ID = 'thread-link-give-up';
let startHash = '';

beforeEach(() => {
  startHash = window.location.hash;
  fixture.documentPath = `never-opened-${crypto.randomUUID()}`;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
});

afterEach(() => {
  vi.useRealTimers();
  emitOpenThread(null);
  window.history.replaceState(null, '', startHash === '' ? window.location.pathname : startHash);
});

async function openLinkToUnopenedDocument(): Promise<void> {
  const link = hashFromThreadId(THREAD_ID);
  expect(threadIdFromHash(link)).toBe(THREAD_ID);
  window.history.replaceState(null, '', link);
  openThreadLink(link, null, replaceRoute);
  for (let turn = 0; turn < 10 && getThreadCardFocusRequest() === null; turn += 1)
    await vi.advanceTimersByTimeAsync(1);
  expect(getThreadCardFocusRequest()).toBe(THREAD_ID);
}

test('a thread link whose reveal times out releases its card focus request', async () => {
  await openLinkToUnopenedDocument();

  await vi.advanceTimersByTimeAsync(10_000);

  expect(getThreadCardFocusRequest()).toBeNull();
});

test('a thread link whose reveal the person interrupts releases its card focus request', async () => {
  await openLinkToUnopenedDocument();

  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));

  expect(getThreadCardFocusRequest()).toBeNull();
});

test('a thread link opens the document at the file path the thread names', async () => {
  fixture.documentPath = 'guides/setup';
  await openLinkToUnopenedDocument();

  expect(window.location.hash).toBe('#/guides/setup.md');
});
