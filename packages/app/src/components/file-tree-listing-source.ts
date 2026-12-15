import type { DirectorySortSpec } from '@inkeep/openknowledge-core/namespace/order';
import type { FileEntry } from './file-tree-utils';

export const DIRECTORY_PAGE_SIZE = 200;

export interface DirectoryListingMessages {
  fallbackErrorTitle: string;
}

export interface DirectoryPageRequest {
  folderId?: string;
  path: string;
  sort: DirectorySortSpec;
  cursor?: string;
  limit: number;
  signal: AbortSignal;
  messages: DirectoryListingMessages;
}

export interface DirectoryPage {
  entries: FileEntry[];
  nextCursor: string | null;
  revision: string | null;
  truncatedShownCount?: number;
}

export type DirectoryPageResult =
  | { kind: 'page'; page: DirectoryPage }
  | { kind: 'stale' }
  | { kind: 'missing' }
  | { kind: 'unsupported' }
  | { kind: 'http-error'; title: string; cause?: unknown }
  | { kind: 'network-error'; cause: unknown };

type DirectoryRevisionsResult =
  | { kind: 'revisions'; revisions: ReadonlyMap<string, string | null> }
  | { kind: 'unsupported' }
  | { kind: 'http-error'; title: string; cause?: unknown }
  | { kind: 'network-error'; cause: unknown };

export interface DirectoryListingSource {
  listPage(request: DirectoryPageRequest): Promise<DirectoryPageResult>;
  readRevisions(paths: readonly string[], signal: AbortSignal): Promise<DirectoryRevisionsResult>;
}

export function createFilesListingSource(): DirectoryListingSource {
  let source: Promise<DirectoryListingSource> | undefined;
  const loaded = async (): Promise<
    { ok: true; source: DirectoryListingSource } | { ok: false; cause: unknown }
  > => {
    source ??= import('./file-tree-listing-sources')
      .then((sources) => sources.createNamespaceListingSource())
      .catch((error: unknown) => {
        source = undefined;
        throw error;
      });
    try {
      return { ok: true, source: await source };
    } catch (cause) {
      return { ok: false, cause };
    }
  };
  return {
    async listPage(request) {
      const result = await loaded();
      request.signal.throwIfAborted();
      return result.ok
        ? result.source.listPage(request)
        : { kind: 'network-error', cause: result.cause };
    },
    async readRevisions(paths, signal) {
      const result = await loaded();
      signal.throwIfAborted();
      return result.ok
        ? result.source.readRevisions(paths, signal)
        : { kind: 'network-error', cause: result.cause };
    },
  };
}
