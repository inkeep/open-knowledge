import { isManagedArtifactRoom } from '@inkeep/openknowledge-core/constants/cc1';
import {
  DEFAULT_DOC_EXTENSION,
  wikiLinkStem,
} from '@inkeep/openknowledge-core/constants/doc-extensions';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { DocumentIndex } from '@/editor/document-index';
import { docPathFromHash, pageNameFromHash } from '@/lib/doc-hash';
import { parseBrainSkillContentPath } from '@/lib/managed-artifact-doc-name';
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
  | { readonly kind: 'create'; readonly path: DocumentPath }
  | { readonly kind: 'not-found' }
  | { readonly kind: 'awaiting-listing' };

export interface PageAddressCaller {
  readonly canCreate: boolean;
  readonly listingAuthoritative: boolean;
}

const NOT_FOUND: PageAddress = { kind: 'not-found' };
const AWAITING_LISTING: PageAddress = { kind: 'awaiting-listing' };

function isInternalRouteName(name: string): boolean {
  return isManagedArtifactRoom(name) || parseBrainSkillContentPath(name) !== null;
}

export type LinkAddress =
  | { readonly kind: 'doc'; readonly documentPath: string }
  | { readonly kind: 'folder'; readonly folderPath: string };

export function linkAddress(spelling: string, lookup: PageAddressLookup): LinkAddress {
  if (isInternalRouteName(spelling)) return { kind: 'doc', documentPath: spelling };
  const target = downgradeFolderIndexForHashNav(resolveNavigationTarget(spelling, lookup));
  switch (target.kind) {
    case 'doc':
      return { kind: 'doc', documentPath: target.documentPath };
    case 'folder':
      return { kind: 'folder', folderPath: target.folderPath };
    default:
      return { kind: 'doc', documentPath: spelling };
  }
}

function openFolder(folderPath: string): PageAddress {
  return { kind: 'open', target: { kind: 'folder', target: folderPath, folderPath } };
}

function namesPage(path: DocumentPath): boolean {
  const stem = wikiLinkStem(path);
  return stem !== path && stem !== '' && !stem.endsWith('/');
}

export function newPagePathAt(path: DocumentPath): DocumentPath | null {
  return path.endsWith(DEFAULT_DOC_EXTENSION) && namesPage(path) ? path : null;
}

export function pageNameAtAddress(hash: string, index: DocumentIndex): string | null {
  const listed = pageNameFromHash(hash, index);
  if (listed !== null) return listed;
  const path = docPathFromHash(hash);
  return path === null ? null : newPagePathAt(path);
}

function pageToCreateAt(path: DocumentPath, listing: PageAddressListing): PageAddress {
  const pagePath = newPagePathAt(path);
  if (pagePath === null) return NOT_FOUND;
  const linkText = wikiLinkStem(pagePath);
  const taken = resolveNavigationTarget(linkText, listing);
  if (taken.kind !== 'missing' || taken.target !== linkText) return NOT_FOUND;
  return { kind: 'create', path: pagePath };
}

function resolveAgainstListing(
  route: PageAddressRoute,
  listing: PageAddressListing,
  canCreate: boolean,
): PageAddress {
  if (route.kind === 'folder')
    return listing.folderPaths.has(route.folderPath) ? openFolder(route.folderPath) : NOT_FOUND;
  const documentPath = listing.index.listedPath(route.path);
  if (documentPath !== undefined)
    return { kind: 'open', target: { kind: 'doc', target: documentPath, documentPath } };
  if (listing.folderPaths.has(route.path)) return openFolder(route.path);
  return canCreate ? pageToCreateAt(route.path, listing) : NOT_FOUND;
}

function stemListed(path: DocumentPath, listing: PageAddressListing): boolean {
  const stem = wikiLinkStem(path);
  for (const listed of listing.index.paths.values()) if (wikiLinkStem(listed) === stem) return true;
  return false;
}

function unlistedPageAt(path: DocumentPath, listing: PageAddressListing): PageAddress {
  if (!namesPage(path) || stemListed(path, listing)) return AWAITING_LISTING;
  return { kind: 'open', target: { kind: 'doc', target: path, documentPath: path } };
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
