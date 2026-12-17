import { agentUploadKeyGenerations, type UploadClient } from '@inkeep/openknowledge-core/uploads';
import { expect, test } from 'vitest';
import { convergingClient, discardEarly, endEarly } from './upload-ending.ts';

const UPLOAD_ID = 'u-landed';
const ETAG = `"sha256-${'a'.repeat(64)}"`;
const ABORTED = { ok: false as const, kind: 'network' as const, error: 'aborted' };

type Answer = { readonly afterMs: number } | 'never' | 'unreachable';

const LANDED_ASSET = {
  kind: 'asset' as const,
  id: 'asset-1',
  brainId: 'brain-1',
  path: 'shots/landed.png',
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  size: 1,
  contentType: 'image/png',
  assetClass: 'png',
  mediaKind: 'image' as const,
  sha256: 'a'.repeat(64),
  etag: ETAG,
  executable: false,
  status: 'complete' as const,
  assetReason: null,
};

function uploadAnswer(
  uploadId: string,
  state: 'complete' | 'uploading' | 'incomplete',
  asset: typeof LANDED_ASSET | null = LANDED_ASSET,
) {
  return {
    id: uploadId,
    brainId: LANDED_ASSET.brainId,
    status: state,
    reason: state === 'incomplete' ? ('abandoned' as const) : null,
    path: 'shots/landed.png',
    name: 'landed.png',
    size: 1,
    mode: 'single' as const,
    partSize: 1,
    partCount: 1,
    partsReceived: state === 'complete' ? [1] : [],
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    requestId: null,
    createdBy: { id: 'usr-1', name: '', image: null, email: '' },
    createdAt: new Date().toISOString(),
    result:
      state === 'complete'
        ? {
            kind: 'asset' as const,
            asset,
            digest: { kind: 'sha256' as const, value: 'a'.repeat(64) },
            storedEtag: ETAG,
            deduped: false,
            storedAssetReason: null,
          }
        : null,
  };
}

function answer<T>(how: Answer, value: T, signal: AbortSignal | undefined) {
  if (how === 'unreachable') return Promise.resolve(ABORTED);
  return new Promise<T | typeof ABORTED>((resolve) => {
    const timer = how === 'never' ? undefined : setTimeout(() => resolve(value), how.afterMs);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve(ABORTED);
      },
      { once: true },
    );
  });
}

function fakeClient(options: {
  readonly state?: 'complete' | 'uploading';
  readonly readResult?: 'returned' | 'missing';
  readonly read?: Answer;
  readonly replays: readonly Answer[];
  readonly discard?: 'discarded' | 'already-discarded' | 'conflict-complete';
}) {
  const calls: string[] = [];
  let replay = 0;
  const client = {
    get: (uploadId, callOptions = {}) => {
      calls.push('get');
      const read = uploadAnswer(uploadId, options.state ?? 'complete');
      return answer(
        options.read ?? { afterMs: 0 },
        {
          ok: true as const,
          status: 200,
          value: options.readResult === 'missing' ? { ...read, result: null } : read,
        },
        callOptions.signal,
      );
    },
    complete: (uploadId, callOptions = {}) => {
      calls.push('complete');
      const how = options.replays[replay++] ?? 'unreachable';
      return answer(
        how,
        {
          ok: true as const,
          status: 200,
          value: { ...uploadAnswer(uploadId, 'complete'), status: 'complete' as const },
        },
        callOptions.signal,
      );
    },
    delete: async (uploadId) => {
      calls.push('delete');
      if (options.discard === 'discarded')
        return { ok: true as const, status: 200, value: uploadAnswer(uploadId, 'uploading') };
      if (options.discard === 'already-discarded')
        return {
          ok: false as const,
          kind: 'problem' as const,
          status: 404,
          problem: {
            type: 'urn:openknowledge:error:upload-not-found' as const,
            title: 'No upload with that ID.',
            status: 404,
            reason: 'discarded' as const,
          },
        };
      return {
        ok: false as const,
        kind: 'problem' as const,
        status: 409,
        problem: {
          type: 'urn:openknowledge:error:upload-state-conflict' as const,
          title: 'The upload is already complete.',
          status: 409,
          state: 'complete' as const,
        },
      };
    },
  } as Pick<UploadClient, 'get' | 'complete' | 'delete'> as UploadClient;
  return { client, calls };
}

const LANDED_WITH_ETAG = {
  kind: 'landed',
  landed: expect.objectContaining({
    status: 'complete',
    result: expect.objectContaining({ asset: LANDED_ASSET }),
  }),
};

test('a landed upload whose read carries its result is reported landed with that etag without completing again, even when every replay would hang', async () => {
  const { client, calls } = fakeClient({ replays: ['never', 'never'] });

  expect(await endEarly(client, { kind: 'aborted', uploadId: UPLOAD_ID })).toEqual(
    LANDED_WITH_ETAG,
  );
  expect(calls).toEqual(['get']);
});

test('a landed upload whose read carries no result and whose read and replay each take most of a probe window is reported landed with the replay answer', async () => {
  const { client, calls } = fakeClient({
    readResult: 'missing',
    read: { afterMs: 3_000 },
    replays: [{ afterMs: 3_000 }],
  });

  expect(await endEarly(client, { kind: 'aborted', uploadId: UPLOAD_ID })).toEqual(
    LANDED_WITH_ETAG,
  );
  expect(calls).toEqual(['get', 'complete']);
}, 20_000);

test('a landed upload whose read carries no result and whose first replay fails reads its etag from a second replay', async () => {
  const { client, calls } = fakeClient({
    readResult: 'missing',
    replays: ['unreachable', { afterMs: 0 }],
  });

  expect(await endEarly(client, { kind: 'aborted', uploadId: UPLOAD_ID })).toEqual(
    LANDED_WITH_ETAG,
  );
  expect(calls).toEqual(['get', 'complete', 'complete']);
});

test('a landed upload whose read carries no result and whose replays never answer is reported landed but unread, never as a pending discard', async () => {
  const { client, calls } = fakeClient({ readResult: 'missing', replays: ['never', 'never'] });

  expect(await endEarly(client, { kind: 'aborted', uploadId: UPLOAD_ID })).toEqual({
    kind: 'landed-unread',
    landed: { path: 'shots/landed.png', src: 'landed.png' },
  });
  expect(calls).not.toContain('delete');
}, 30_000);

test('an upload whose read says uploading but whose discard is refused as already complete is reported landed with its etag', async () => {
  const { client, calls } = fakeClient({
    state: 'uploading',
    discard: 'conflict-complete',
    replays: [{ afterMs: 0 }],
  });

  expect(
    await endEarly(client, {
      kind: 'refused',
      phase: 'part',
      uploadId: UPLOAD_ID,
      failure: ABORTED,
    }),
  ).toEqual(LANDED_WITH_ETAG);
  expect(calls).toEqual(['get', 'delete', 'complete']);
});

test('a read probe that times out on an upload that had landed is reconciled through the refused discard', async () => {
  const { client, calls } = fakeClient({
    read: 'never',
    discard: 'conflict-complete',
    replays: [{ afterMs: 0 }],
  });

  expect(await endEarly(client, { kind: 'aborted', uploadId: UPLOAD_ID })).toEqual(
    LANDED_WITH_ETAG,
  );
  expect(calls).toEqual(['get', 'delete', 'complete']);
}, 20_000);

test('a confirmed discard of an upload still uploading is reported discarded', async () => {
  const { client, calls } = fakeClient({ state: 'uploading', discard: 'discarded', replays: [] });

  expect(await endEarly(client, { kind: 'aborted', uploadId: UPLOAD_ID })).toEqual({
    kind: 'ended',
    discarded: true,
  });
  expect(calls).toEqual(['get', 'delete']);
});

test('a discard the cloud answers as an upload already gone is reported discarded', async () => {
  const { client, calls } = fakeClient({
    state: 'uploading',
    discard: 'already-discarded',
    replays: [],
  });

  expect(await endEarly(client, { kind: 'aborted', uploadId: UPLOAD_ID })).toEqual({
    kind: 'ended',
    discarded: true,
  });
  expect(calls).toEqual(['get', 'delete']);
});

test('an early discard counts an upload already gone as discarded and a completed one as not', async () => {
  for (const [discard, expected] of [
    ['discarded', true],
    ['already-discarded', true],
    ['conflict-complete', false],
  ] as const) {
    const { client, calls } = fakeClient({ discard, replays: [] });
    expect(await discardEarly(client, UPLOAD_ID), discard).toBe(expected);
    expect(calls).toEqual(['delete']);
  }
});

test('an interrupt before create answered claims no discard and touches nothing, since the cloud may still hold a reservation', async () => {
  const { client, calls } = fakeClient({ replays: [] });

  expect(await endEarly(client, { kind: 'aborted' })).toEqual({ kind: 'unanswered' });
  expect(calls).toEqual([]);
});

type ReplayedState =
  | 'not-found'
  | 'incomplete'
  | 'uploading'
  | 'complete'
  | 'complete-unknown'
  | 'complete-unread'
  | 'complete-trashed';

function replayingClient(
  generations: readonly ReplayedState[],
  completion: 'answers' | 'unreachable' = 'answers',
) {
  const calls: string[] = [];
  const keys: (string | undefined)[] = [];
  const stateOf = (uploadId: string) =>
    generations[Math.min(Number(uploadId.slice(2)) - 1, generations.length - 1)] ?? 'not-found';
  const replaying = {
    create: async (_request, options) => {
      calls.push('create');
      keys.push(options?.idempotencyKey);
      return {
        ok: true as const,
        status: 201,
        value: {
          ...uploadAnswer(`u-${keys.length}`, 'uploading'),
          kind: 'upload' as const,
          maxConcurrentParts: 1,
        },
      };
    },
    get: async (uploadId) => {
      calls.push('get');
      const state = stateOf(uploadId);
      if (state === 'not-found')
        return {
          ok: false as const,
          kind: 'problem' as const,
          status: 404,
          problem: {
            type: 'urn:openknowledge:error:upload-not-found' as const,
            title: 'No upload has that id.',
            status: 404,
          },
        };
      if (state === 'complete-unknown')
        return {
          ok: true as const,
          status: 200,
          value: {
            ...uploadAnswer(uploadId, 'complete'),
            result: { kind: 'unknown' as const, raw: { kind: 'archive' } },
          },
        };
      if (state === 'complete-unread')
        return {
          ok: true as const,
          status: 200,
          value: { ...uploadAnswer(uploadId, 'complete'), result: null },
        };
      if (state === 'complete-trashed')
        return { ok: true as const, status: 200, value: uploadAnswer(uploadId, 'complete', null) };
      return { ok: true as const, status: 200, value: uploadAnswer(uploadId, state) };
    },
    complete: async (uploadId) => {
      calls.push('complete');
      if (completion === 'unreachable') return ABORTED;
      return {
        ok: true as const,
        status: 200,
        value: { ...uploadAnswer(uploadId, 'complete'), status: 'complete' as const },
      };
    },
  } satisfies Pick<UploadClient, 'create' | 'get' | 'complete'>;
  return {
    client: convergingClient(
      replaying as Pick<UploadClient, 'create' | 'get' | 'complete'> as UploadClient,
    ),
    calls,
    keys,
  };
}

const REQUEST: Parameters<UploadClient['create']>[0] = {
  target: { kind: 'new', name: 'landed.png' },
  size: 1,
  contentType: 'image/png',
};

test('a completed upload with an unfamiliar result keeps its key and is not completed again', async () => {
  const { client, calls } = replayingClient(['complete-unknown']);
  await expect(client.create(REQUEST, { idempotencyKey: 'key' })).resolves.toMatchObject({
    ok: true,
    value: { kind: 'unknown', raw: { kind: 'archive' } },
  });
  expect(calls).toEqual(['create', 'get']);
});

test('the same file sent again while its earlier upload is still uploading joins that upload', async () => {
  const { client, calls } = replayingClient(['uploading']);

  const created = await client.create(REQUEST, { idempotencyKey: 'key' });

  expect(created).toMatchObject({ ok: true, value: { kind: 'upload', id: 'u-1' } });
  expect(calls).toEqual(['create', 'get']);
});

test('the same file sent again after its earlier upload landed answers the landed file its read carries without completing again', async () => {
  const { client, calls } = replayingClient(['complete'], 'unreachable');

  expect(await client.create(REQUEST, { idempotencyKey: 'key' })).toEqual({
    ok: true,
    status: 200,
    value: {
      kind: 'existing_asset',
      asset: LANDED_ASSET,
      uploadId: 'u-1',
      requestId: null,
      pageUrl: null,
    },
  });
  expect(calls).toEqual(['create', 'get']);
});

test('the same file sent again after its earlier upload landed with a read that carries no result completes it again to answer the landed file', async () => {
  const { client, calls } = replayingClient(['complete-unread']);

  expect(await client.create(REQUEST, { idempotencyKey: 'key' })).toEqual({
    ok: true,
    status: 200,
    value: {
      kind: 'existing_asset',
      asset: LANDED_ASSET,
      uploadId: 'u-1',
      requestId: null,
      pageUrl: null,
    },
  });
  expect(calls).toEqual(['create', 'get', 'complete']);
});

test.each(['not-found', 'incomplete'] as const)(
  'when every earlier upload under the key has ended (%s) the create is refused as a state conflict after trying every key generation, and nothing is completed',
  async (state) => {
    const { client, calls, keys } = replayingClient([state]);

    expect(await client.create(REQUEST, { idempotencyKey: 'key' })).toMatchObject({
      ok: false,
      kind: 'problem',
      status: 409,
      problem: { type: 'urn:openknowledge:error:upload-state-conflict' },
    });
    expect(keys).toEqual(agentUploadKeyGenerations('key'));
    expect(new Set(keys).size).toBe(keys.length);
    expect(calls).not.toContain('complete');
  },
);

test('a file whose earlier upload under the key has ended is sent again under a new key and joins the upload that key answers', async () => {
  const { client, keys } = replayingClient(['incomplete', 'uploading']);

  const created = await client.create(REQUEST, { idempotencyKey: 'key' });

  expect(created).toMatchObject({ ok: true, value: { kind: 'upload', id: 'u-2' } });
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBe('key');
  expect(keys[1]).not.toBe('key');
});

test('the same file sent again after its earlier upload landed but its file went to the trash is sent again under a new key and joins the upload that key answers', async () => {
  const { client, calls, keys } = replayingClient(['complete-trashed', 'uploading']);

  const created = await client.create(REQUEST, { idempotencyKey: 'key' });

  expect(created).toMatchObject({ ok: true, value: { kind: 'upload', id: 'u-2' } });
  expect(keys).toEqual(agentUploadKeyGenerations('key').slice(0, 2));
  expect(calls).toEqual(['create', 'get', 'create', 'get']);
});
