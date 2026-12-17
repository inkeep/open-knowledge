import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { timeoutManager } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { documentMetadata } from '@/test-utils/document-versions-fetch.test-helper';
import { setBrowserBrainId } from '../brain-capabilities';
import { queryClient } from './query-client';
import { defineResource, loadResource } from './resource';
import { ResourceError } from './resource-error';
import { v1 } from './sources';

const BRAIN_ID = '12345678-1234-4234-8234-123456789012';

const headings = defineResource({
  name: 'test-v1-headings',
  version: 1,
  scope: 'project',
  source: v1(
    (api) => api.brains.documents.headings.list,
    ({ brainId }, documentId: string) => ({ brainId, documentId }),
  ),
});

const checkedHeadings = defineResource({
  name: 'test-v1-checked-headings',
  version: 1,
  scope: 'project',
  source: v1(
    (api) => api.brains.documents.headings.list,
    ({ brainId }, documentId: string) => ({ brainId, documentId }),
    { validation: 'full' },
  ),
});

const DOCUMENT_ID = generateResourceId('document');

const HEADINGS = {
  document: { ...documentMetadata('notes.md'), id: DOCUMENT_ID, title: 'Notes' },
  items: [{ level: 1, text: 'Notes', slug: 'notes' }],
  nextCursor: null,
};

interface Sent {
  readonly url: string;
  readonly signal: AbortSignal | null | undefined;
}

let sent: Sent[];

function replyWith(...replies: (() => Response | Promise<Response>)[]): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: URL | string, init: RequestInit = {}) => {
      sent.push({ url: String(url), signal: init.signal });
      const reply = replies[Math.min(sent.length, replies.length) - 1];
      if (reply === undefined) throw new Error('no reply');
      return reply();
    }),
  );
}

function refusal(status: number, code: string, headers?: HeadersInit): () => Response {
  return () => Response.json({ code, message: 'Refused' }, { status, headers });
}

async function failureOf(load: Promise<unknown>): Promise<ResourceError> {
  const error = await load.then(
    () => expect.unreachable('the load resolved'),
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(ResourceError);
  return error as ResourceError;
}

beforeEach(() => {
  sent = [];
  setBrowserBrainId(BRAIN_ID);
});

afterEach(() => {
  queryClient.clear();
  setBrowserBrainId(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('a v1 source', () => {
  test('calls its procedure with the connection project id and the resource parameters', async () => {
    replyWith(() => Response.json(HEADINGS));

    expect(await loadResource(headings, {}, DOCUMENT_ID)).toEqual(HEADINGS);
    const url = new URL(sent[0]?.url ?? '');
    expect(url.pathname).toBe(`/v1/brains/${BRAIN_ID}/documents/${DOCUMENT_ID}/headings`);
    expect(sent[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  test('retries one 503 after its Retry-After wait', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    replyWith(refusal(503, 'SERVICE_UNAVAILABLE', { 'Retry-After': '2' }), () =>
      Response.json(HEADINGS),
    );

    let retryDelay: number | undefined;
    const retryScheduled = Promise.withResolvers<void>();
    let schedulingQueryTimer = false;
    const scheduleQueryTimer = timeoutManager.setTimeout.bind(timeoutManager);
    vi.spyOn(timeoutManager, 'setTimeout').mockImplementation((callback, delay) => {
      schedulingQueryTimer = true;
      try {
        return scheduleQueryTimer(callback, delay);
      } finally {
        schedulingQueryTimer = false;
      }
    });
    const schedule = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => {
      const timer = schedule(callback, delay, ...args);
      if (!schedulingQueryTimer && sent.length === 1 && retryDelay === undefined) {
        retryDelay = delay;
        retryScheduled.resolve();
      }
      return timer;
    });

    const pending = loadResource(headings, {}, DOCUMENT_ID);
    await Promise.race([retryScheduled.promise, pending]);
    expect(retryDelay).toBe(2_000);
    await vi.advanceTimersByTimeAsync(1_999);
    expect(sent).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);

    expect(await pending).toEqual(HEADINGS);
    expect(sent).toHaveLength(2);
  });

  test('fails a 503 that asks for a longer wait with its status, source and wait', async () => {
    replyWith(refusal(503, 'SERVICE_UNAVAILABLE', { 'Retry-After': '30' }));

    const error = await failureOf(loadResource(headings, {}, DOCUMENT_ID));

    expect(error).toMatchObject({
      status: 503,
      source: 'api',
      retryAfterMs: 30_000,
      transient: true,
    });
    expect(sent).toHaveLength(1);
  });

  test('fails a 403 at once as a non-transient refusal', async () => {
    replyWith(refusal(403, 'FORBIDDEN'));

    const error = await failureOf(loadResource(headings, {}, DOCUMENT_ID));

    expect(error).toMatchObject({ status: 403, source: 'api', transient: false });
    expect(sent).toHaveLength(1);
  });

  test('fails at once without sending when no project API is reachable', async () => {
    vi.stubGlobal('okDesktop', {
      config: {
        projectKind: 'cloud',
        cloudProject: {
          origin: 'https://cloud.example',
          projectId: BRAIN_ID,
          projectUrl: `https://cloud.example/projects/${BRAIN_ID}`,
          issuer: 'https://cloud.example/auth',
        },
      },
      cloud: {},
    });
    replyWith(() => Response.json(HEADINGS));

    const error = await failureOf(loadResource(headings, {}, DOCUMENT_ID));

    expect(error).toMatchObject({ status: null, source: 'client', transient: false });
    expect(sent).toEqual([]);
  });

  test('logs the procedure and failing fields of an answer this build cannot read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    replyWith(() => Response.json({ ...HEADINGS, items: 'none' }));

    const error = await failureOf(loadResource(checkedHeadings, {}, DOCUMENT_ID));

    expect(error).toMatchObject({ source: 'response', transient: false });
    expect(warn).toHaveBeenCalledWith(
      '[resources] public API response this build cannot read',
      expect.objectContaining({
        procedure: 'brains.documents.headings.list',
        fields: expect.arrayContaining([expect.stringContaining('items')]),
      }),
    );
  });

  test('a projects procedure without a project in its route reads through the account API', async () => {
    const brains = v1(
      (api) => api.brains.list,
      (_connection, workspaceId: string) => ({ workspaceId }),
    );
    setBrowserBrainId(null);
    replyWith(() => Response.json({ items: [], nextCursor: null }));

    await brains.load({ signal: new AbortController().signal }, 'acme');

    expect(brains.api).toBe('account');
    const url = new URL(sent[0]?.url ?? '');
    expect(url.pathname).toBe('/v1/workspaces/acme/brains');
    expect(url.searchParams.has('workspaceId')).toBe(false);
  });
});
