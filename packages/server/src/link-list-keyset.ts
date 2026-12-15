import { LinkListChangedError } from './link-graph-errors.ts';

export type NamePosition =
  | { readonly after: string }
  | { readonly prefix: string; readonly isLast: (name: string) => boolean };

export interface NamePage {
  readonly position?: NamePosition;
  readonly limit: number;
}

export interface PathKeyed<Entry> {
  readonly path: string;
  readonly entry: Entry;
}

export type NameRows<Row> = (
  from: string | undefined,
  inclusive: boolean,
  count: number,
) => readonly Row[];

const utf8 = new TextEncoder();

export function compareNameBytes(a: string, b: string): number {
  const left = utf8.encode(a);
  const right = utf8.encode(b);
  const shared = Math.min(left.length, right.length);
  for (let index = 0; index < shared; index++)
    if (left[index] !== right[index]) return (left[index] ?? 0) - (right[index] ?? 0);
  return left.length - right.length;
}

export function keysetRows<Row>(
  read: NameRows<Row>,
  nameOf: (row: Row) => string,
  keep: (row: Row) => boolean,
  page: NamePage,
): Row[] {
  const { position, limit } = page;
  const wanted = limit + 1;
  const found: Row[] = [];
  const seek = position !== undefined && 'prefix' in position ? position : undefined;
  let seeking = seek !== undefined;
  let from =
    seek?.prefix ?? (position !== undefined && 'after' in position ? position.after : undefined);
  let inclusive = seeking;
  for (;;) {
    const rows = read(from, inclusive, wanted);
    for (const row of rows) {
      const name = nameOf(row);
      if (seek !== undefined && seeking) {
        if (!name.startsWith(seek.prefix)) throw new LinkListChangedError();
        if (seek.isLast(name)) seeking = false;
        continue;
      }
      if (!keep(row)) continue;
      found.push(row);
      if (found.length === wanted) return found;
    }
    const last = rows.at(-1);
    if (rows.length < wanted || last === undefined) {
      if (seeking) throw new LinkListChangedError();
      return found;
    }
    from = nameOf(last);
    inclusive = false;
  }
}

export function keysetRowsOf<Row>(
  rows: readonly Row[],
  nameOf: (row: Row) => string,
  page: NamePage,
): Row[] {
  const sorted = rows.toSorted((a, b) => compareNameBytes(nameOf(a), nameOf(b)));
  return keysetRows(
    (from, inclusive, count) =>
      sorted
        .filter((row) => {
          if (from === undefined) return true;
          const order = compareNameBytes(nameOf(row), from);
          return inclusive ? order >= 0 : order > 0;
        })
        .slice(0, count),
    nameOf,
    () => true,
    page,
  );
}
