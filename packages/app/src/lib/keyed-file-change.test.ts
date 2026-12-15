import { afterEach, describe, expect, it, vi } from 'vitest';
import { switchBrainScope } from './brain-scope';
import { sendFileDelete, sendKeyedFileChange } from './keyed-file-change';
import { KEYED_FILE_CHANGE_TIMING, type KeyedFileChangeTiming } from './keyed-file-change-timing';
import { cutInFlight, takeBrainRequestScope } from './public-api-client';

vi.mock('./brain-api-fetch', async () => ({
  callBrainFiles: (await import('@/test-utils/brain-api-fetch.test-helper')).callBrainFilesByFetch,
  brainApiFetch: (path: string, { scope: _scope, ...init }: RequestInit & { scope?: unknown }) =>
    fetch(path, init),
}));

const lostAnswer = () =>
  Response.json(
    { type: 'urn:openknowledge:error:api-timeout', title: 'Gateway Timeout', status: 504 },
    { status: 504, headers: { 'content-type': 'application/problem+json' } },
  );

function timing(overrides: Partial<KeyedFileChangeTiming> = {}) {
  const waits: number[] = [];
  let clock = 0;
  const value: KeyedFileChangeTiming = {
    retryDelaysMs: [500, 1500, 3500],
    retryWindowMs: 20_000,
    now: () => clock,
    jitter: () => 1,
    wait: async (ms) => {
      waits.push(ms);
      clock += ms;
      return true;
    },
    ...overrides,
  };
  return { value, waits };
}

function answers(...queue: (() => Response | Promise<never>)[]) {
  const bodies: Record<string, unknown>[] = [];
  const fetch = vi.fn(async (_path: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    const next = queue.shift();
    if (next === undefined) throw new Error('no answer queued');
    return next();
  });
  vi.stubGlobal('fetch', fetch);
  return { fetch, bodies };
}

const send = (
  rules: KeyedFileChangeTiming,
  scope = takeBrainRequestScope(),
  fields: Record<string, unknown> = {},
) =>
  sendKeyedFileChange(
    'duplicateItem',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'file', id: 'doc_1', path: 'Note.md', ...fields }),
      scope,
    },
    rules,
  );

const sendByPath = (
  rules: KeyedFileChangeTiming,
  action: Parameters<typeof sendKeyedFileChange>[0],
  body: Record<string, unknown>,
) =>
  sendKeyedFileChange(
    action,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      scope: takeBrainRequestScope(),
    },
    rules,
  );

describe('sendKeyedFileChange', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('sends one idempotency key and resends it with the same body after a lost answer', async () => {
    const { bodies } = answers(lostAnswer, () =>
      Response.json({ path: 'Note copy' }, { status: 201 }),
    );
    const rules = timing();

    const answer = await send(rules.value);

    expect(answer.status).toBe(201);
    expect(await answer.json()).toEqual({ path: 'Note copy' });
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).toEqual({
      kind: 'file',
      id: 'doc_1',
      path: 'Note.md',
      idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/),
    });
    expect(bodies[1]).toEqual(bodies[0]);
    expect(rules.waits).toEqual([500]);
  });

  it('resends after a dropped connection and settles on the retry answer', async () => {
    const { bodies } = answers(
      () => Promise.reject(new TypeError('Failed to fetch')),
      () => Response.json({ path: 'Note copy' }, { status: 201 }),
    );

    const answer = await send(timing().value);

    expect(answer.status).toBe(201);
    expect(bodies[1]?.idempotencyKey).toBe(bodies[0]?.idempotencyKey);
  });

  const missing = () =>
    Response.json(
      { type: 'urn:openknowledge:error:doc-not-found', title: 'Missing', status: 404 },
      { status: 404 },
    );

  const rename = { fromPath: 'Note.md', toPath: 'Renamed.md' };

  it('settles on a refusal the retry answers without sending again', async () => {
    const { fetch } = answers(lostAnswer, missing);

    expect((await send(timing().value)).status).toBe(404);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('settles on a refusal the retry of a rename by ID answers', async () => {
    const { fetch } = answers(lostAnswer, missing);

    const answer = await sendByPath(timing().value, '/api/rename-path', {
      kind: 'file',
      id: 'doc_1',
      ...rename,
    });

    expect(answer.status).toBe(404);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['a rename', '/api/rename-path', { kind: 'file', ...rename }],
    ['a duplicate', 'duplicateItem', { kind: 'file', path: 'Note.md' }],
  ] as const)(
    'does not resend %s addressed only by path; its outcome stays unknown',
    async (_name, action, body) => {
      const { fetch } = answers(lostAnswer, () => Response.json({ path: 'Done' }, { status: 201 }));

      expect((await sendByPath(timing().value, action, body)).status).toBe(504);
      expect(fetch).toHaveBeenCalledTimes(1);
    },
  );

  it('resends a create, which names no existing item, with its key', async () => {
    const { bodies } = answers(lostAnswer, () =>
      Response.json({ path: 'New folder' }, { status: 201 }),
    );

    const answer = await sendByPath(timing().value, 'createFolder', { path: 'New folder' });

    expect(answer.status).toBe(201);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]?.idempotencyKey).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/));
    expect(bodies[1]?.idempotencyKey).toBe(bodies[0]?.idempotencyKey);
  });

  it('does not resend a refusal or a success', async () => {
    const { fetch } = answers(() =>
      Response.json(
        { type: 'urn:openknowledge:error:name-collision', title: 'Taken', status: 409 },
        { status: 409 },
      ),
    );

    expect((await send(timing().value)).status).toBe(409);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('keeps the first outcome unknown when a retry is not sent because the browser went offline', async () => {
    const { fetch } = answers(lostAnswer, () => Promise.reject(new TypeError('Failed to fetch')));
    const browser = { onLine: true };
    vi.stubGlobal('navigator', browser);
    const rules = timing({
      wait: async () => {
        browser.onLine = false;
        return true;
      },
    });

    expect((await send(rules.value)).status).toBe(504);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('gives back the lost answer once its retries are used, waiting longer each time', async () => {
    const { fetch } = answers(lostAnswer, lostAnswer, lostAnswer, lostAnswer);
    const rules = timing();

    expect((await send(rules.value)).status).toBe(504);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(rules.waits).toEqual([500, 1500, 3500]);
  });

  it('starts no retry that would begin after the retry window', async () => {
    const { fetch } = answers(lostAnswer, lostAnswer, lostAnswer);
    const rules = timing({ retryWindowMs: 1_900 });

    expect((await send(rules.value)).status).toBe(504);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(rules.waits).toEqual([500]);
  });

  it('stops after the retry window even if the wall clock steps back during the wait', async ({
    onTestFinished,
  }) => {
    const { fetch } = answers(lostAnswer, () => new Response(null, { status: 201 }));
    const elapsed = vi.spyOn(performance, 'now').mockReturnValue(0);
    const wall = vi.spyOn(Date, 'now').mockReturnValue(100_000);
    onTestFinished(() => {
      elapsed.mockRestore();
      wall.mockRestore();
    });
    const result = await send({
      ...KEYED_FILE_CHANGE_TIMING,
      wait: async () => {
        elapsed.mockReturnValue(21_000);
        wall.mockReturnValue(110_000);
        return true;
      },
    });
    expect(result.status).toBe(504);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([20_001, 601_000, -1])(
    'keeps the first outcome if the timer wakes at %i ms',
    async (elapsed) => {
      const { bodies } = answers(lostAnswer, () => new Response(null, { status: 201 }));
      let now = 0;
      const rules = timing({
        now: () => now,
        wait: async () => {
          now = elapsed;
          return true;
        },
      });
      expect((await send(rules.value)).status).toBe(504);
      expect(bodies).toHaveLength(1);
    },
  );

  it('stops retrying when the brain is left while it waits, and reports the change as cut off in flight', async () => {
    const { fetch } = answers(lostAnswer, lostAnswer);
    const scope = takeBrainRequestScope();
    const rules = timing({
      wait: async (_ms, signal) => {
        switchBrainScope({ brainPath: null });
        return !signal.aborted;
      },
    });

    const sent = send(rules.value, scope);

    const error = await sent.then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(cutInFlight(error)).toBe(true);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('sendFileDelete', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const remove = (
    rules: KeyedFileChangeTiming,
    fields: Record<string, unknown> = { id: 'doc_1' },
  ) =>
    sendFileDelete(
      '/api/delete-path',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'file', path: 'Note.md', ...fields }),
        scope: takeBrainRequestScope(),
      },
      rules,
    );

  it('settles on the answer of a retry that deletes the item', async () => {
    const { fetch, bodies } = answers(lostAnswer, () => Response.json({ deleted: true }));

    const response = await remove(timing().value);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ deleted: true });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(bodies[0]?.idempotencyKey).toBeUndefined();
  });

  it('keeps the first outcome unknown when a retry finds the item already gone', async () => {
    const { fetch } = answers(lostAnswer, () =>
      Response.json(
        { type: 'urn:openknowledge:error:doc-not-found', title: 'Missing', status: 404 },
        { status: 404 },
      ),
    );

    expect((await remove(timing().value)).status).toBe(504);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('keeps the first outcome unknown when a retry is not sent because the browser went offline', async () => {
    const { fetch } = answers(lostAnswer, () => Promise.reject(new TypeError('Failed to fetch')));
    const browser = { onLine: true };
    vi.stubGlobal('navigator', browser);
    const rules = timing({
      wait: async () => {
        browser.onLine = false;
        return true;
      },
    });

    expect((await remove(rules.value)).status).toBe(504);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['an ID', { id: 'doc_1' }],
    ['a link ID', { symlinkId: 'sym_1' }],
  ])('resends a delete addressed by %s', async (_name, fields) => {
    const { fetch } = answers(lostAnswer, () => Response.json({ deleted: true }));

    expect((await remove(timing().value, fields)).status).toBe(200);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('does not resend a delete addressed only by path; its outcome stays unknown', async () => {
    const { fetch } = answers(lostAnswer, () => Response.json({ deleted: true }));

    expect((await remove(timing().value, {})).status).toBe(504);
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});
