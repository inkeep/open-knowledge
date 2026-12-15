import { randomUUID } from 'node:crypto';
import { getGitHubStars } from '@inkeep/openknowledge-core';
import { unstable_cache } from 'next/cache';

export const STARS_REVALIDATE_SECONDS = 3600;
export const STARS_FAILURE_RETRY_MS = 300_000;

type StarsEnv = Readonly<Record<string, string | undefined>>;

interface StarsSnapshot {
  stars: number | null;
  expiresAt: number;
}

export function githubStarsRequestInit(env: StarsEnv): RequestInit {
  const token = env.GITHUB_TOKEN || env.GH_TOKEN;
  return token ? { headers: { authorization: `Bearer ${token}` } } : {};
}

const localBuildScope = randomUUID();

export function githubStarsBuildCacheKey(env: StarsEnv): string {
  return `product-docs-github-stars:${env.VERCEL_DEPLOYMENT_ID || localBuildScope}`;
}

export function createGitHubStarsLoader(deps: {
  load: () => Promise<number | null>;
  now?: () => number;
}): () => Promise<StarsSnapshot> {
  const now = deps.now ?? (() => Date.now());
  let entry: { result: Promise<StarsSnapshot>; expiresAt: number } | null = null;

  return () => {
    if (entry && now() < entry.expiresAt) return entry.result;
    const pending: NonNullable<typeof entry> = {
      expiresAt: Number.POSITIVE_INFINITY,
      result: deps.load().then(
        (stars) => {
          const expiresAt =
            now() + (stars === null ? STARS_FAILURE_RETRY_MS : STARS_REVALIDATE_SECONDS * 1000);
          pending.expiresAt = expiresAt;
          return { stars, expiresAt };
        },
        (error: unknown) => {
          if (entry === pending) entry = null;
          throw error;
        },
      ),
    };
    entry = pending;
    return pending.result;
  };
}

export const getDocsGitHubStars = createGitHubStarsLoader({
  load: () => getGitHubStars({ ...githubStarsRequestInit(process.env), cache: 'no-store' }),
});

const missingBuildStars = new Error('GitHub star count is unavailable for the build seed');

const getCachedBuildStars = unstable_cache(async () => {
  const stars = await getGitHubStars({ ...githubStarsRequestInit(process.env), cache: 'no-store' });
  if (stars === null) throw missingBuildStars;
  return stars;
}, [githubStarsBuildCacheKey(process.env)]);

export const getDocsBuildGitHubStars = createGitHubStarsLoader({
  async load() {
    try {
      return await getCachedBuildStars();
    } catch (error) {
      if (error === missingBuildStars) return null;
      throw error;
    }
  },
});
