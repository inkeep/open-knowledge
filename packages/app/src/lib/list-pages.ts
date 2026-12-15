import { PAGE_LIMIT_MAX } from '@inkeep/openknowledge-core/public-api';

export function nextPageQuery(cursor: string | undefined) {
  return { cursor, limit: PAGE_LIMIT_MAX };
}

export interface ListPage<Item> {
  readonly items: readonly Item[];
  readonly nextCursor?: string | null;
}

type ItemOf<Page extends ListPage<unknown>> = Page['items'][number];

export async function readListPages<Page extends ListPage<unknown>>(
  list: (cursor: string | undefined) => Promise<Page>,
  upTo = Number.POSITIVE_INFINITY,
): Promise<{ readonly first: Page; readonly items: ItemOf<Page>[]; readonly truncated: boolean }> {
  const first = await list(undefined);
  const items: ItemOf<Page>[] = [...first.items];
  const seen = new Set<string>();
  let cursor = first.nextCursor ?? null;
  while (cursor !== null && items.length < upTo) {
    if (seen.has(cursor)) throw new Error('The API repeated a page cursor.');
    seen.add(cursor);
    const page = await list(cursor);
    items.push(...page.items);
    cursor = page.nextCursor ?? null;
  }
  return {
    first,
    items: items.slice(0, upTo),
    truncated: items.length > upTo || cursor !== null,
  };
}

export async function readEveryPage<Page extends ListPage<unknown>>(
  list: (cursor: string | undefined) => Promise<Page>,
) {
  const { first, items } = await readListPages(list);
  return { ...first, items, nextCursor: null };
}
