import { describe, expect, test, vi } from 'vitest';
import {
  CLOUD_RELEASE_PATH,
  cloudReleaseDocument,
  fetchCloudRelease,
  parseCloudMigrationFingerprint,
  parseCloudReleaseUploadMaxSize,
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

describe('the per-file upload limit in the release document', () => {
  const uploadLimits = {
    maxSize: 6 * 1024 * 1024 * 1024,
    singlePartMaxSize: 20 * 1024 * 1024,
    basePartSize: 8 * 1024 * 1024,
    maxConcurrentParts: 2,
  };

  test('the document publishes the upload limits it is given and its largest file size parses back', () => {
    const document = cloudReleaseDocument('b1d5ha', { migrationHashes: ['a1b2c3'], uploadLimits });
    expect(document).toMatchObject({ uploadLimits });
    expect(parseCloudReleaseUploadMaxSize(JSON.parse(JSON.stringify(document)))).toBe(
      6 * 1024 * 1024 * 1024,
    );
  });

  test.each([
    ['a document from a Worker that advertises no limits', { migrationHashes: ['a1b2c3'] }],
    ['limits of null', { uploadLimits: null }],
    ['limits given as a number', { uploadLimits: 104857600 }],
    ['a largest size given as text', { uploadLimits: { maxSize: '104857600' } }],
    ['a largest size of zero', { uploadLimits: { maxSize: 0 } }],
    ['a negative largest size', { uploadLimits: { maxSize: -1 } }],
    ['a fractional largest size', { uploadLimits: { maxSize: 1.5 } }],
    ['a largest size past the safe integers', { uploadLimits: { maxSize: 2 ** 53 } }],
    ['a body that is not an object', 'uploadLimits'],
    ['null', null],
  ])('reads no upload limit from %s', (_label, body) => {
    expect(parseCloudReleaseUploadMaxSize(body)).toBeNull();
  });
});
