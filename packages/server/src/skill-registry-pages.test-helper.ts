import { encodeLocalListCursor } from '@inkeep/openknowledge-core/local-api';
import { PAGE_CURSOR_MAX_LENGTH } from '@inkeep/openknowledge-core/public-api';
import { expect } from 'vitest';
import { z } from 'zod';

const RegistryPageSchema = z.object({
  items: z.array(
    z.object({
      name: z.string(),
      source: z.string(),
      description: z.null(),
      installs: z.number().nullable(),
    }),
  ),
  nextCursor: z.string().nullable(),
  totalCount: z.number().optional(),
});

type RegistryPage = z.infer<typeof RegistryPageSchema>;

export interface SkillRegistryPagesHost {
  request(path: string): Promise<Response>;
  answerUpstream(answer: (url: string) => Response): void;
}

const LEADERBOARD_SIZE = 130;

function leaderboard(): string {
  return JSON.stringify(
    Array.from({ length: LEADERBOARD_SIZE }, (_, index) => ({
      skillId: `skill-${'x'.repeat(180)}-${String(LEADERBOARD_SIZE - index).padStart(3, '0')}`,
      source: index % 4 < 2 ? 'zeta/tools' : 'acme/tools',
      installs: 1_000 - Math.floor(index / 4),
    })),
  );
}

export async function skillRegistryPagesContract(host: SkillRegistryPagesHost): Promise<void> {
  const fetched: string[] = [];
  host.answerUpstream((url) => {
    fetched.push(url);
    return new Response(leaderboard());
  });
  async function page(query: string): Promise<RegistryPage> {
    const response = await host.request(`/v1/skill-registry${query}`);
    expect(response.status, query).toBe(200);
    return RegistryPageSchema.parse(await response.json());
  }
  async function walk(query: string): Promise<RegistryPage[]> {
    const pages = [await page(query)];
    for (let next = pages[0]?.nextCursor; next !== null && next !== undefined; ) {
      const separator = query === '' ? '?' : '&';
      const read = await page(`${query}${separator}cursor=${encodeURIComponent(next)}`);
      pages.push(read);
      expect(next.length).toBeLessThanOrEqual(PAGE_CURSOR_MAX_LENGTH);
      next = read.nextCursor;
    }
    return pages;
  }

  const byDefault = await walk('');
  expect(byDefault.map(({ items }) => items.length)).toEqual([50, 50, 30]);
  const listed = byDefault.flatMap(({ items }) => items);
  expect(new Set(listed.map(({ name }) => name)).size).toBe(LEADERBOARD_SIZE);
  const installs = listed.map((listing) => listing.installs ?? -1);
  expect(installs).toEqual(installs.toSorted((a, b) => b - a));
  const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
  expect(listed).toEqual(
    listed.toSorted(
      (a, b) =>
        (b.installs ?? -1) - (a.installs ?? -1) ||
        byCodeUnit(a.source, b.source) ||
        byCodeUnit(a.name, b.name),
    ),
  );
  expect(fetched).toEqual(Array.from({ length: 3 }, () => 'https://www.skills.sh/'));

  expect((await walk('?limit=100')).map(({ items }) => items.length)).toEqual([100, 30]);
  const splitTies = await walk('?limit=51');
  expect(splitTies.map(({ items }) => items.length)).toEqual([51, 51, 28]);
  expect(new Set(splitTies.flatMap(({ items }) => items.map(({ name }) => name))).size).toBe(
    LEADERBOARD_SIZE,
  );

  expect(byDefault.every((listed) => !('totalCount' in listed))).toBe(true);
  expect(await page('?limit=5&includeTotalCount=false')).not.toHaveProperty('totalCount');
  for (const query of ['?includeTotalCount=true&limit=50', '?includeTotalCount=true&limit=51']) {
    const counted = await walk(query);
    expect(counted.length, query).toBeGreaterThan(1);
    expect(
      counted.map(({ totalCount }) => totalCount),
      query,
    ).toEqual(counted.map(() => LEADERBOARD_SIZE));
  }

  const leaderboardCursor = byDefault[0]?.nextCursor ?? '';
  fetched.length = 0;
  const digestCursor = encodeLocalListCursor([999, 'aaaaaaaaaaaaaaaa']);
  for (const refused of [
    '?cursor=not-a-registry-cursor',
    '?limit=101',
    `?cursor=${encodeURIComponent(digestCursor)}`,
  ])
    expect((await host.request(`/v1/skill-registry${refused}`)).status, refused).toBe(400);
  expect(fetched).toEqual([]);

  const board = JSON.parse(leaderboard()) as { skillId: string; installs: number }[];
  host.answerUpstream(() => new Response(JSON.stringify(board)));
  const opening = await page('?limit=1');
  const anchor = board.find(({ skillId }) => skillId === opening.items[0]?.name);
  if (anchor === undefined || opening.nextCursor === null)
    throw new Error('The first registry page has no anchor');
  const tiedWithAnchor = listed
    .filter((listing) => listing.installs === anchor.installs && listing.name !== anchor.skillId)
    .map(({ name }) => name);
  const openingInstalls = anchor.installs;
  for (const moved of [openingInstalls + 5_000, 1]) {
    anchor.installs = moved;
    const afterMove = await page(`?limit=100&cursor=${encodeURIComponent(opening.nextCursor)}`);
    expect(
      afterMove.items.map(({ name }) => name).slice(0, tiedWithAnchor.length),
      `installs ${moved}`,
    ).toEqual(tiedWithAnchor);
  }
  board.splice(board.indexOf(anchor), 1);
  const anchorGone = await host.request(
    `/v1/skill-registry?limit=1&cursor=${encodeURIComponent(opening.nextCursor)}`,
  );
  expect(anchorGone.status).toBe(412);

  host.answerUpstream(() => new Response('gone', { status: 404 }));
  for (const query of ['', `?cursor=${encodeURIComponent(leaderboardCursor)}`]) {
    const unread = await host.request(`/v1/skill-registry${query}`);
    expect(unread.status, query).toBe(503);
    expect(await unread.json()).toMatchObject({ code: 'REGISTRY_UNREACHABLE' });
  }
}
