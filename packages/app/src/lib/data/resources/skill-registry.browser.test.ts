import { OPENKNOWLEDGE_PLUGINS_REPO } from '@inkeep/openknowledge-core/constants/skills';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { queryClient } from '../query-client';
import { loadResource } from '../resource';
import { ResourceError } from '../resource-error';
import { discoveredSkills } from './discovered-skills';
import { popularSkills } from './popular-skills';

const SKILLS = {
  items: [{ name: 'notes', source: 'acme/skills', description: null, installs: 3 }],
  nextCursor: null,
};

let sent: URL[];

function replyWith(...replies: (() => Response)[]): void {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: URL | string) => {
      sent.push(new URL(String(url), window.location.href));
      const reply = replies[Math.min(sent.length, replies.length) - 1];
      if (reply === undefined) throw new Error('no reply');
      return reply();
    }),
  );
}

function tooManyRequests(retryAfterSeconds: number): () => Response {
  return () =>
    Response.json(
      { code: 'TOO_MANY_REQUESTS', message: 'Slow down' },
      { status: 429, headers: { 'Retry-After': String(retryAfterSeconds) } },
    );
}

async function failureOf(load: Promise<unknown>): Promise<ResourceError> {
  const error = await load.then(
    () => expect.unreachable('the load resolved'),
    (reason: unknown) => reason,
  );
  expect(error).toBeInstanceOf(ResourceError);
  return error as ResourceError;
}

beforeEach(() => {
  sent = [];
});

afterEach(() => {
  queryClient.clear();
  vi.unstubAllGlobals();
});

describe('the skills registry resources', () => {
  test('popular skills read the registry leaderboard with their limit, keeping what a newer server added', async () => {
    const newer = { ...SKILLS, items: [{ ...SKILLS.items[0], verified: true }], extra: true };
    replyWith(() => Response.json(newer));

    expect(await loadResource(popularSkills, {}, 10)).toEqual(newer);
    expect(sent.map(({ pathname, search }) => `${pathname}${search}`)).toEqual([
      '/v1/skill-registry?limit=10',
    ]);
  });

  test('the discovered skills read the registry for their source', async () => {
    replyWith(() =>
      Response.json({
        items: [{ name: 'notes', source: 'acme/skills', description: null, installs: 3 }],
      }),
    );

    await loadResource(discoveredSkills, {});

    expect(sent.map(({ pathname, search }) => `${pathname}${search}`)).toEqual([
      `/v1/skill-registry/discover?source=${encodeURIComponent(OPENKNOWLEDGE_PLUGINS_REPO)}`,
    ]);
  });

  test('a registry read retries no sooner than its Retry-After', async () => {
    const sentAt: number[] = [];
    replyWith(
      () => {
        sentAt.push(performance.now());
        return tooManyRequests(2)();
      },
      () => {
        sentAt.push(performance.now());
        return Response.json(SKILLS);
      },
    );

    expect(await loadResource(popularSkills, {}, 10)).toEqual(SKILLS);
    expect(sent).toHaveLength(2);
    const [first = 0, second = 0] = sentAt;
    expect(second - first).toBeGreaterThanOrEqual(2_000);
  });

  test('a registry refusal keeps a wait longer than the automatic retry budget', async () => {
    replyWith(tooManyRequests(30));

    const error = await failureOf(loadResource(popularSkills, {}, 10));

    expect(error).toMatchObject({
      status: 429,
      source: 'api',
      transient: true,
      retryAfterMs: 30_000,
    });
    expect(sent).toHaveLength(1);
  });
});
