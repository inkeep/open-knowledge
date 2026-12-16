import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { queryClient } from '@/lib/data/query-client';
import { usePopularSkills } from './use-popular-skills';

const LEADERBOARD = {
  items: [{ name: 'design', source: 'o/r', description: null, installs: 900 }],
};

let answer: () => Response;

beforeEach(() => {
  answer = () => Response.json(LEADERBOARD);
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) =>
      new URL(String(input), window.location.href).pathname === '/v1/skill-registry'
        ? answer()
        : Response.json({}, { status: 404 }),
    ),
  );
});

afterEach(() => {
  queryClient.clear();
  vi.unstubAllGlobals();
});

test('the leaderboard reads the top 24 skills', async () => {
  const { result, unmount } = renderHook(() => usePopularSkills());

  await waitFor(() => expect(result.current.isPending).toBe(false));
  expect(result.current.skills).toEqual([
    {
      id: 'o/r/design',
      name: 'design',
      source: 'o/r',
      description: '',
      installs: 900,
      publisher: 'o',
    },
  ]);
  expect(result.current.failed).toBe(false);
  expect(vi.mocked(fetch).mock.calls.map(([input]) => String(input))).toContain(
    `${window.location.origin}/v1/skill-registry?limit=24`,
  );
  unmount();
});

test('a failed leaderboard reports failure and reads again on retry', async () => {
  answer = () => new Response('{}', { status: 500 });
  const { result, unmount } = renderHook(() => usePopularSkills());
  await waitFor(() => expect(result.current.failed).toBe(true));
  expect(result.current.skills).toEqual([]);

  answer = () => Response.json(LEADERBOARD);
  act(() => result.current.retry());

  await waitFor(() => expect(result.current.skills.map((skill) => skill.name)).toEqual(['design']));
  expect(result.current.failed).toBe(false);
  unmount();
});
