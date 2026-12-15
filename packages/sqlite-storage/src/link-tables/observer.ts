import type { CatalogObserver } from '../registry/catalog/statements.ts';
import { catalogFiles, catalogLinks, catalogPages, settleCatalogLinks } from './queue.ts';
import { rewritePageLinks, rewriteRevivedPageLinks } from './writer.ts';

export type LinkCatalogObserver = Required<Omit<CatalogObserver, 'docsMoved' | 'removed'>>;

export function linkCatalogObserver(now: () => number): LinkCatalogObserver {
  return {
    docsCataloged: (tx, docIds) => catalogPages(tx, docIds, now()),
    filesCataloged: (tx, paths) => catalogFiles(tx, paths, now()),
    linksCataloged: (tx, paths) => catalogLinks(tx, paths, now()),
    docsRevived: (tx, docIds) => rewriteRevivedPageLinks(tx, docIds, now()),
    docKindChanged: (tx, docId) => rewritePageLinks(tx, docId, now()),
    settled: (tx) => settleCatalogLinks(tx, now()),
  };
}
