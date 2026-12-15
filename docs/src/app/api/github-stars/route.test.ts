import { afterEach, expect, test, vi } from 'vitest';
import { GET } from './route';

const request = () => new Request('https://openknowledge.ai/api/github-stars');

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test('keeps a warm authorized count until it expires and coalesces its refresh', async () => {
  let clock = 1_000_000;
  let count = 123;
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
  vi.stubEnv('GITHUB_TOKEN', 'test-fixture-only');
  const upstream = vi.fn(async (_input: URL | RequestInfo, init?: RequestInit) => {
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-fixture-only');
    return Response.json({ stargazers_count: count });
  });
  vi.stubGlobal('fetch', upstream);

  const first = await GET(request());
  expect(await first.json()).toEqual({ stars: 123 });
  expect(first.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=3600');
  expect(upstream.mock.calls[0]?.[1]?.cache).toBe('no-store');
  count = 234;
  clock += 3_599_000;
  const warm = await GET(request());
  expect(await warm.json()).toEqual({ stars: 123 });
  expect(warm.headers.get('cache-control')).toBe('public, max-age=0, s-maxage=1');
  expect(upstream).toHaveBeenCalledTimes(1);

  clock += 1000;
  const fresh = await Promise.all(Array.from({ length: 8 }, () => GET(request())));
  const bodies = await Promise.all(fresh.map((response) => response.json()));
  expect(bodies).toEqual(Array.from({ length: 8 }, () => ({ stars: 234 })));
  expect(upstream).toHaveBeenCalledTimes(2);
});
