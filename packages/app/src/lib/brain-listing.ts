import { accountKey } from '@inkeep/openknowledge-core/names';
import {
  classifyPublicApiError,
  FILE_LIST_MAX_LIMIT,
  isListingCursorRefused,
  isPublicApiScopeEnded,
  publicApiResponseIssueFields,
} from '@inkeep/openknowledge-core/public-api';
import type { DocumentListEntry, FileEntry } from '@inkeep/openknowledge-core/schemas/api';
import type { BrainRequestScope } from '@/lib/public-api-client';
import { BrainApiUnavailableError, callBrainApi, connectBrainApi } from './brain-api-support';
import { brainDirectoryScope } from './brain-directory-scope';
import { ResourceError } from './data/resource-error';
import { listedEntriesOf } from './listed-entry';
import {
  publicApiCall,
  warnUnlabelledPublicApiFailure,
  warnUnreadablePublicApiResponse,
} from './public-api-failure';

export interface BrainListingQuery {
  readonly path?: string;
  readonly recursive?: boolean;
}

export interface BrainListing {
  readonly entries: readonly DocumentListEntry[];
  readonly etag?: string;
}

const DRIFT_ATTEMPTS = 3;

const REMEMBERED_LISTINGS = 16;

const listFiles = publicApiCall((api) => api.brains.files.list);

const remembered = new Map<string, { readonly etag: string; readonly listing: BrainListing }>();

function remember(key: string, etag: string, listing: BrainListing): void {
  remembered.delete(key);
  remembered.set(key, { etag, listing });
  for (const oldest of remembered.keys()) {
    if (remembered.size <= REMEMBERED_LISTINGS) break;
    remembered.delete(oldest);
  }
}

async function savedListing(
  readSaved: (() => Promise<BrainListing | null>) | undefined,
): Promise<{ readonly etag: string; readonly listing: BrainListing } | undefined> {
  const saved = readSaved === undefined ? null : await readSaved();
  return saved?.etag === undefined ? undefined : { etag: saved.etag, listing: saved };
}

function listingFailure(error: unknown): ResourceError {
  if (error instanceof BrainApiUnavailableError)
    return new ResourceError(
      error.message,
      { status: null, source: error.reason === 'no-client' ? 'transport' : 'client' },
      { cause: error },
    );
  const classification = classifyPublicApiError(error);
  const { kind, source, status } = classification;
  if (kind === 'malformed-response')
    warnUnreadablePublicApiResponse(
      'project-listing',
      listFiles.procedure,
      status ?? null,
      publicApiResponseIssueFields(error),
    );
  warnUnlabelledPublicApiFailure('project-listing', listFiles.procedure, classification, error);
  return new ResourceError(
    error instanceof Error ? error.message : String(error),
    { status: status ?? null, source },
    { cause: error },
  );
}

function listingScope(scope: BrainRequestScope | undefined) {
  const brain = scope?.brain;
  if (brain?.kind === 'cloud') {
    const { account, brainId } = brain.brain;
    return [accountKey(account), brainId];
  }
  return [brainDirectoryScope(), brain?.kind === 'lone-file' ? brain.path : brain?.brain.brainId];
}

export async function listBrainEntries(
  query: BrainListingQuery,
  signal?: AbortSignal,
  scope?: BrainRequestScope,
  readSaved?: () => Promise<BrainListing | null>,
): Promise<BrainListing> {
  const path = query.path ?? '';
  const recursive = query.recursive ?? true;
  const key = JSON.stringify([listingScope(scope), path, recursive]);
  const known = remembered.get(key) ?? (await savedListing(readSaved));
  try {
    const connection = await connectBrainApi(
      'except-outputs',
      scope === undefined ? {} : { scope },
    );
    return await callBrainApi(listFiles, connection, async (list, brainId) => {
      for (let attempt = 1; attempt <= DRIFT_ATTEMPTS; attempt += 1) {
        const items: FileEntry[] = [];
        let etag: string | undefined;
        let cursor: string | undefined;
        let drifted = false;
        do {
          let answer: Awaited<ReturnType<typeof list>>;
          try {
            answer = await list(
              {
                params: { brainId },
                query: {
                  recursive,
                  limit: FILE_LIST_MAX_LIMIT,
                  ...(path === '' ? {} : { folderPath: path }),
                  ...(cursor === undefined ? {} : { cursor }),
                },
                headers:
                  cursor === undefined && known !== undefined
                    ? { 'if-none-match': known.etag }
                    : {},
              },
              signal === undefined ? {} : { signal },
            );
          } catch (error) {
            if (cursor === undefined || !isListingCursorRefused(error)) throw error;
            drifted = true;
            break;
          }
          if (answer.status === 304) {
            if (known === undefined)
              throw new Error('The listing answered 304 to a request that named no ETag');
            remember(key, known.etag, known.listing);
            return known.listing;
          }
          if (cursor === undefined) {
            etag = answer.headers.etag;
            if (known !== undefined && etag === known.etag) {
              remember(key, known.etag, known.listing);
              return known.listing;
            }
          }
          items.push(...answer.body.items);
          cursor = answer.body.nextCursor ?? undefined;
        } while (cursor !== undefined);
        if (drifted) continue;
        const entries = listedEntriesOf(items);
        if (etag === undefined) {
          remembered.delete(key);
          return { entries };
        }
        const listing: BrainListing = { entries, etag };
        remember(key, etag, listing);
        return listing;
      }
      throw new ResourceError('The project listing kept changing while it was read.', {
        status: null,
        source: 'transport',
      });
    });
  } catch (error) {
    if (signal?.aborted === true || error instanceof ResourceError || isPublicApiScopeEnded(error))
      throw error;
    throw listingFailure(error);
  }
}

export function __resetBrainListingForTests(): void {
  remembered.clear();
}
