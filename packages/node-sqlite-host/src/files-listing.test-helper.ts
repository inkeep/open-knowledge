import { knownRows } from '@inkeep/openknowledge-core/public-api';
import {
  type FileEntry,
  type FileKind,
  FilePageSchema,
  type ListedFile,
} from '@inkeep/openknowledge-core/schemas/api';
import { asCli } from './connection-type.test-helper.ts';

export interface FilesListingQuery {
  readonly folderPath?: string;
  readonly recursive?: boolean;
  readonly kind?: readonly FileKind[];
  readonly brainId?: string;
}

export function brainListingUrl(
  origin: string | number,
  query: FilesListingQuery = {},
  cursor?: string,
): string {
  const base = typeof origin === 'number' ? `http://127.0.0.1:${origin}` : origin;
  const params = new URLSearchParams({
    recursive: String(query.recursive ?? true),
    limit: '5000',
  });
  if (query.folderPath !== undefined && query.folderPath !== '')
    params.set('folderPath', query.folderPath);
  for (const kind of query.kind ?? []) params.append('kind', kind);
  if (cursor !== undefined) params.set('cursor', cursor);
  return `${base}/v1/brains/${encodeURIComponent(query.brainId ?? 'local')}/files?${params}`;
}

export async function fetchBrainListing(
  origin: string | number,
  query: FilesListingQuery = {},
  init?: RequestInit,
): Promise<{ readonly items: ListedFile[] }> {
  const items: ListedFile[] = [];
  let cursor: string | undefined;
  do {
    const response = await fetch(brainListingUrl(origin, query, cursor), asCli(init));
    if (response.status !== 200) {
      throw new Error(`file listing answered ${response.status}: ${await response.text()}`);
    }
    const page = FilePageSchema.parse(await response.json());
    items.push(...knownRows(page.items));
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return { items };
}

export function documentPathOf(entry: FileEntry): string | undefined {
  if (entry.kind !== 'document') return undefined;
  return entry.documentType === 'markdown' ? entry.path.replace(/\.mdx?$/i, '') : entry.path;
}

export function listedNameOf(entry: ListedFile): string {
  return documentPathOf(entry) ?? entry.path;
}

export function leafNameOf(entry: ListedFile): string {
  const name = listedNameOf(entry);
  return name.slice(name.lastIndexOf('/') + 1);
}

export function folderListingPath(folderPath: string): string {
  return folderPath === ''
    ? 'files?limit=5000'
    : `files?limit=5000&folderPath=${encodeURIComponent(folderPath)}`;
}
