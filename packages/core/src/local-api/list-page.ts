import type { z } from 'zod';

export interface LocalListOrder<Row, Position> {
  readonly position: (row: Row) => Position;
  readonly compare: (a: Position, b: Position) => number;
}

export type LocalListPage<Row> = {
  readonly items: Row[];
  readonly nextCursor: string | null;
};

export type LocalListCursorRead<Position> =
  | { readonly kind: 'read'; readonly after: Position | undefined }
  | { readonly kind: 'malformed' };

export function encodeLocalListCursor(position: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(position));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');
}

export function readLocalListCursor<Position>(
  cursor: string | undefined,
  schema: z.ZodType<Position>,
): LocalListCursorRead<Position> {
  if (cursor === undefined) return { kind: 'read', after: undefined };
  let value: unknown;
  try {
    const bytes = Uint8Array.from(atob(cursor.replaceAll('-', '+').replaceAll('_', '/')), (c) =>
      c.charCodeAt(0),
    );
    value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    return { kind: 'malformed' };
  }
  const parsed = schema.safeParse(value);
  return parsed.success && encodeLocalListCursor(parsed.data) === cursor
    ? { kind: 'read', after: parsed.data }
    : { kind: 'malformed' };
}

export function localListPage<Row, Position>(
  rows: readonly Row[],
  request: { readonly after: Position | undefined; readonly limit: number },
  order: LocalListOrder<Row, Position>,
): LocalListPage<Row> {
  const { after } = request;
  const ordered = rows.toSorted((a, b) => order.compare(order.position(a), order.position(b)));
  const remaining =
    after === undefined
      ? ordered
      : ordered.filter((row) => order.compare(after, order.position(row)) < 0);
  const items = remaining.slice(0, request.limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor:
      remaining.length > items.length && last !== undefined
        ? encodeLocalListCursor(order.position(last))
        : null,
  };
}
