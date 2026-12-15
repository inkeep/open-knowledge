import { createHash } from 'node:crypto';
import { PAGE_CURSOR_MAX_LENGTH } from '@inkeep/openknowledge-core/public-api';
import { compareSpellings } from '@inkeep/openknowledge-core/utils/target-identity';
import { InvalidLinkQueryError, LinkListChangedError } from '../link-graph-errors.ts';
import type { NamePage } from '../link-list-keyset.ts';

const LIST_CODES = {
  forward: 'f',
  dead: 'd',
  hubs: 'h',
  backlinks: 'b2',
  orphans: 'o2',
  tags: 't',
  tagged: 'g2',
} as const;

const RANK_ORDER = { forward: 'ascending', dead: 'descending', hubs: 'descending' } as const;

type RankedListName = keyof typeof RANK_ORDER;
type NamedListName = Exclude<keyof typeof LIST_CODES, RankedListName>;
type LinkListName = keyof typeof LIST_CODES;

interface LinkListKey {
  readonly rank: number;
  readonly name: string;
}

interface LinkListPosition extends LinkListKey {
  readonly digest?: string;
}

interface ListRequest<List extends LinkListName> {
  readonly list: List;
  readonly scope?: unknown;
  readonly cursor?: string;
  readonly limit: number;
}

export type LinkListRequest = ListRequest<RankedListName>;
export type NameListRequest = ListRequest<NamedListName>;

type LinkListPage<T> = {
  readonly items: T[];
  readonly nextCursor: string | null;
};

const CURSOR_PREFIX = 'l1.';
const CURSOR_BODY = /^[\w-]+$/;
const NAME_DIGEST = /^[\w-]{16}$/;
const NOT_ISSUED =
  'This cursor is not a nextCursor from this listing. List again from the first page.';

const collator = new Intl.Collator();
const strictUtf8 = new TextDecoder('utf-8', { fatal: true });

function digestOf(value: string, length: number): string {
  return createHash('sha256').update(value).digest('base64url').slice(0, length);
}

function scopeDigest(scope: unknown): string {
  return scope === undefined ? '' : digestOf(JSON.stringify(scope), 12);
}

function compareNames(a: string, b: string): number {
  return collator.compare(a, b) || compareSpellings(a, b);
}

function compareLinkListKeys(list: RankedListName, a: LinkListKey, b: LinkListKey): number {
  const rank = RANK_ORDER[list] === 'descending' ? b.rank - a.rank : a.rank - b.rank;
  return rank || compareNames(a.name, b.name);
}

function encode(
  request: ListRequest<LinkListName>,
  key: LinkListKey,
  name: string,
  digest?: string,
) {
  const body = Buffer.from(
    JSON.stringify([LIST_CODES[request.list], scopeDigest(request.scope), key.rank, name]),
    'utf8',
  ).toString('base64url');
  return digest === undefined ? `${CURSOR_PREFIX}${body}` : `${CURSOR_PREFIX}${body}.${digest}`;
}

function linkListCursor(request: ListRequest<LinkListName>, key: LinkListKey): string {
  const whole = encode(request, key, key.name);
  if (whole.length <= PAGE_CURSOR_MAX_LENGTH) return whole;
  const digest = digestOf(key.name, 16);
  const codePoints = Array.from(key.name);
  const cursorOf = (length: number) =>
    encode(request, key, codePoints.slice(0, length).join(''), digest);
  let fits = 0;
  let over = codePoints.length;
  while (over - fits > 1) {
    const middle = Math.floor((fits + over) / 2);
    if (cursorOf(middle).length <= PAGE_CURSOR_MAX_LENGTH) fits = middle;
    else over = middle;
  }
  return cursorOf(fits);
}

function decodedBody(body: string): unknown {
  if (!CURSOR_BODY.test(body)) return undefined;
  try {
    return JSON.parse(strictUtf8.decode(Buffer.from(body, 'base64url')));
  } catch {
    return undefined;
  }
}

function linkListPosition(request: ListRequest<LinkListName>): LinkListPosition | undefined {
  const { cursor } = request;
  if (cursor === undefined) return undefined;
  if (!cursor.startsWith(CURSOR_PREFIX)) throw new InvalidLinkQueryError(NOT_ISSUED);
  const [body = '', digest, extra] = cursor.slice(CURSOR_PREFIX.length).split('.');
  const value = extra === undefined ? decodedBody(body) : undefined;
  if (
    !Array.isArray(value) ||
    value.length !== 4 ||
    value[0] !== LIST_CODES[request.list] ||
    value[1] !== scopeDigest(request.scope) ||
    !Number.isSafeInteger(value[2]) ||
    value[2] < 0 ||
    typeof value[3] !== 'string' ||
    (digest === undefined ? value[3] === '' : !NAME_DIGEST.test(digest))
  )
    throw new InvalidLinkQueryError(NOT_ISSUED);
  return digest === undefined
    ? { rank: value[2], name: value[3] }
    : { rank: value[2], name: value[3], digest };
}

function firstAfter<T>(
  list: RankedListName,
  keyed: readonly { readonly key: LinkListKey; readonly entry: T }[],
  position: LinkListPosition,
): number {
  const { digest } = position;
  if (digest === undefined) {
    const at = keyed.findIndex(({ key }) => compareLinkListKeys(list, key, position) > 0);
    return at === -1 ? keyed.length : at;
  }
  const named = keyed.find(
    ({ key }) => key.name.startsWith(position.name) && digestOf(key.name, 16) === digest,
  );
  if (named === undefined) throw new LinkListChangedError();
  return firstAfter(list, keyed, { rank: position.rank, name: named.key.name });
}

export function linkListPager(request: LinkListRequest) {
  const position = linkListPosition(request);
  return {
    position,
    isLast: (name: string) =>
      position?.digest !== undefined && digestOf(name, 16) === position.digest,
    answer<T>(rows: readonly T[], keyOf: (row: T) => LinkListKey): LinkListPage<T> {
      const items = rows.slice(0, request.limit);
      const last = items.at(-1);
      return {
        items,
        nextCursor:
          rows.length > request.limit && last !== undefined
            ? linkListCursor(request, keyOf(last))
            : null,
      };
    },
    page<T>(entries: readonly T[], keyOf: (entry: T) => LinkListKey): LinkListPage<T> {
      const keyed = entries
        .map((entry) => ({ key: keyOf(entry), entry }))
        .sort((a, b) => compareLinkListKeys(request.list, a.key, b.key));
      const from = position === undefined ? 0 : firstAfter(request.list, keyed, position);
      const page = keyed.slice(from, from + request.limit);
      const last = page.at(-1);
      return {
        items: page.map(({ entry }) => entry),
        nextCursor:
          last !== undefined && from + page.length < keyed.length
            ? linkListCursor(request, last.key)
            : null,
      };
    },
  };
}

export function nameListPager(request: NameListRequest) {
  const position = linkListPosition(request);
  const page: NamePage =
    position === undefined
      ? { limit: request.limit }
      : {
          limit: request.limit,
          position:
            position.digest === undefined
              ? { after: position.name }
              : {
                  prefix: position.name,
                  isLast: (name: string) => digestOf(name, 16) === position.digest,
                },
        };
  return {
    page,
    answer<T>(rows: readonly T[], nameOf: (row: T) => string): LinkListPage<T> {
      const items = rows.slice(0, request.limit);
      const last = items.at(-1);
      return {
        items,
        nextCursor:
          rows.length > request.limit && last !== undefined
            ? linkListCursor(request, { rank: 0, name: nameOf(last) })
            : null,
      };
    },
  };
}
