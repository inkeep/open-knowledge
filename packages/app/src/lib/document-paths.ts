import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { documentNotFoundError, publicApiCallNotSent } from '@inkeep/openknowledge-core/public-api';
import type { DocumentIndex } from '@/editor/document-index';
import {
  currentDocumentIndex,
  getPageListCache,
  owedPageListRefreshAttempt,
  pageListListedRefreshAttempt,
  pageListRefreshAttempt,
  pageListRefreshPending,
  subscribeDocumentIndex,
} from '@/editor/page-list-cache';
import { getBrainScopeSignal } from '@/lib/brain-scope';
import { filePathToDocName } from '@/lib/doc-hash';
import { endedScopeRefusal } from '@/lib/public-api-client';

export function isPagePath(path: string): boolean {
  return filePathToDocName(path) !== path;
}

type ListedLookup<T> =
  | { readonly kind: 'listed'; readonly value: T }
  | { readonly kind: 'unlisted' }
  | { readonly kind: 'listing-unavailable' }
  | { readonly kind: 'awaiting-listing' };

interface ListedQuery<T> {
  readonly find: (index: DocumentIndex) => T | undefined;
  readonly pendingDocNames: readonly string[];
}

interface ListingRead {
  readonly owedAttempt: number | null;
}

function startListingRead(): ListingRead {
  return { owedAttempt: owedPageListRefreshAttempt() };
}

function lookUpListed<T>(query: ListedQuery<T>, read: ListingRead): ListedLookup<T> {
  const index = currentDocumentIndex();
  const value = query.find(index);
  if (value !== undefined) return { kind: 'listed', value };
  const pages = getPageListCache()?.pages;
  const pendingCreate = query.pendingDocNames.some((docName) => pages?.has(docName) === true);
  const owed = read.owedAttempt;
  const owedListed = owed !== null && pageListListedRefreshAttempt() >= owed;
  if (index.authoritative && !pendingCreate && owedListed) return { kind: 'unlisted' };
  if (pageListRefreshPending()) return { kind: 'awaiting-listing' };
  const refreshFailedSinceRead = owed !== null && !owedListed && pageListRefreshAttempt() >= owed;
  return index.authoritative && !refreshFailedSinceRead
    ? { kind: 'unlisted' }
    : { kind: 'listing-unavailable' };
}

function listingUnavailableError(): Error {
  return publicApiCallNotSent(new Error('The page listing could not confirm this document'));
}

export function documentPathOf(
  docName: string,
  options: { readonly signal?: AbortSignal } = {},
): Promise<DocumentPath> {
  return awaitListed(
    { find: (index) => index.pathOf(docName), pendingDocNames: [docName] },
    options,
  );
}

export function wikiLinkTargetPath(
  target: string,
  options: { readonly signal?: AbortSignal } = {},
): Promise<DocumentPath> {
  const exactPath = isPagePath(target) ? storedDocumentPath(target) : undefined;
  return awaitListed(
    {
      find: (index) =>
        index.pathOf(target) ??
        (exactPath !== undefined && index.docNameAt(exactPath) !== undefined
          ? exactPath
          : undefined),
      pendingDocNames: exactPath === undefined ? [target] : [target, filePathToDocName(target)],
    },
    options,
  );
}

function awaitListed<T>(
  query: ListedQuery<T>,
  options: { readonly signal?: AbortSignal },
): Promise<T> {
  const { signal } = options;
  const brainSignal = getBrainScopeSignal();
  const read = startListingRead();
  return new Promise<T>((resolve, reject) => {
    let unsubscribe = () => {};
    const stopWaiting = () => {
      unsubscribe();
      signal?.removeEventListener('abort', onAbort);
      brainSignal.removeEventListener('abort', onBrainLeft);
    };
    const onAbort = () => {
      stopWaiting();
      reject(signal?.reason);
    };
    const onBrainLeft = () => {
      stopWaiting();
      reject(endedScopeRefusal());
    };
    const settle = () => {
      const lookup = lookUpListed(query, read);
      if (lookup.kind === 'awaiting-listing') return false;
      stopWaiting();
      if (lookup.kind === 'listed') resolve(lookup.value);
      else if (lookup.kind === 'unlisted') reject(documentNotFoundError());
      else reject(listingUnavailableError());
      return true;
    };
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    if (settle()) return;
    unsubscribe = subscribeDocumentIndex(settle);
    signal?.addEventListener('abort', onAbort, { once: true });
    brainSignal.addEventListener('abort', onBrainLeft, { once: true });
  });
}
