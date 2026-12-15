import { leafKey, tagHierarchyPrefixes } from '@inkeep/openknowledge-core';
import { resolveLinkPath } from '@inkeep/openknowledge-core/link-resolution';
import { compareSpellings } from '@inkeep/openknowledge-core/utils/target-identity';
import {
  foldAssetName,
  isLinkIndexExcludedDoc,
  type LinkTargetCatalog,
  pageCatalogKeys,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainTransaction } from '../db/contract.ts';
import { jsonArrayBatches } from '../db/json-batches.ts';
import { LINK_PAGE_STATE, type LinkPageState } from '../db/link-page-state.ts';
import { ROOT_PARENT_SENTINEL } from '../db/schema.ts';
import { docLeafSql, docSuffixSql, textDocSql } from '../registry/catalog/names.ts';
import { writeLinkIndex } from './index-write.ts';

const liveDocSql = (leaf: string) => `WITH RECURSIVE up(folder_id, path) AS (
  SELECT parent_folder_id, ${leaf} FROM docs WHERE doc_id = $1 AND deleted_at IS NULL
  UNION ALL
  SELECT f.parent_folder_id, f.name || '/' || up.path
    FROM folders f JOIN up ON f.folder_id = up.folder_id
   WHERE f.deleted_at IS NULL
) SELECT path FROM up WHERE folder_id IS NULL`;

const LIVE_DOC_NAME_SQL = liveDocSql(docLeafSql('docs'));

const LIVE_DOC_PATH_SQL = liveDocSql('name');

const CHILD_FOLDER_SQL = `SELECT folder_id FROM folders
  WHERE brain_id = $1 AND coalesce(parent_folder_id, '${ROOT_PARENT_SENTINEL}') = $2
    AND name_fold = $3 AND deleted_at IS NULL`;

const CHILD_ASSET_SQL = `SELECT 1 FROM assets
  WHERE brain_id = $1 AND coalesce(parent_folder_id, '${ROOT_PARENT_SENTINEL}') = $2
    AND name_fold = $3 AND deleted_at IS NULL`;

const CHILD_LINK_SQL = `SELECT target FROM symlinks
  WHERE brain_id = $1 AND coalesce(parent_folder_id, '${ROOT_PARENT_SENTINEL}') = $2
    AND name_fold = $3 AND deleted_at IS NULL`;

const ANY_LINK_SQL = 'SELECT 1 FROM symlinks WHERE brain_id = $1 AND deleted_at IS NULL LIMIT 1';

export function textPageSql(page: string): string {
  return `EXISTS (SELECT 1 FROM docs x WHERE x.doc_id = ${page}.doc_id AND ${textDocSql('x')})`;
}

const TEXT_DOCUMENT_SQL = `SELECT 1 FROM lg_doc l WHERE l.name = ? AND ${textPageSql('l')}`;

export interface CatalogPage {
  readonly id: number;
  readonly name: string;
  readonly deps: string;
  readonly tags_lit: string;
}

export interface CatalogNameChange {
  readonly docId: string;
  readonly before: string | null;
  readonly after: string | null;
}

function lowestSpelling(rows: readonly { readonly name: string }[]): string | undefined {
  return rows.map((row) => row.name).sort(compareSpellings)[0];
}

export class SqlLinkTargetCatalog implements LinkTargetCatalog {
  private readonly tx: BrainTransaction;
  private readonly brainId: string;
  private readonly ids = new Map<string, number>();
  private readonly lookups = new Map<string, readonly { readonly name: string }[]>();
  private readonly files = new Map<string, boolean>();
  private readonly textDocuments = new Map<string, boolean>();
  private linked: boolean | undefined;

  constructor(tx: BrainTransaction, brainId: string) {
    this.tx = tx;
    this.brainId = brainId;
  }

  readonly resolvePage = (spelling: string): string | undefined => {
    const exact = this.pagesWhere('name', spelling);
    if (exact.length > 0) return spelling;
    return lowestSpelling(this.pagesWhere('id_key', pageCatalogKeys(spelling).identity));
  };

  readonly pageWithSlug = (slug: string): string | undefined =>
    lowestSpelling(this.pagesWhere('path_slug', slug));

  readonly pagesWithSlug = (slug: string): readonly string[] =>
    this.pagesWhere('path_slug', slug)
      .map((row) => row.name)
      .sort(compareSpellings);

  readonly pageWithBasenameSlug = (slug: string): string | undefined =>
    lowestSpelling(this.pagesWhere('base_slug', slug));

  readonly hasFile = (contentRootRelativePath: string): boolean => {
    const known = this.files.get(contentRootRelativePath);
    if (known !== undefined) return known;
    const found = this.fileExists(contentRootRelativePath);
    this.files.set(contentRootRelativePath, found);
    return found;
  };

  readonly isTextDocument = (docName: string): boolean => {
    const known = this.textDocuments.get(docName);
    if (known !== undefined) return known;
    const text = this.tx.query(TEXT_DOCUMENT_SQL, [docName]).rowCount > 0;
    this.textDocuments.set(docName, text);
    return text;
  };

  readonly followLinks = (path: string): string | undefined => {
    this.linked ??= this.tx.query(ANY_LINK_SQL, [this.brainId]).rowCount > 0;
    if (!this.linked) return undefined;
    const resolution = resolveLinkPath(
      { linkTarget: (candidate) => this.linkTarget(candidate), exists: () => true },
      path,
    );
    return resolution.kind === 'resolved' && resolution.viaLink ? resolution.path : undefined;
  };

  private linkTarget(path: string): string | undefined {
    const segments = path.split('/');
    const leaf = segments.pop();
    const parent = leaf === undefined ? undefined : this.folderIdAt(segments);
    if (leaf === undefined || parent === undefined) return undefined;
    return this.tx.query<{ target: string }>(CHILD_LINK_SQL, [
      this.brainId,
      parent,
      foldAssetName(leaf),
    ]).rows[0]?.target;
  }

  private folderIdAt(segments: readonly string[]): string | undefined {
    let parent = ROOT_PARENT_SENTINEL;
    for (const segment of segments) {
      const folder = this.tx.query<{ folder_id: string }>(CHILD_FOLDER_SQL, [
        this.brainId,
        parent,
        leafKey('folder', segment),
      ]).rows[0];
      if (folder === undefined) return undefined;
      parent = folder.folder_id;
    }
    return parent;
  }

  private fileExists(contentRootRelativePath: string): boolean {
    const segments = contentRootRelativePath.split('/');
    const leaf = segments.pop();
    if (leaf === undefined) return false;
    const parent = this.folderIdAt(segments);
    if (parent === undefined) return false;
    return (
      this.tx.query(CHILD_ASSET_SQL, [this.brainId, parent, leafKey('file', leaf)]).rowCount > 0
    );
  }

  idOf(name: string): number | undefined {
    return this.ids.get(name);
  }

  private pagesWhere(
    column: 'name' | 'id_key' | 'path_slug' | 'base_slug',
    value: string,
  ): readonly { readonly name: string }[] {
    const key = `${column}:${value}`;
    const known = this.lookups.get(key);
    if (known !== undefined) return known;
    const rows = this.tx.query<{ id: number; name: string }>(
      `SELECT id, name FROM lg_doc WHERE ${column} = ?`,
      [value],
    ).rows;
    for (const row of rows) this.ids.set(row.name, row.id);
    this.lookups.set(key, rows);
    return rows;
  }
}

function liveDocName(tx: BrainTransaction, docId: string): string | undefined {
  return tx.query<{ path: string }>(LIVE_DOC_NAME_SQL, [docId]).rows[0]?.path;
}

export function liveDocPath(tx: BrainTransaction, docId: string): string | undefined {
  return tx.query<{ path: string }>(LIVE_DOC_PATH_SQL, [docId]).rows[0]?.path;
}

function readCatalogPage(tx: BrainTransaction, docId: string): CatalogPage | undefined {
  return tx.query<CatalogPage>('SELECT id, name, deps, tags_lit FROM lg_doc WHERE doc_id = ?', [
    docId,
  ]).rows[0];
}

export function expandedTags(literal: readonly string[]): Set<string> {
  return new Set(literal.flatMap((tag) => [...tagHierarchyPrefixes(tag)]));
}

function removePageLinkRows(tx: BrainTransaction, page: CatalogPage): void {
  writeLinkIndex(tx, 'DELETE FROM lg_edge WHERE source_id = ?', [page.id]);
  writeLinkIndex(tx, 'DELETE FROM lg_ext WHERE source_id = ?', [page.id]);
  for (const batch of jsonArrayBatches(JSON.parse(page.deps) as string[]))
    tx.query('DELETE FROM lg_dep WHERE source_id = ? AND key IN (SELECT value FROM json_each(?))', [
      page.id,
      batch,
    ]);
  for (const batch of jsonArrayBatches(expandedTags(JSON.parse(page.tags_lit) as string[])))
    writeLinkIndex(
      tx,
      'DELETE FROM lg_tag WHERE source_id = ? AND tag IN (SELECT value FROM json_each(?))',
      [page.id, batch],
    );
}

function catalogColumns(name: string): readonly [string, string, string | null, string | null] {
  const keys = pageCatalogKeys(name);
  return [name, keys.identity, keys.pathSlug, keys.basenameSlug];
}

export function refreshCatalogKeys(tx: BrainTransaction, docIds: readonly string[]): void {
  for (const docId of docIds) {
    const page = tx.query<{
      id: number;
      name: string;
      id_key: string;
      path_slug: string | null;
      base_slug: string | null;
    }>('SELECT id, name, id_key, path_slug, base_slug FROM lg_doc WHERE doc_id = ?', [docId])
      .rows[0];
    if (page === undefined) continue;
    const columns = catalogColumns(page.name);
    const [, idKey, pathSlug, baseSlug] = columns;
    if (idKey === page.id_key && pathSlug === page.path_slug && baseSlug === page.base_slug)
      continue;
    writeLinkIndex(
      tx,
      'UPDATE lg_doc SET name = ?, id_key = ?, path_slug = ?, base_slug = ? WHERE id = ?',
      [...columns, page.id],
    );
  }
}

export function clearPageLinks(tx: BrainTransaction, docId: string): void {
  const page = tx.query<CatalogPage & { readonly indexed: LinkPageState }>(
    'SELECT id, name, deps, tags_lit, indexed FROM lg_doc WHERE doc_id = ?',
    [docId],
  ).rows[0];
  if (page === undefined || page.indexed === LINK_PAGE_STATE.unmirrored) return;
  removePageLinkRows(tx, page);
  writeLinkIndex(
    tx,
    `UPDATE lg_doc SET indexed = ?, links = '[]', deps = '[]', tags_lit = '[]', title = NULL,
       meta = NULL WHERE id = ?`,
    [LINK_PAGE_STATE.unmirrored, page.id],
  );
}

export function forgetBackfillRetry(tx: BrainTransaction, docId: string): void {
  writeLinkIndex(tx, 'DELETE FROM lg_backfill_retry WHERE doc_id = ?', [docId]);
}

function removeCatalogPage(tx: BrainTransaction, page: CatalogPage): void {
  removePageLinkRows(tx, page);
  writeLinkIndex(tx, 'DELETE FROM link_resolve_queue WHERE source_id = ?', [page.id]);
  writeLinkIndex(tx, 'DELETE FROM lg_doc WHERE id = ?', [page.id]);
}

function evictStaleHolder(
  tx: BrainTransaction,
  name: string,
  docId: string,
): CatalogNameChange | undefined {
  const holder = tx.query<CatalogPage & { readonly doc_id: string }>(
    'SELECT id, doc_id, name, deps, tags_lit FROM lg_doc WHERE name = ? AND doc_id <> ?',
    [name, docId],
  ).rows[0];
  if (holder === undefined) return undefined;
  removeCatalogPage(tx, holder);
  return { docId: holder.doc_id, before: holder.name, after: null };
}

const DOC_SUFFIX_SQL = `SELECT ${docSuffixSql('docs')} AS suffix FROM docs WHERE doc_id = ?`;

function refreshSortPath(tx: BrainTransaction, pageId: number, docId: string, name: string): void {
  const suffix = tx.query<{ suffix: string }>(DOC_SUFFIX_SQL, [docId]).rows[0]?.suffix;
  if (suffix === undefined) return;
  const path = `${name}${suffix}`;
  writeLinkIndex(tx, 'UPDATE lg_doc SET sort_path = ? WHERE id = ? AND sort_path <> ?', [
    path,
    pageId,
    path,
  ]);
}

export function syncLinkCatalog(
  tx: BrainTransaction,
  docIds: readonly string[],
): CatalogNameChange[] {
  const changes: CatalogNameChange[] = [];
  const pending = [...docIds];
  for (const docId of pending) {
    const page = readCatalogPage(tx, docId);
    const live = liveDocName(tx, docId);
    const after = live === undefined || isLinkIndexExcludedDoc(live) ? null : live;
    const before = page?.name ?? null;
    if (after === null) forgetBackfillRetry(tx, docId);
    if (after === before) {
      if (page !== undefined && after !== null) refreshSortPath(tx, page.id, docId, after);
      continue;
    }
    if (after !== null) {
      const evicted = evictStaleHolder(tx, after, docId);
      if (evicted !== undefined) {
        changes.push(evicted);
        pending.push(evicted.docId);
      }
    }
    if (after === null) {
      if (page !== undefined) removeCatalogPage(tx, page);
    } else if (page === undefined) {
      writeLinkIndex(
        tx,
        'INSERT INTO lg_doc (doc_id, name, id_key, path_slug, base_slug) VALUES (?, ?, ?, ?, ?)',
        [docId, ...catalogColumns(after)],
      );
    } else {
      writeLinkIndex(
        tx,
        'UPDATE lg_doc SET name = ?, id_key = ?, path_slug = ?, base_slug = ? WHERE id = ?',
        [...catalogColumns(after), page.id],
      );
    }
    changes.push({ docId, before, after });
  }
  return changes;
}
