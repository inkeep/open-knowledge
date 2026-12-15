import { nextPageQuery } from '@/lib/list-pages';

export type PageRequest = ReturnType<typeof nextPageQuery>;

export type PageWalk<TPage> =
  | { readonly complete: true; readonly pages: readonly [TPage, ...TPage[]] }
  | {
      readonly complete: false;
      readonly pages: readonly [TPage, ...TPage[]];
      readonly cause: unknown;
    };

export async function walkEveryPage<TPage extends { readonly nextCursor: string | null }>(
  readPage: (request: PageRequest) => Promise<TPage>,
  signal: AbortSignal | undefined,
): Promise<PageWalk<TPage>> {
  const pages: [TPage, ...TPage[]] = [await readPage(nextPageQuery(undefined))];
  const seen = new Set<string>();
  let cursor = pages[0].nextCursor ?? undefined;
  while (cursor !== undefined) {
    if (seen.has(cursor)) throw new Error('The API repeated a page cursor.');
    seen.add(cursor);
    let page: TPage;
    try {
      page = await readPage(nextPageQuery(cursor));
    } catch (cause) {
      if (signal?.aborted) throw cause;
      return { complete: false, pages, cause };
    }
    pages.push(page);
    cursor = page.nextCursor ?? undefined;
  }
  return { complete: true, pages };
}
