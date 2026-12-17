import {
  DocumentListEntrySchema,
  documentListEntryOf,
  publishedStoredFileReason,
} from '@inkeep/openknowledge-core/schemas/api';
import { AssetPathSchema } from '@inkeep/openknowledge-core/uploads';
import { z } from 'zod';
import type { BrainListing } from './brain-listing';
import type { CloudBrainRef } from './data/clients/clients';
import { readOfflineListing, writeOfflineListing } from './offline-listing-store';

const STORED_PATH = 'docName';
const SAVED_PAGE_LIST_KEY = 'page-list';
const SAVED_PAGE_LIST_VERSION = 3;

const SavedEntrySchema = z
  .preprocess((stored) => {
    let entry = stored;
    if (typeof stored === 'object' && stored !== null && STORED_PATH in stored) {
      const { [STORED_PATH]: documentPath, ...fields } = stored;
      entry = { ...fields, documentPath };
    }
    if (typeof entry !== 'object' || entry === null || !('storedFileReason' in entry)) return entry;
    const { storedFileReason, ...rest } = entry;
    return {
      assetReason: publishedStoredFileReason(storedFileReason) ?? storedFileReason,
      ...rest,
    };
  }, DocumentListEntrySchema)
  .refine(
    (entry) =>
      entry.kind !== 'asset' ||
      entry.assetReason === undefined ||
      AssetPathSchema.safeParse(entry.path).success,
  );

const SavedPageListSchema = z.object({
  v: z.literal(SAVED_PAGE_LIST_VERSION),
  entries: z.array(SavedEntrySchema),
  etag: z.string().min(1).optional(),
});

function savedPageListOf(stored: unknown): BrainListing | null {
  const parsed = SavedPageListSchema.safeParse(stored);
  if (!parsed.success) return null;
  const { entries, etag } = parsed.data;
  const names = new Set<string>();
  const staleIdentities = entries.some((entry) => {
    if (entry.kind === 'folder') return entry.folderId === undefined;
    if (entry.kind !== 'document' || entry.documentPath === undefined) return false;
    if (names.has(entry.documentPath)) return true;
    names.add(entry.documentPath);
    return false;
  });
  return {
    entries: entries.map(documentListEntryOf),
    ...(etag === undefined || staleIdentities ? {} : { etag }),
  };
}

export async function readSavedPageList(brain?: CloudBrainRef): Promise<BrainListing | null> {
  return savedPageListOf(await readOfflineListing<unknown>(SAVED_PAGE_LIST_KEY, brain));
}

export function writeSavedPageList(listing: BrainListing): void {
  void writeOfflineListing(
    SAVED_PAGE_LIST_KEY,
    {
      v: SAVED_PAGE_LIST_VERSION,
      ...listing,
      entries: listing.entries.map(({ documentPath, ...entry }) =>
        documentPath === undefined ? entry : { ...entry, [STORED_PATH]: documentPath },
      ),
    },
    (stored) => listing.etag !== undefined && savedPageListOf(stored)?.etag === listing.etag,
  );
}
