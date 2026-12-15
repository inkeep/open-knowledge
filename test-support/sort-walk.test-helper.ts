type SortOrder = 'asc' | 'desc';

export interface SortWalkQuery<Field extends string> {
  readonly sortBy?: Field;
  readonly sortOrder: SortOrder;
  readonly limit: number;
  readonly cursor?: string;
}

export interface SortWalkPage<Item> {
  readonly items: readonly Item[];
  readonly nextCursor: string | null;
}

export interface SortWalk<Item, Field extends string> {
  readonly operationId: string;
  readonly inputSchemas: readonly unknown[];
  readonly declaredSortValues: (
    inputSchemas: readonly unknown[],
    parameter: string,
  ) => readonly string[] | undefined;
  readonly fields?: readonly Field[];
  readonly read: (query: SortWalkQuery<Field>) => Promise<SortWalkPage<Item>>;
  readonly idOf: (item: Item) => string;
  readonly keyOf: (item: Item, sortBy: Field | undefined) => number | null;
  readonly expectedIds: readonly string[];
  readonly limits?: readonly number[];
}

export interface SortWalkResult<Field extends string> {
  readonly sortBy: Field | undefined;
  readonly sortOrder: SortOrder;
  readonly limit: number;
  readonly ids: readonly string[];
}

const MAX_PAGES = 1000;

function idCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function inOrder(
  sign: number,
  [aKey, aId]: readonly [number | null, string],
  [bKey, bId]: readonly [number | null, string],
): boolean {
  if (aKey === bKey) return sign * idCompare(aId, bId) < 0;
  if (aKey === null) return false;
  if (bKey === null) return true;
  return sign * (aKey - bKey) < 0;
}

function sameIds(walked: readonly string[], expected: readonly string[]): boolean {
  const a = walked.toSorted();
  const b = expected.toSorted();
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

async function walk<Item, Field extends string>(
  options: SortWalk<Item, Field>,
  sortBy: Field | undefined,
  sortOrder: SortOrder,
  limit: number,
): Promise<readonly (readonly [number | null, string])[]> {
  const rows: (readonly [number | null, string])[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const answer = await options.read({
      ...(sortBy === undefined ? {} : { sortBy }),
      sortOrder,
      limit,
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const item of answer.items) rows.push([options.keyOf(item, sortBy), options.idOf(item)]);
    if (answer.nextCursor === null) return rows;
    cursor = answer.nextCursor;
  }
  throw new Error(`${options.operationId} still handed out cursors after ${MAX_PAGES} pages`);
}

export async function walkEverySort<Item, Field extends string = never>(
  options: SortWalk<Item, Field>,
): Promise<SortWalkResult<Field>[]> {
  const orders = options.declaredSortValues(options.inputSchemas, 'sortOrder');
  if (orders === undefined || !sameIds(orders, ['asc', 'desc']))
    throw new Error(`${options.operationId} takes no shared sortOrder of asc and desc`);
  const declared = options.declaredSortValues(options.inputSchemas, 'sortBy') ?? [];
  if (!sameIds(options.fields ?? [], declared))
    throw new Error(
      `${options.operationId} declares sortBy ${declared} but the walk names ${options.fields ?? []}`,
    );
  const fields: readonly (Field | undefined)[] =
    options.fields === undefined || options.fields.length === 0 ? [undefined] : options.fields;
  const results: SortWalkResult<Field>[] = [];
  for (const sortBy of fields)
    for (const sortOrder of ['asc', 'desc'] as const) {
      const sign = sortOrder === 'asc' ? 1 : -1;
      for (const limit of options.limits ?? [1, 2]) {
        const rows = await walk(options, sortBy, sortOrder, limit);
        const ids = rows.map(([, id]) => id);
        const label = `${options.operationId} sortBy=${sortBy ?? '(none)'} sortOrder=${sortOrder} limit=${limit}`;
        if (new Set(ids).size !== ids.length) throw new Error(`${label} repeated a row: ${ids}`);
        if (!sameIds(ids, options.expectedIds))
          throw new Error(`${label} left out or added rows: ${ids} against ${options.expectedIds}`);
        const misplaced = rows.findIndex((row, index) => {
          const next = rows[index + 1];
          return next !== undefined && !inOrder(sign, row, next);
        });
        if (misplaced !== -1)
          throw new Error(`${label} is out of order after ${ids[misplaced]}: ${JSON.stringify(rows)}`);
        if (!rows.some(([key], index) => index > 0 && rows[index - 1]?.[0] === key))
          throw new Error(`${label} walked no tied rows, so its tie-break was not exercised`);
        results.push({ sortBy, sortOrder, limit, ids });
      }
    }
  return results;
}
