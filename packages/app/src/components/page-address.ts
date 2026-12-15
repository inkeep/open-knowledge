import { isManagedArtifactDocName } from '@inkeep/openknowledge-core/constants/cc1';
import { DEFAULT_DOC_EXTENSION } from '@inkeep/openknowledge-core/constants/doc-extensions';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { DocumentIndex } from '@/editor/document-index';
import { docPathFromHash, filePathToDocName, pageNameFromHash } from '@/lib/doc-hash';
import { parseBrainSkillContentDocName } from '@/lib/managed-artifact-doc-name';
import {
  downgradeFolderIndexForHashNav,
  type ResolvedContentTarget,
  resolveNavigationTarget,
} from './navigation-targets';

export interface PageAddressLookup {
  readonly pages: ReadonlySet<string>;
  readonly folderPaths: ReadonlySet<string>;
  readonly pagesBySlug?: ReadonlyMap<string, string>;
  readonly pagesByBasename?: ReadonlyMap<string, string>;
}

export interface PageAddressListing extends PageAddressLookup {
  readonly index: DocumentIndex;
}

export type PageAddressRoute =
  | { readonly kind: 'doc'; readonly path: DocumentPath }
  | { readonly kind: 'folder'; readonly folderPath: string };

export type PageAddress =
  | { readonly kind: 'open'; readonly target: ResolvedContentTarget }
  | { readonly kind: 'create'; readonly docName: string }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'awaiting-listing' };

export interface PageAddressCaller {
  readonly canCreate: boolean;
  readonly listingAuthoritative: boolean;
}

const NOT_FOUND: PageAddress = { kind: 'not-found' };
const AWAITING_LISTING: PageAddress = { kind: 'awaiting-listing' };

function isInternalRouteName(name: string): boolean {
  return isManagedArtifactDocName(name) || parseBrainSkillContentDocName(name) !== null;
}

export type LinkAddress =
  | { readonly kind: 'doc'; readonly docName: string }
  | { readonly kind: 'folder'; readonly folderPath: string };

export function linkAddress(spelling: string, lookup: PageAddressLookup): LinkAddress {
  if (isInternalRouteName(spelling)) return { kind: 'doc', docName: spelling };
  const target = downgradeFolderIndexForHashNav(resolveNavigationTarget(spelling, lookup));
  switch (target.kind) {
    case 'doc':
      return { kind: 'doc', docName: target.docName };
    case 'folder':
      return { kind: 'folder', folderPath: target.folderPath };
    default:
      return { kind: 'doc', docName: spelling };
  }
}

function openFolder(folderPath: string): PageAddress {
  return { kind: 'open', target: { kind: 'folder', target: folderPath, folderPath } };
}

export function newPageNameAt(path: DocumentPath): string | null {
  if (!path.endsWith(DEFAULT_DOC_EXTENSION)) return null;
  const docName = path.slice(0, -DEFAULT_DOC_EXTENSION.length);
  return docName === '' || docName.endsWith('/') ? null : docName;
}

export function pageNameAtAddress(hash: string, index: DocumentIndex): string | null {
  const listed = pageNameFromHash(hash, index);
  if (listed !== null) return listed;
  const path = docPathFromHash(hash);
  return path === null ? null : newPageNameAt(path);
}

function pageToCreateAt(path: DocumentPath, listing: PageAddressListing): PageAddress {
  const docName = newPageNameAt(path);
  if (docName === null || listing.index.pathOf(docName) !== undefined) return NOT_FOUND;
  const taken = resolveNavigationTarget(docName, listing);
  if (taken.kind !== 'missing' || taken.target !== docName) return NOT_FOUND;
  return { kind: 'create', docName };
}

function resolveAgainstListing(
  route: PageAddressRoute,
  listing: PageAddressListing,
  canCreate: boolean,
): PageAddress {
  if (route.kind === 'folder')
    return listing.folderPaths.has(route.folderPath) ? openFolder(route.folderPath) : NOT_FOUND;
  const docName = listing.index.docNameAt(route.path);
  if (docName !== undefined)
    return { kind: 'open', target: { kind: 'doc', target: docName, docName } };
  if (listing.folderPaths.has(route.path)) return openFolder(route.path);
  return canCreate ? pageToCreateAt(route.path, listing) : NOT_FOUND;
}

function unlistedPageAt(path: DocumentPath, listing: PageAddressListing): PageAddress {
  const docName = filePathToDocName(path);
  if (docName === path || docName === '' || listing.index.pathOf(docName) !== undefined)
    return AWAITING_LISTING;
  return { kind: 'open', target: { kind: 'doc', target: docName, docName } };
}

export function resolvePageAddress(
  route: PageAddressRoute,
  listing: PageAddressListing,
  caller: PageAddressCaller,
): PageAddress {
  const resolved = resolveAgainstListing(route, listing, caller.canCreate);
  if (resolved.kind === 'open' || caller.listingAuthoritative) return resolved;
  return route.kind === 'doc' && caller.canCreate
    ? unlistedPageAt(route.path, listing)
    : AWAITING_LISTING;
}
