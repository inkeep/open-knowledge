import { docExtensionOf } from '@inkeep/openknowledge-core';
import type { CommentFileMention } from '@inkeep/openknowledge-core/comments-api';
import { compareSpellings } from '@inkeep/openknowledge-core/utils/target-identity';
import {
  resolveWikiLinkTargetIn,
  type WikiLinkTargetLookup,
} from '@inkeep/openknowledge-core/utils/wiki-link-resolve';
import {
  isLinkIndexExcludedDoc,
  pageCatalogKeys,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainTransaction } from '../../db/contract.ts';
import { docFileSuffix, withoutDocSuffix } from './names.ts';

export type CommentMentionRetarget = (file: CommentFileMention) => string | undefined;

export interface CommentMentionChange {
  readonly moves: readonly (readonly [from: string, to: string])[];
  readonly created?: Iterable<string>;
  readonly deleted?: Iterable<string>;
}

type CatalogColumn = 'name' | 'id_key' | 'path_slug' | 'base_slug';

function catalogValue(page: string, column: CatalogColumn): string | null {
  if (column === 'name') return page;
  const keys = pageCatalogKeys(page);
  if (column === 'id_key') return keys.identity;
  return column === 'path_slug' ? keys.pathSlug : keys.basenameSlug;
}

function catalogPages(
  conn: BrainTransaction,
  without: ReadonlySet<string>,
  added: readonly string[],
): WikiLinkTargetLookup {
  const extra = added.filter((page) => !isLinkIndexExcludedDoc(page));
  const found = new Map<string, readonly string[]>();
  const pagesWhere = (column: CatalogColumn, value: string): readonly string[] => {
    const key = `${column}:${value}`;
    const known = found.get(key);
    if (known !== undefined) return known;
    const pages = new Set(
      conn
        .query<{ name: string }>(`SELECT name FROM lg_doc WHERE ${column} = ?`, [value])
        .rows.map((row) => row.name)
        .filter((name) => !without.has(name)),
    );
    for (const page of extra) if (catalogValue(page, column) === value) pages.add(page);
    const sorted = [...pages].sort(compareSpellings);
    found.set(key, sorted);
    return sorted;
  };
  return {
    resolvePage: (spelling) => {
      if (pagesWhere('name', spelling).length > 0) return spelling;
      const ext = docExtensionOf(spelling);
      const candidates = pagesWhere('id_key', pageCatalogKeys(spelling).identity);
      return (
        ext === '' ? candidates : candidates.filter((name) => docExtensionOf(name) === ext)
      )[0];
    },
    pageWithSlug: (slug) => pagesWhere('path_slug', slug)[0],
    pagesWithSlug: (slug) => pagesWhere('path_slug', slug),
    pageWithBasenameSlug: (slug) => pagesWhere('base_slug', slug)[0],
    pagesWithBasenameSlug: (slug) => pagesWhere('base_slug', slug),
  };
}

export function commentMentionRetarget(
  conn: BrainTransaction,
  { moves, created = [], deleted = [] }: CommentMentionChange,
): CommentMentionRetarget | undefined {
  if (moves.length === 0) return undefined;
  const destinations = new Map(moves);
  const removed = new Set(deleted);
  const before = catalogPages(conn, new Set([...moves.map(([, to]) => to), ...created]), [
    ...moves.map(([from]) => from),
    ...removed,
  ]);
  const after = catalogPages(conn, new Set(), []);
  const wikiTarget = (target: string): string | undefined => {
    const opened = resolveWikiLinkTargetIn(target, before);
    if (opened === undefined) return undefined;
    const destination = destinations.get(opened) ?? (removed.has(opened) ? undefined : opened);
    if (destination === undefined) return undefined;
    if (resolveWikiLinkTargetIn(target, after) === destination) return undefined;
    const bare = withoutDocSuffix(destination);
    return target !== opened &&
      docFileSuffix(target) === '' &&
      bare !== destination &&
      resolveWikiLinkTargetIn(bare, after) === destination
      ? bare
      : destination;
  };
  const wikiTargets = new Map<string, string | undefined>();
  return (file) => {
    if (file.format === 'markdown') return destinations.get(file.target);
    if (!wikiTargets.has(file.target)) wikiTargets.set(file.target, wikiTarget(file.target));
    return wikiTargets.get(file.target);
  };
}
