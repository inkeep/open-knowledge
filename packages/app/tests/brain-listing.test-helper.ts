import {
  type DocumentListEntry,
  type FileKind,
  FilePageSchema,
} from '@inkeep/openknowledge-core/schemas/api';
import { listedEntriesOf } from '../src/lib/listed-entry.ts';

export type BrainListingBase = number | string;

export interface BrainListingQuery {
  readonly path?: string;
  readonly recursive?: boolean;
  readonly kind?: readonly FileKind[];
  readonly limit?: number;
  readonly cursor?: string;
}

export interface BrainListing {
  readonly items: DocumentListEntry[];
  readonly etag: string | null;
}

export class BrainListingError extends Error {
  readonly status: number;

  constructor(status: number, body: string) {
    super(`project listing answered ${status}: ${body.slice(0, 500)}`);
    this.name = 'ProjectListingError';
    this.status = status;
  }
}

export function brainListingUrl(
  base: BrainListingBase,
  query: BrainListingQuery = {},
  brainId = 'local',
): string {
  const origin = typeof base === 'number' ? `http://127.0.0.1:${base}` : base.replace(/\/$/, '');
  const params = new URLSearchParams({
    recursive: String(query.recursive ?? true),
    limit: String(query.limit ?? 5000),
  });
  if (query.path !== undefined && query.path !== '') params.set('folderPath', query.path);
  for (const kind of query.kind ?? []) params.append('kind', kind);
  if (query.cursor !== undefined) params.set('cursor', query.cursor);
  return `${origin}/v1/brains/${encodeURIComponent(brainId)}/files?${params.toString()}`;
}

export function isBrainListingRequest(url: URL): boolean {
  return /\/v1\/brains\/[^/]+\/files$/.test(url.pathname);
}

export function isBrainTreeListing(url: URL): boolean {
  return isBrainListingRequest(url) && url.searchParams.get('recursive') === 'true';
}

export function isBrainFolderListing(url: URL): boolean {
  return isBrainListingRequest(url) && url.searchParams.get('recursive') !== 'true';
}

export function fetchBrainListing(
  base: BrainListingBase,
  query: BrainListingQuery = {},
  init?: RequestInit,
  brainId?: string,
): Promise<Response> {
  return fetch(brainListingUrl(base, query, brainId), withCliType(init));
}

export async function readBrainListing(
  base: BrainListingBase,
  query: Omit<BrainListingQuery, 'cursor'> = {},
  init?: RequestInit,
  brainId?: string,
): Promise<BrainListing> {
  const items: DocumentListEntry[] = [];
  let etag: string | null = null;
  let cursor: string | undefined;
  do {
    const response = await fetchBrainListing(base, { ...query, cursor }, init, brainId);
    if (!response.ok) throw new BrainListingError(response.status, await response.text());
    if (cursor === undefined) etag = response.headers.get('etag');
    const page = FilePageSchema.parse(await response.json());
    items.push(...listedEntriesOf(page.items));
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return { items, etag };
}

export function listingEntryPath(entry: DocumentListEntry): string {
  return entry.kind === 'folder' ? (entry.path ?? '') : (entry.documentPath ?? entry.path ?? '');
}

export function listedDocumentNames(listing: BrainListing): string[] {
  return listing.items.flatMap((entry) =>
    entry.kind === 'document' && !entry.isSymlink && entry.documentPath !== undefined
      ? [entry.documentPath]
      : [],
  );
}

export async function readListedDocumentNames(
  base: BrainListingBase,
  query: Omit<BrainListingQuery, 'cursor'> = {},
): Promise<string[]> {
  return listedDocumentNames(await readBrainListing(base, query));
}

export async function brainListingAnswers(base: BrainListingBase): Promise<boolean> {
  const response = await fetchBrainListing(base, { limit: 1 }).catch(() => null);
  await response?.body?.cancel();
  return response?.ok === true;
}

export async function isDocumentListed(
  base: BrainListingBase,
  documentPath: string,
): Promise<boolean> {
  try {
    return (await readListedDocumentNames(base)).includes(documentPath);
  } catch (error) {
    if (error instanceof BrainListingError || error instanceof TypeError) return false;
    throw error;
  }
}

function withCliType(init?: RequestInit): RequestInit {
  const headers = new Headers(init?.headers);
  if (!headers.has('openknowledge-connection-type'))
    headers.set('openknowledge-connection-type', 'cli');
  return { ...init, headers };
}
