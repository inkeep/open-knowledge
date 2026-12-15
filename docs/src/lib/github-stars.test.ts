import { describe, expect, test } from 'vitest';
import {
  createGitHubStarsLoader,
  githubStarsBuildCacheKey,
  githubStarsRequestInit,
  STARS_FAILURE_RETRY_MS,
  STARS_REVALIDATE_SECONDS,
} from './github-stars.ts';

function scripted(results: (number | null)[]) {
  const calls: { resolve: (count: number | null) => void }[] = [];
  return {
    calls,
    load: () =>
      new Promise<number | null>((resolve) => {
        calls.push({ resolve });
        if (results.length > 0) resolve(results.shift() ?? null);
      }),
  };
}

describe('createGitHubStarsLoader', () => {
  test('concurrent page renders share one in-flight request', async () => {
    const source = scripted([]);
    const getStars = createGitHubStarsLoader({ load: source.load, now: () => 0 });

    const pages = Array.from({ length: 40 }, () => getStars());
    expect(source.calls).toHaveLength(1);
    source.calls[0]?.resolve(4321);

    expect(await Promise.all(pages)).toEqual(
      Array(40).fill({ stars: 4321, expiresAt: STARS_REVALIDATE_SECONDS * 1000 }),
    );
    expect(source.calls).toHaveLength(1);
  });

  test('reuses a successful count for the revalidation window, then refetches', async () => {
    let clock = 0;
    const source = scripted([100, 200]);
    const getStars = createGitHubStarsLoader({ load: source.load, now: () => clock });

    expect((await getStars()).stars).toBe(100);
    clock = STARS_REVALIDATE_SECONDS * 1000 - 1;
    expect((await getStars()).stars).toBe(100);
    expect(source.calls).toHaveLength(1);

    clock = STARS_REVALIDATE_SECONDS * 1000;
    expect((await getStars()).stars).toBe(200);
    expect(source.calls).toHaveLength(2);
  });

  test('a failed fetch is shared for the retry backoff instead of retried per page', async () => {
    let clock = 0;
    const source = scripted([null, 300]);
    const getStars = createGitHubStarsLoader({ load: source.load, now: () => clock });

    expect(await getStars()).toEqual({ stars: null, expiresAt: STARS_FAILURE_RETRY_MS });
    clock = STARS_FAILURE_RETRY_MS - 1;
    for (let page = 0; page < 25; page++) expect((await getStars()).stars).toBeNull();
    expect(source.calls).toHaveLength(1);

    clock = STARS_FAILURE_RETRY_MS;
    expect((await getStars()).stars).toBe(300);
    expect(source.calls).toHaveLength(2);
  });

  test('a rejected load is not cached, so the next call retries', async () => {
    let attempts = 0;
    const getStars = createGitHubStarsLoader({
      load: () => {
        attempts++;
        return attempts === 1 ? Promise.reject(new Error('boom')) : Promise.resolve(7);
      },
      now: () => 0,
    });

    await expect(getStars()).rejects.toThrow('boom');
    expect((await getStars()).stars).toBe(7);
    expect(attempts).toBe(2);
  });
});

describe('githubStarsRequestInit', () => {
  test('stays unauthenticated when no token is set', () => {
    expect(githubStarsRequestInit({})).toEqual({});
  });

  test('sends GITHUB_TOKEN as a bearer token', () => {
    expect(githubStarsRequestInit({ GITHUB_TOKEN: 'ghs_a', GH_TOKEN: 'ghs_b' }).headers).toEqual({
      authorization: 'Bearer ghs_a',
    });
  });

  test('falls back to GH_TOKEN, and ignores an empty GITHUB_TOKEN', () => {
    expect(githubStarsRequestInit({ GITHUB_TOKEN: '', GH_TOKEN: 'ghs_b' }).headers).toEqual({
      authorization: 'Bearer ghs_b',
    });
  });
});

test('scopes immutable build cache entries to the deployment without changing runtime requests', () => {
  const first = { VERCEL_DEPLOYMENT_ID: 'build-one', GITHUB_TOKEN: 'fixture' };
  const second = { ...first, VERCEL_DEPLOYMENT_ID: 'build-two' };
  expect(githubStarsBuildCacheKey(first)).not.toBe(githubStarsBuildCacheKey(second));
  expect(githubStarsBuildCacheKey(first)).not.toContain('fixture');
  expect(githubStarsRequestInit(first)).toEqual(githubStarsRequestInit(second));
});
