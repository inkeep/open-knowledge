import { describe, expect, test, vi } from 'vitest';
import {
  CLOUD_RELEASE_PATH,
  cloudReleaseDocument,
  fetchCloudRelease,
  parseCloudMigrationFingerprint,
  readCloudRelease,
} from './cloud.ts';

const ORIGIN = 'https://ok.example.com';

function serve(answer: (init?: RequestInit) => Response | Promise<Response>) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    if (url !== `${ORIGIN}${CLOUD_RELEASE_PATH}`) throw new Error(`unexpected ${url}`);
    return answer(init);
  });
}

function hangUntilAborted() {
  const seen: { signal?: AbortSignal | null } = {};
  const answer = (init?: RequestInit): Promise<Response> => {
    seen.signal = init?.signal;
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
    });
  };
  return { seen, answer };
}

describe('readCloudRelease', () => {
  test('reads the release document', async () => {
    const fetchImpl = serve(() => Response.json({ buildSha: 'abc', minAppVersion: '0.85.0' }));
    expect(await readCloudRelease(ORIGIN, { fetchImpl })).toEqual({
      kind: 'release',
      release: { buildSha: 'abc', minAppVersion: '0.85.0', appMajor: null },
    });
  });

  test.each([
    ['an HTTP failure', () => new Response('nope', { status: 503 }), 503],
    ['a body that is not JSON', () => new Response('<html>', { status: 200 }), 'invalid-body'],
    ['a JSON body that is not an object', () => Response.json('release'), 'invalid-body'],
    ['a failed request', () => Promise.reject(new TypeError('Failed to fetch')), 'network'],
  ])('names why %s left it unread', async (_label, answer, reason) => {
    expect(await readCloudRelease(ORIGIN, { fetchImpl: serve(answer) })).toEqual({
      kind: 'unread',
      reason,
    });
  });

  test('reports a caller abort as aborted, not as a failure', async () => {
    const controller = new AbortController();
    const hang = hangUntilAborted();
    const pending = readCloudRelease(ORIGIN, {
      fetchImpl: serve(hang.answer),
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(hang.seen.signal).toBeInstanceOf(AbortSignal));
    controller.abort();
    expect(hang.seen.signal?.aborted).toBe(true);
    expect(await pending).toEqual({ kind: 'aborted' });
  });

  test.each([
    ['without a caller signal', undefined],
    ['with a caller signal', new AbortController().signal],
  ])('gives up at its ten second deadline %s', { timeout: 2_000 }, async (_label, signal) => {
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    try {
      const hang = hangUntilAborted();
      const pending = readCloudRelease(ORIGIN, {
        fetchImpl: serve(hang.answer),
        ...(signal === undefined ? {} : { signal }),
      });
      await vi.waitFor(() => expect(hang.seen.signal).toBeInstanceOf(AbortSignal));
      expect(timeout).toHaveBeenCalledWith(10_000);
      deadline.abort(new DOMException('The operation timed out.', 'TimeoutError'));
      expect(await pending).toEqual({ kind: 'unread', reason: 'timeout' });
    } finally {
      timeout.mockRestore();
    }
  });
});

describe('fetchCloudRelease', () => {
  test('returns the release, or null when it cannot be read', async () => {
    expect(
      await fetchCloudRelease(
        ORIGIN,
        serve(() => Response.json({ minAppVersion: '0.85.0' })),
      ),
    ).toEqual({ buildSha: null, minAppVersion: '0.85.0', appMajor: null });
    expect(
      await fetchCloudRelease(
        ORIGIN,
        serve(() => new Response('', { status: 404 })),
      ),
    ).toBeNull();
  });
});

describe('the migration fingerprint in the release document', () => {
  const fingerprint = { migrationHashes: ['a1b2c3', 'd4e5f6', '0a1b2c'] };

  test('the document publishes the fingerprint it is given and parses back to it', () => {
    const document = cloudReleaseDocument('b1d5ha', fingerprint);
    expect(document).toMatchObject(fingerprint);
    expect(parseCloudMigrationFingerprint(JSON.parse(JSON.stringify(document)))).toEqual(
      fingerprint,
    );
  });

  test.each([
    ['a document from before the fingerprint', { buildSha: 'b1d5ha', minAppVersion: null }],
    [
      'a document naming only its last migration and their count',
      { migrationTag: 'a1b2c3', migrationCount: 39 },
    ],
    ['an empty history', { migrationHashes: [] }],
    ['a history with an empty hash', { migrationHashes: ['a1b2c3', ''] }],
    ['a history with a hash that is not text', { migrationHashes: ['a1b2c3', 39] }],
    ['a history given as text', { migrationHashes: 'a1b2c3' }],
    ['a body that is not an object', 'a1b2c3'],
    ['null', null],
  ])('reads no fingerprint from %s', (_label, body) => {
    expect(parseCloudMigrationFingerprint(body)).toBeNull();
  });
});
