import {
  encodeLocalListCursor,
  type LocalListPage,
  readLocalListCursor,
} from '@inkeep/openknowledge-core/local-api';
import { PAGE_CURSOR_MAX_LENGTH } from '@inkeep/openknowledge-core/public-api';
import { compareSpellings } from '@inkeep/openknowledge-core/utils/target-identity';
import { z } from 'zod';
import { CURSOR_DIGEST_PATTERN, cursorDigest } from './cursor-digest.ts';

export class KeyedListChangedError extends Error {
  constructor() {
    super('The list changed since this page; start again from the first page.');
    this.name = 'KeyedListChangedError';
  }
}

type LeadValue = string | number;

export interface KeyedListOrder<Row, Lead extends readonly LeadValue[]> {
  readonly lead: (row: Row) => Lead;
  readonly compareLead: (a: Lead, b: Lead) => number;
  readonly key: (row: Row) => string;
}

interface KeyedPosition<Lead> {
  readonly lead: Lead;
  readonly key: string;
  readonly digest?: string;
}

export type KeyedCursorRead<Lead> =
  | { readonly kind: 'read'; readonly after: KeyedPosition<Lead> | undefined }
  | { readonly kind: 'malformed' };

const Key = z.string().min(1);
const Digest = z.string().regex(CURSOR_DIGEST_PATTERN);
const CursorValues = z.array(z.union([z.string(), z.number()]));

export function readKeyedListCursor<Lead extends readonly LeadValue[]>(
  cursor: string | undefined,
  lead: z.ZodTuple & z.ZodType<Lead>,
): KeyedCursorRead<Lead> {
  const read = readLocalListCursor(cursor, CursorValues);
  if (read.kind === 'malformed') return read;
  if (read.after === undefined) return { kind: 'read', after: undefined };
  const width = lead.def.items.length;
  const values = read.after;
  const leading = lead.safeParse(values.slice(0, width));
  const key = Key.safeParse(values[width]);
  const digest = values.length === width + 2 ? Digest.safeParse(values[width + 1]) : undefined;
  if (
    (values.length !== width + 1 && values.length !== width + 2) ||
    !leading.success ||
    !key.success ||
    digest?.success === false
  )
    return { kind: 'malformed' };
  return {
    kind: 'read',
    after: {
      lead: leading.data,
      key: key.data,
      ...(digest?.success === true ? { digest: digest.data } : {}),
    },
  };
}

function keyedCursor(lead: readonly LeadValue[], key: string): string {
  const whole = encodeLocalListCursor([...lead, key]);
  if (whole.length <= PAGE_CURSOR_MAX_LENGTH) return whole;
  const digest = cursorDigest(key);
  const codePoints = Array.from(key);
  const cursorOf = (length: number) =>
    encodeLocalListCursor([...lead, codePoints.slice(0, length).join(''), digest]);
  let fits = 1;
  let over = codePoints.length;
  while (over - fits > 1) {
    const middle = Math.floor((fits + over) / 2);
    if (cursorOf(middle).length <= PAGE_CURSOR_MAX_LENGTH) fits = middle;
    else over = middle;
  }
  return cursorOf(fits);
}

function anchorKey<Row>(
  rows: readonly Row[],
  after: { readonly key: string; readonly digest?: string },
  key: (row: Row) => string,
): string | undefined {
  const { digest } = after;
  if (digest === undefined) return after.key;
  return rows
    .map(key)
    .find((candidate) => candidate.startsWith(after.key) && cursorDigest(candidate) === digest);
}

function rowsAfter<Row, Lead extends readonly LeadValue[]>(
  ordered: readonly Row[],
  after: KeyedPosition<Lead>,
  order: KeyedListOrder<Row, Lead>,
): readonly Row[] | undefined {
  const key = anchorKey(ordered, after, order.key);
  if (key === undefined) return undefined;
  return ordered.filter((row) => {
    const lead = order.compareLead(order.lead(row), after.lead);
    return lead > 0 || (lead === 0 && compareSpellings(order.key(row), key) > 0);
  });
}

export function keyedListPage<Row, Lead extends readonly LeadValue[]>(
  rows: readonly Row[],
  request: {
    readonly after: KeyedPosition<Lead> | undefined;
    readonly limit: number;
    readonly anchorGone: () => Error;
  },
  order: KeyedListOrder<Row, Lead>,
): LocalListPage<Row> {
  const ordered = rows.toSorted(
    (a, b) =>
      order.compareLead(order.lead(a), order.lead(b)) ||
      compareSpellings(order.key(a), order.key(b)),
  );
  const remaining =
    request.after === undefined ? ordered : rowsAfter(ordered, request.after, order);
  if (remaining === undefined) throw request.anchorGone();
  const items = remaining.slice(0, request.limit);
  const last = items.at(-1);
  return {
    items,
    nextCursor:
      remaining.length > items.length && last !== undefined
        ? keyedCursor(order.lead(last), order.key(last))
        : null,
  };
}
