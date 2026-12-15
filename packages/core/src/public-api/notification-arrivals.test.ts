import { describe, expect, it } from 'vitest';
import {
  ARRIVAL_PAGE_SIZE,
  type ArrivalMark,
  ArrivalMarkSchema,
  type ArrivalPageReader,
  type ArrivalPageRequest,
  readArrivals,
} from './notification-arrivals.ts';

const T0 = Date.parse('2026-12-04T09:00:00.000Z');

interface Stored {
  readonly id: string;
  readonly updatedAt: string;
  readonly readAt: string | null;
}

function notification(id: string, ms: number): Stored {
  return { id, updatedAt: new Date(ms).toISOString(), readAt: null };
}

function newestFirst(left: Stored, right: Stored): number {
  const byTime = Date.parse(right.updatedAt) - Date.parse(left.updatedAt);
  if (byTime !== 0) return byTime;
  return right.id < left.id ? -1 : right.id > left.id ? 1 : 0;
}

function unreadServer(options: { readonly storeMarkAsJson?: boolean } = {}) {
  const state = { items: [] as Stored[], requests: [] as ArrivalPageRequest[] };
  const list: ArrivalPageReader<Stored> = async (request) => {
    state.requests.push(request);
    const unread = state.items.filter((item) => item.readAt === null).toSorted(newestFirst);
    const start = request.cursor === undefined ? 0 : Number(request.cursor);
    const items = unread.slice(start, start + request.limit);
    const end = start + items.length;
    return { items, nextCursor: end < unread.length ? String(end) : null };
  };
  let stored: unknown;
  const previousMark = (): ArrivalMark | undefined => {
    if (stored === undefined) return undefined;
    if (!options.storeMarkAsJson) return stored as ArrivalMark;
    const parsed = ArrivalMarkSchema.safeParse(JSON.parse(String(stored)));
    return parsed.success ? parsed.data : undefined;
  };
  const poll = async () => {
    const read = await readArrivals(list, previousMark());
    stored = options.storeMarkAsJson ? JSON.stringify(read.mark) : read.mark;
    return { ids: read.items.map((item) => item.id), overflowed: read.overflowed };
  };
  return { state, poll };
}

describe('reading new notifications from the top of the unread list', () => {
  it('the first read only remembers where the list stands, and a read with nothing new returns nothing', async () => {
    const server = unreadServer();
    server.state.items.push(notification('a', T0), notification('b', T0 + 1));

    expect(await server.poll()).toEqual({ ids: [], overflowed: false });
    expect(await server.poll()).toEqual({ ids: [], overflowed: false });
    expect(server.state.requests).toEqual([
      { unread: true, limit: ARRIVAL_PAGE_SIZE },
      { unread: true, limit: ARRIVAL_PAGE_SIZE },
    ]);
  });

  it('the first read remembers every notification at the newest time, past one page, so the next read finds nothing new and a later one at that time still arrives', async () => {
    const server = unreadServer();
    server.state.items.push(
      notification('older', T0 - 1),
      ...Array.from({ length: ARRIVAL_PAGE_SIZE + 1 }, (_, index) =>
        notification(`k-${String(index).padStart(3, '0')}`, T0),
      ),
    );

    expect(await server.poll()).toEqual({ ids: [], overflowed: false });
    expect(await server.poll()).toEqual({ ids: [], overflowed: false });

    server.state.items.push(notification('later-same-time', T0));
    expect(await server.poll()).toEqual({ ids: ['later-same-time'], overflowed: false });
  });

  it('returns what arrived since the last read, newest first, and nothing it already returned', async () => {
    const server = unreadServer();
    server.state.items.push(notification('a', T0));
    await server.poll();

    server.state.items.push(notification('b', T0 + 5), notification('c', T0 + 9));
    expect(await server.poll()).toEqual({ ids: ['c', 'b'], overflowed: false });
    expect(await server.poll()).toEqual({ ids: [], overflowed: false });
  });

  it('notifications stamped in the same millisecond as the newest one seen still arrive, once, on either side of it', async () => {
    const server = unreadServer();
    server.state.items.push(notification('m', T0));
    await server.poll();

    server.state.items.push(notification('z', T0), notification('a', T0));
    expect(await server.poll()).toEqual({ ids: ['z', 'a'], overflowed: false });
    expect(await server.poll()).toEqual({ ids: [], overflowed: false });
  });

  it('reads on past a page that holds only notifications already seen at the newest time', async () => {
    const server = unreadServer();
    server.state.items.push(
      ...Array.from({ length: ARRIVAL_PAGE_SIZE }, (_, index) =>
        notification(`k-${String(index).padStart(3, '0')}`, T0),
      ),
    );
    await server.poll();

    server.state.items.push(notification('a', T0), notification('older', T0 - 1));
    expect(await server.poll()).toEqual({ ids: ['a'], overflowed: false });
    expect(await server.poll()).toEqual({ ids: [], overflowed: false });
  });

  it('a reply upgraded to a mention arrives again under the same id, then not again', async () => {
    const server = unreadServer();
    await server.poll();
    server.state.items.push(notification('r', T0));
    expect((await server.poll()).ids).toEqual(['r']);

    server.state.items = [notification('r', T0 + 60_000)];
    expect(await server.poll()).toEqual({ ids: ['r'], overflowed: false });
    expect(await server.poll()).toEqual({ ids: [], overflowed: false });
  });

  it('a read that finds nothing unread treats everything unread on the next read as new', async () => {
    const server = unreadServer();
    await server.poll();

    server.state.items.push(notification('late', T0 - 3_600_000));
    expect((await server.poll()).ids).toEqual(['late']);
  });

  it('a mark taken when nothing was unread survives being stored as JSON', async () => {
    const server = unreadServer({ storeMarkAsJson: true });
    await server.poll();

    server.state.items.push(notification('late', T0 - 3_600_000));
    expect((await server.poll()).ids).toEqual(['late']);
    expect(await server.poll()).toEqual({ ids: [], overflowed: false });
  });

  it('follows later pages while every notification on a page is new, and says when more than a page arrived', async () => {
    const server = unreadServer();
    await server.poll();
    const burst = Array.from({ length: ARRIVAL_PAGE_SIZE + 20 }, (_, index) =>
      notification(`burst-${String(index).padStart(4, '0')}`, T0 + index),
    );
    server.state.items.push(...burst);

    const read = await server.poll();

    expect(read.overflowed).toBe(true);
    expect(read.ids).toEqual(burst.map((item) => item.id).toReversed());
    expect(await server.poll()).toEqual({ ids: [], overflowed: false });
  });

  it('exactly one page of new notifications is not more than a page', async () => {
    const server = unreadServer();
    server.state.items.push(notification('old', T0));
    await server.poll();
    server.state.items.push(
      ...Array.from({ length: ARRIVAL_PAGE_SIZE }, (_, index) =>
        notification(`n${index}`, T0 + 1 + index),
      ),
    );

    const read = await server.poll();

    expect({ count: read.ids.length, overflowed: read.overflowed }).toEqual({
      count: ARRIVAL_PAGE_SIZE,
      overflowed: false,
    });
  });

  it('stops after ten pages in one read', async () => {
    const server = unreadServer();
    await server.poll();
    server.state.items.push(
      ...Array.from({ length: ARRIVAL_PAGE_SIZE * 10 + 5 }, (_, index) =>
        notification(`flood-${String(index).padStart(5, '0')}`, T0 + index),
      ),
    );
    server.state.requests.length = 0;

    const read = await server.poll();

    expect({ requests: server.state.requests.length, collected: read.ids.length }).toEqual({
      requests: 10,
      collected: ARRIVAL_PAGE_SIZE * 10,
    });
  });
});

describe('a stored arrival mark', () => {
  it('reads back what a read recorded and refuses a value no read records', () => {
    expect(ArrivalMarkSchema.safeParse({ at: T0, ids: ['a', 'b'] }).data).toEqual({
      at: T0,
      ids: ['a', 'b'],
    });
    for (const stored of [
      'WzE3OTYxMTY4MDAwMDAsImEiXQ',
      { at: null, ids: [] },
      { at: T0 },
      { at: -1, ids: [] },
    ])
      expect(ArrivalMarkSchema.safeParse(stored).success).toBe(false);
  });
});
