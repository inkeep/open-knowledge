import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import {
  checkUnsettledRestore,
  dismissUnsettledRestore,
  resetHistoryRestoresForTests,
  restoreVersion,
  unsettledRestore,
} from '@/lib/history-restore';
import { brainApiRoute } from '@/test-utils/brain-api-fetch.test-helper';
import {
  documentContent,
  documentMetadataAnswer,
  readsDocumentVersion,
} from '@/test-utils/document-versions-fetch.test-helper';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';

vi.mock('@/lib/brain-api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-api-fetch')>()),
  callBrainFiles: (await import('@/test-utils/brain-api-fetch.test-helper')).callBrainFilesByFetch,
}));

const VERSION = 'b'.repeat(40);
const EARLIER = '# Notes\n\nEarlier words.\n';

let rollbacks: PromiseWithResolvers<Response>[];
let pageAnswers: Array<(signal: AbortSignal | null) => Promise<Response>>;
let abortedPageReads: number;

function answer(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const route = brainApiRoute(input);
  const metadata = documentMetadataAnswer(input);
  if (metadata !== null) return Promise.resolve(metadata);
  if (readsDocumentVersion(input) === VERSION)
    return Promise.resolve(
      Response.json({ version: VERSION, content: EARLIER, createdAt: '2026-04-17T00:00:00Z' }),
    );
  if (route === 'documents/content') {
    const next = pageAnswers.shift();
    if (next === undefined) throw new Error('an unexpected page read');
    return next(init?.signal ?? null);
  }
  if (String(input).includes('brain:restoreVersion')) {
    const rollback = Promise.withResolvers<Response>();
    rollbacks.push(rollback);
    return rollback.promise;
  }
  return Promise.resolve(new Response(null, { status: 404 }));
}

function pageHangsUntilAborted(signal: AbortSignal | null): Promise<Response> {
  return new Promise((_, reject) => {
    signal?.addEventListener('abort', () => {
      abortedPageReads += 1;
      reject(signal.reason);
    });
  });
}

function pageUnreadable(): Promise<Response> {
  return Promise.resolve(Response.json({ message: 'unavailable' }, { status: 503 }));
}

function pageHoldsNewerWords(): Promise<Response> {
  return Promise.resolve(Response.json(documentContent('notes.md', '# Notes\n\nNewer words.\n')));
}

const CHECK_FAILED_LOG = '[timeline] could not check an unconfirmed restore';

function checkFailedLogs(errors: { mock: { calls: unknown[][] } }): number {
  return errors.mock.calls.filter(([message]) => message === CHECK_FAILED_LOG).length;
}

async function restoreAwaitingItsCheck() {
  const sent = sendRestore();
  await vi.waitFor(() => expect(rollbacks).toHaveLength(1));
  rollbacks[0].resolve(gatewayTimeout());
  expect(await sent).toEqual({ kind: 'unconfirmed' });
  await phaseBecomes('check-failed');
}

function gatewayTimeout(): Response {
  return Response.json(
    { type: 'urn:openknowledge:error:api-timeout', title: 'Gateway Timeout', status: 504 },
    { status: 504 },
  );
}

function sendRestore() {
  return restoreVersion('notes.md', VERSION, new AbortController().signal);
}

async function phaseBecomes(phase: string) {
  await vi.waitFor(() => expect(unsettledRestore('notes.md')?.phase).toBe(phase));
}

beforeEach(() => {
  rollbacks = [];
  pageAnswers = [];
  abortedPageReads = 0;
  vi.stubGlobal('fetch', answer);
  publishListedDocuments(['notes.md']);
});

afterEach(() => {
  resetHistoryRestoresForTests();
  for (const rollback of rollbacks) rollback.resolve(new Response(null, { status: 409 }));
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the unsettled restore of a page', () => {
  test('a restore still being sent turns away another restore of the same page', async () => {
    const first = sendRestore();
    await vi.waitFor(() => expect(rollbacks).toHaveLength(1));

    expect(unsettledRestore('notes.md')?.phase).toBe('sending');
    expect(await sendRestore()).toEqual({ kind: 'busy' });
    expect(rollbacks).toHaveLength(1);

    rollbacks[0].resolve(Response.json({ ok: true }));
    expect(await first).toEqual({ kind: 'restored' });
    expect(unsettledRestore('notes.md')).toBeNull();
  });

  test('a brain switch forgets an unsettled restore', async () => {
    pageAnswers.push(() => new Promise(() => {}));
    const sent = sendRestore();
    await vi.waitFor(() => expect(rollbacks).toHaveLength(1));
    rollbacks[0].resolve(gatewayTimeout());
    expect(await sent).toEqual({ kind: 'unconfirmed' });
    await phaseBecomes('checking');

    switchBrainScope(getBrainScope());

    expect(unsettledRestore('notes.md')).toBeNull();
  });

  test('a restore whose brain is switched away while it is being sent leaves nothing behind once its answer is lost', async () => {
    const sent = sendRestore();
    await vi.waitFor(() => expect(rollbacks).toHaveLength(1));

    switchBrainScope(getBrainScope());
    rollbacks[0].resolve(gatewayTimeout());

    expect(await sent).toEqual({ kind: 'unconfirmed' });
    expect(unsettledRestore('notes.md')).toBeNull();
    expect(pageAnswers).toHaveLength(0);
  });

  test('a brain switch during a page check ends the check without logging it as a failed check', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    pageAnswers.push(pageUnreadable, pageHangsUntilAborted);
    await restoreAwaitingItsCheck();
    expect(checkFailedLogs(errors)).toBe(1);
    const check = checkUnsettledRestore('notes.md');
    await vi.waitFor(() => expect(pageAnswers).toHaveLength(0));

    switchBrainScope(getBrainScope());
    await check;

    expect(abortedPageReads).toBe(1);
    expect(checkFailedLogs(errors)).toBe(1);
    expect(unsettledRestore('notes.md')).toBeNull();
  });

  test.each([
    ['Dismiss', () => dismissUnsettledRestore('notes.md')],
    ['a brain switch', () => switchBrainScope(getBrainScope())],
  ])('%s ends the wait for a late answer and frees its check', async (_, removeRecord) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    pageAnswers.push(pageUnreadable, pageHoldsNewerWords);
    await restoreAwaitingItsCheck();
    let waiting = true;
    const check = checkUnsettledRestore('notes.md').then(() => {
      waiting = false;
    });
    await vi.waitFor(() => expect(pageAnswers).toHaveLength(0));
    expect(unsettledRestore('notes.md')?.phase).toBe('checking');

    removeRecord();

    await vi.waitFor(() => expect(waiting).toBe(false));
    await check;
    expect(vi.getTimerCount()).toBe(0);
    expect(unsettledRestore('notes.md')).toBeNull();
  });

  test('a late check from an earlier attempt leaves a newer restore of the page alone', async () => {
    const lateRead = Promise.withResolvers<Response>();
    pageAnswers.push(
      () => Promise.resolve(Response.json({ message: 'unavailable' }, { status: 503 })),
      () => lateRead.promise,
    );
    const first = sendRestore();
    await vi.waitFor(() => expect(rollbacks).toHaveLength(1));
    rollbacks[0].resolve(gatewayTimeout());
    await first;
    await phaseBecomes('check-failed');
    const lateCheck = checkUnsettledRestore('notes.md');
    await phaseBecomes('checking');
    dismissUnsettledRestore('notes.md');

    void sendRestore();
    await vi.waitFor(() => expect(rollbacks).toHaveLength(2));
    const newer = unsettledRestore('notes.md');
    lateRead.resolve(Response.json(documentContent('notes.md', EARLIER)));
    await lateCheck;

    expect(newer?.phase).toBe('sending');
    expect(unsettledRestore('notes.md')).toBe(newer);
    expect(await sendRestore()).toEqual({ kind: 'busy' });
  });
});
