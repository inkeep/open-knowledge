import type { CloudSyncedFile } from '@inkeep/openknowledge-core/desktop-bridge';
import { createTargetNamespace } from '@inkeep/openknowledge-core/utils/target-namespace';
import { getPageListCache } from './page-list-cache';

type ListedDocumentKinds =
  | ReadonlyMap<string, { readonly docExt?: string }>
  | ReadonlyMap<string, string>;

export interface ListedFileTargetSource {
  readonly filePaths?: ReadonlySet<string>;
  readonly pageMeta?: ReadonlyMap<string, { readonly docExt?: string }>;
  readonly pageExtensions?: ReadonlyMap<string, string>;
}

const NO_FILES: ReadonlySet<string> = new Set();

export interface ListingAuthority {
  readonly loading?: boolean;
  readonly listed?: boolean;
  readonly error?: string | null;
  readonly savedListing?: boolean;
}

export function isAuthoritativeListing(listing: ListingAuthority): boolean {
  return (
    listing.loading !== true &&
    listing.listed !== false &&
    (listing.error ?? null) === null &&
    listing.savedListing !== true
  );
}

// precedent #project-scope-as-one-unit app-wide: keyed by the identity of one listing's document kinds, so a switch never reuses another project's entry.
const textNamesByKinds = new WeakMap<ListedDocumentKinds, readonly string[]>();

// precedent #project-scope-as-one-unit app-wide: keyed by the identity of one listing's kinds and files, so a switch never reuses another project's entry.
const unions = new WeakMap<
  ListedDocumentKinds,
  WeakMap<ReadonlySet<string>, ReadonlySet<string>>
>();

function textDocumentNames(kinds: ListedDocumentKinds): readonly string[] {
  const cached = textNamesByKinds.get(kinds);
  if (cached !== undefined) return cached;
  const names: string[] = [];
  for (const [name, kind] of kinds) {
    if ((typeof kind === 'string' ? kind : kind.docExt) === '') names.push(name);
  }
  textNamesByKinds.set(kinds, names);
  return names;
}

export function listedFileTargets(
  listing: ListedFileTargetSource | null | undefined,
): ReadonlySet<string> | undefined {
  const files = listing?.filePaths;
  const kinds = listing?.pageMeta ?? listing?.pageExtensions;
  if (kinds === undefined) return files;
  const texts = textDocumentNames(kinds);
  if (texts.length === 0) return files;
  let byFiles = unions.get(kinds);
  if (byFiles === undefined) {
    byFiles = new WeakMap();
    unions.set(kinds, byFiles);
  }
  const key = files ?? NO_FILES;
  let union = byFiles.get(key);
  if (union === undefined) {
    union = createTargetNamespace('file', [...key, ...texts]);
    byFiles.set(key, union);
  }
  return union;
}

export function syncedFileAt(
  relPath: string,
  listing: ListedFileTargetSource | null | undefined = getPageListCache(),
): CloudSyncedFile {
  const kind = (listing?.pageMeta ?? listing?.pageExtensions)?.get(relPath);
  const docExt = typeof kind === 'string' ? kind : kind?.docExt;
  return docExt === '' ? { kind: 'document', docName: relPath } : { kind: 'asset', relPath };
}
