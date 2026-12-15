const REPO_API_URL = 'https://api.github.com/repos/inkeep/openknowledge';

export async function getGitHubStars(init?: RequestInit): Promise<number | null> {
  const { signal: callerSignal, headers: callerHeaders, ...restInit } = init ?? {};
  const signal = callerSignal
    ? AbortSignal.any([AbortSignal.timeout(5_000), callerSignal])
    : AbortSignal.timeout(5_000);
  const headers = new Headers({
    accept: 'application/vnd.github+json',
    'user-agent': 'openknowledge.ai',
  });
  new Headers(callerHeaders).forEach((value, key) => {
    headers.set(key, value);
  });
  try {
    const res = await fetch(REPO_API_URL, {
      ...restInit,
      headers,
      signal,
    });
    if (!res.ok) {
      console.warn(`[github-stars] GitHub API responded ${res.status}`);
      return null;
    }
    const json = (await res.json()) as { stargazers_count?: unknown };
    return typeof json.stargazers_count === 'number' ? json.stargazers_count : null;
  } catch (err) {
    console.warn(
      `[github-stars] fetch failed: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}
