import * as z from 'zod';

export const ARRIVAL_PAGE_SIZE = 100;
export const ARRIVAL_PAGES_PER_READ = 10;

export interface ArrivalMark {
  readonly at: number;
  readonly ids: readonly string[];
}

export const ArrivalMarkSchema: z.ZodType<ArrivalMark> = z.object({
  at: z.number().int().nonnegative(),
  ids: z.array(z.string()),
});

const NOTHING_SEEN: ArrivalMark = { at: 0, ids: [] };

export interface ArrivalItem {
  readonly id: string;
  readonly updatedAt: string;
}

export interface ArrivalPageRequest {
  readonly unread: true;
  readonly limit: number;
  readonly cursor?: string;
}

export interface ArrivalPage<Item extends ArrivalItem> {
  readonly items: readonly Item[];
  readonly nextCursor: string | null;
}

export type ArrivalPageReader<Item extends ArrivalItem> = (
  request: ArrivalPageRequest,
) => Promise<ArrivalPage<Item>>;

export interface ArrivalsRead<Item extends ArrivalItem> {
  readonly mark: ArrivalMark;
  readonly items: readonly Item[];
  readonly overflowed: boolean;
}

class IncompatibleNotificationPageError extends TypeError {
  readonly code = 'incompatible_notification_page';

  constructor() {
    super('The unread list answered with an item that has no readable updatedAt.');
  }
}

function updatedAtOf(item: ArrivalItem): number {
  const at = Date.parse(item.updatedAt);
  if (!Number.isFinite(at)) throw new IncompatibleNotificationPageError();
  return at;
}

function readablePage<Item extends ArrivalItem>(
  page: ArrivalPage<Item>,
): readonly (readonly [Item, number])[] {
  return page.items.map((item) => [item, updatedAtOf(item)]);
}

function markAfter(newestFirst: readonly ArrivalItem[], previous: ArrivalMark): ArrivalMark {
  const [newest] = newestFirst;
  if (newest === undefined) return previous;
  const at = updatedAtOf(newest);
  const ids = newestFirst.filter((item) => updatedAtOf(item) === at).map((item) => item.id);
  return at === previous.at ? { at, ids: [...new Set([...previous.ids, ...ids])] } : { at, ids };
}

async function markOfFirstRead<Item extends ArrivalItem>(
  list: ArrivalPageReader<Item>,
  first: ArrivalPage<Item>,
): Promise<ArrivalMark> {
  const [newest] = first.items;
  if (newest === undefined) return NOTHING_SEEN;
  const at = updatedAtOf(newest);
  const ids: string[] = [];
  let page = first;
  for (let read = 1; ; read += 1) {
    const timed = readablePage(page);
    const atNewest = timed.filter(([, itemAt]) => itemAt === at);
    ids.push(...atNewest.map(([item]) => item.id));
    if (
      atNewest.length < timed.length ||
      page.nextCursor === null ||
      read >= ARRIVAL_PAGES_PER_READ
    )
      return { at, ids };
    page = await list({ unread: true, limit: ARRIVAL_PAGE_SIZE, cursor: page.nextCursor });
  }
}

export async function readArrivals<Item extends ArrivalItem>(
  list: ArrivalPageReader<Item>,
  previous: ArrivalMark | undefined,
): Promise<ArrivalsRead<Item>> {
  let page = await list({ unread: true, limit: ARRIVAL_PAGE_SIZE });
  if (previous === undefined)
    return { mark: await markOfFirstRead(list, page), items: [], overflowed: false };
  const arrived: Item[] = [];
  for (let read = 1; ; read += 1) {
    const timed = readablePage(page);
    const older = timed.findIndex(([, at]) => at < previous.at);
    const reached = older === -1 ? timed : timed.slice(0, older);
    for (const [item, at] of reached)
      if (at !== previous.at || !previous.ids.includes(item.id)) arrived.push(item);
    if (older !== -1 || page.nextCursor === null || read >= ARRIVAL_PAGES_PER_READ)
      return {
        mark: markAfter(arrived, previous),
        items: arrived,
        overflowed: arrived.length > ARRIVAL_PAGE_SIZE,
      };
    page = await list({ unread: true, limit: ARRIVAL_PAGE_SIZE, cursor: page.nextCursor });
  }
}
