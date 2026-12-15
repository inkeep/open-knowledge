import { createPublicApiClient } from '@inkeep/openknowledge-core/public-api';
import { afterEach, expect, test, vi } from 'vitest';
import { publicApiError } from '@/test-utils/brain-api-fetch.test-helper';

const publish = vi.hoisted(() => vi.fn());
const listPages = vi.hoisted(() => vi.fn());
const answers = vi.hoisted(() => ({ states: [] as string[], rest: 'ready' }));

vi.mock('@/lib/public-api-client', () => ({
  connectPublicApi: async () => ({
    brains: {
      site: {
        pages: { list: listPages, publish },
        snapshots: {
          get: async ({ snapshotId }: { brainId: string; snapshotId: string }) => ({
            id: snapshotId,
            siteId: 'site-handbook',
            pageId: '5d0c2f53-9a54-4d5e-8f0e-6b7a2c1d9e88',
            status: answers.states.shift() ?? answers.rest,
            url: null,
            errorCode: null,
            warnings: [],
            startedAt: '2026-10-20T09:00:00.000Z',
            endedAt: null,
          }),
        },
      },
    },
  }),
}));

import { publishPage, readPageForDocument, waitForSnapshot } from './site-api';

afterEach(() => {
  publish.mockReset();
  vi.useRealTimers();
  listPages.mockClear();
  answers.states = [];
  answers.rest = 'ready';
});

test('returns the page matched by the document filter', async () => {
  const page = { id: 'page_roadmap', documentId: 'doc_roadmap' };
  listPages.mockResolvedValueOnce({ items: [page], nextCursor: null });
  expect(await readPageForDocument('brn_handbook', page.documentId)).toEqual({
    ok: true,
    value: page,
  });
});

test('a different document’s page cannot supply the unpublish target', async () => {
  listPages.mockResolvedValueOnce({
    items: [{ id: 'page_other', documentId: 'doc_other' }],
    nextCursor: null,
  });
  expect(await readPageForDocument('brn_handbook', 'doc_roadmap')).toMatchObject({
    ok: false,
    reason: 'unreadable',
  });
});

test('looks up the current document alone and reports an empty list as no publication', async () => {
  const signal = new AbortController().signal;
  listPages.mockResolvedValueOnce({ items: [], nextCursor: null });
  expect(await readPageForDocument('brn_handbook', 'doc_roadmap', signal)).toEqual({
    ok: true,
    value: null,
  });
  expect(listPages).toHaveBeenCalledExactlyOnceWith(
    { brainId: 'brn_handbook', documentId: 'doc_roadmap' },
    { signal },
  );
});

test('a lost publish reply is recovered once with the exact original request', async () => {
  const input = {
    brainId: 'brn_handbook',
    documentId: 'd1',
    card: 'card',
    diagrams: [{ sourceHash: 'a', light: 'l', dark: 'd' }],
    idempotencyKey: crypto.randomUUID(),
  };
  publish
    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValueOnce({ id: 's1' });
  expect(await publishPage(input, new AbortController().signal)).toMatchObject({
    ok: true,
    value: { id: 's1' },
  });
  expect(publish.mock.calls.map(([request]) => request)).toEqual([input, input]);
});

test('a rejected preview card is a definite refusal and is not retried', async () => {
  const client = createPublicApiClient({
    connection: { connectionType: 'cli' },
    origin: 'https://cloud.example.test',
    validation: 'except-outputs',
    fetch: async () => publicApiError(400, 'CARD_REFUSED', 'Card rejected'),
  });
  publish.mockImplementationOnce(client.brains.site.pages.publish);
  const result = await publishPage(
    {
      brainId: 'brn_handbook',
      documentId: 'd1',
      card: 'card',
      diagrams: [],
      idempotencyKey: crypto.randomUUID(),
    },
    new AbortController().signal,
  );
  expect(result).toEqual({ ok: false, reason: 'request-failed', status: 400 });
  expect(publish).toHaveBeenCalledTimes(1);
});

test.each([false, true])(
  'publish_in_progress after a lost reply (%s) distinguishes an uncertain publish from a refusal',
  async (lostReply) => {
    const client = createPublicApiClient({
      connection: { connectionType: 'cli' },
      origin: 'https://cloud.example.test',
      validation: 'except-outputs',
      fetch: async () =>
        publicApiError(409, 'CONCURRENT_OPERATION', 'A publish of this project is in progress'),
    });
    if (lostReply) publish.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    publish.mockImplementationOnce(client.brains.site.pages.publish);
    const result = await publishPage(
      {
        brainId: 'brn_handbook',
        documentId: 'd1',
        card: 'card',
        diagrams: [],
        idempotencyKey: crypto.randomUUID(),
      },
      new AbortController().signal,
    );
    expect(result).toEqual({
      ok: false,
      reason: lostReply ? 'unconfirmed' : 'publish-in-progress',
      status: 409,
    });
    expect(publish).toHaveBeenCalledTimes(lostReply ? 2 : 1);
  },
);

test('leaving a brain stops recovery of a lost publish reply', async () => {
  const lifetime = new AbortController();
  publish.mockImplementationOnce(async () => {
    lifetime.abort();
    throw new TypeError('Failed to fetch');
  });
  const result = await publishPage(
    {
      brainId: 'brn_handbook',
      documentId: 'd1',
      card: 'card',
      diagrams: [],
      idempotencyKey: crypto.randomUUID(),
    },
    lifetime.signal,
  );
  expect(result.ok).toBe(false);
  expect(publish).toHaveBeenCalledTimes(1);
});

function abortCalls(calls: readonly (readonly unknown[])[]): number {
  return calls.filter(([type]) => type === 'abort').length;
}

test('a wait on a long-lived signal releases the abort listener of every poll', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  answers.states = ['building', 'building', 'building'];
  const lifetime = new AbortController();
  const added = vi.spyOn(lifetime.signal, 'addEventListener');
  const removed = vi.spyOn(lifetime.signal, 'removeEventListener');

  const waited = waitForSnapshot('brn_handbook', 'n1', lifetime.signal);
  await vi.runAllTimersAsync();

  expect(await waited).toMatchObject({ ok: true, value: { status: 'ready' } });
  expect(abortCalls(added.mock.calls)).toBe(3);
  expect(abortCalls(removed.mock.calls)).toBe(3);
});

test('a snapshot in a state the app does not know is polled until it reaches a known state', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  answers.states = ['paused', 'paused', 'ready'];

  const waited = waitForSnapshot('brn_handbook', 'n1');
  await vi.runAllTimersAsync();

  expect(await waited).toMatchObject({ ok: true, value: { status: 'ready' } });
  expect(answers.states).toEqual([]);
});

test('a snapshot that stays in a state the app does not know ends the wait unreachable at the deadline', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
  answers.rest = 'paused';
  const startedAt = Date.now();

  const waited = waitForSnapshot('brn_handbook', 'n1');
  await vi.runAllTimersAsync();

  expect(await waited).toEqual({ ok: false, reason: 'unreachable', status: null });
  expect(Date.now() - startedAt).toBe(180_000);
});
