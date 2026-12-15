import { afterEach, beforeEach, expect, test } from 'vitest';
import { loadAssetText } from './asset-text-client';
import { switchBrainScope } from './brain-scope';

const originalFetch = globalThis.fetch;
const originalHref = window.location.href;
const requested: string[] = [];

beforeEach(() => {
  switchBrainScope({ brainPath: null });
  window.history.replaceState(null, '', '/');
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    requested.push(input instanceof Request ? input.url : String(input));
    return new Response('first line\nsecond line\n');
  }) as typeof globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  requested.length = 0;
  window.history.replaceState(null, '', originalHref);
});

test('a text read on a local brain downloads the file from the path download route, naming the listed version as its etag', async () => {
  const read = await loadAssetText('notes/a b.txt', new AbortController().signal, {
    version: '"v1"',
  });

  expect(read).toEqual({ ok: true, text: 'first line\nsecond line\n' });
  expect(requested).toEqual([
    '/v1/brains/local/assets/download?path=notes%2Fa%20b.txt&etag=%22v1%22',
  ]);
});
