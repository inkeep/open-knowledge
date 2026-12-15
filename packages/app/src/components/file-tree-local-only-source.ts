import type {
  CloudLocalOnlyEntry,
  CloudLocalOnlyListResult,
  OkDesktopBridge,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type {
  DirectoryListingSource,
  DirectoryPageRequest,
  DirectoryPageResult,
} from './file-tree-listing-source';
import { type FileEntry, isDocumentEntry, synthesizeFileAssetExt } from './file-tree-utils';

type LocalOnlyBridge = Pick<OkDesktopBridge['cloud'], 'listLocalOnly'>;

const CURSOR_PREFIX = 'ok-local-only:';

interface LocalCursor {
  readonly offset: number;
  readonly cloudRevision: string | null;
}

function encodeCursor(cursor: LocalCursor): string {
  return `${CURSOR_PREFIX}${JSON.stringify([cursor.offset, cursor.cloudRevision])}`;
}

function decodeCursor(raw: string): LocalCursor | null {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw.slice(CURSOR_PREFIX.length));
  } catch {
    return null;
  }
  if (!Array.isArray(decoded) || decoded.length !== 2) return null;
  const [offset, cloudRevision] = decoded;
  return Number.isInteger(offset) && (cloudRevision === null || typeof cloudRevision === 'string')
    ? { offset, cloudRevision }
    : null;
}

function combinedRevision(cloud: string | null, local: number): string {
  return JSON.stringify([cloud, local]);
}

function joinPath(directory: string, name: string): string {
  return directory === '' ? name : `${directory}/${name}`;
}

function basename(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

function directoryKey(request: DirectoryPageRequest) {
  return request.folderId === undefined ? `path:${request.path}` : `folder:${request.folderId}`;
}

function nameOf(entry: FileEntry): string {
  return isDocumentEntry(entry)
    ? `${basename(entry.docName)}${entry.docExt ?? '.md'}`
    : basename(entry.path);
}

function toFileEntry(directory: string, entry: CloudLocalOnlyEntry): FileEntry {
  const path = joinPath(directory, entry.name);
  if (entry.kind === 'folder') {
    return { kind: 'folder', path, size: 0, modified: '', hasChildren: true, localOnly: true };
  }
  return {
    kind: 'asset',
    path,
    assetExt: synthesizeFileAssetExt(path),
    mediaKind: null,
    size: 0,
    modified: '',
    referencedBy: [],
    localOnly: true,
  };
}

export function withLocalOnlyEntries(
  cloud: DirectoryListingSource,
  local: LocalOnlyBridge,
  enabled: () => boolean,
): DirectoryListingSource {
  const cloudNames = new Map<string, Set<string>>();

  async function listLocal(
    path: string,
    offset: number,
    limit: number,
  ): Promise<CloudLocalOnlyListResult> {
    try {
      return await local.listLocalOnly({
        path,
        limit,
        ...(offset === 0 ? {} : { cursor: String(offset) }),
      });
    } catch (error) {
      console.error('[local-only] listing failed', error);
      return { ok: false, reason: 'disk' };
    }
  }

  async function localPage(
    request: DirectoryPageRequest,
    cursor: LocalCursor,
  ): Promise<DirectoryPageResult> {
    const listed = await listLocal(request.path, cursor.offset, request.limit);
    if (!listed.ok) return { kind: 'stale' };
    const shown = cloudNames.get(directoryKey(request));
    return {
      kind: 'page',
      page: {
        entries: listed.entries
          .filter((entry) => !shown?.has(entry.name))
          .map((entry) => toFileEntry(request.path, entry)),
        nextCursor:
          listed.nextCursor === null
            ? null
            : encodeCursor({ ...cursor, offset: Number(listed.nextCursor) }),
        revision: combinedRevision(cursor.cloudRevision, listed.revision),
      },
    };
  }

  return {
    async listPage(request) {
      if (!enabled()) return cloud.listPage(request);
      if (request.cursor?.startsWith(CURSOR_PREFIX)) {
        const cursor = decodeCursor(request.cursor);
        return cursor === null ? { kind: 'stale' } : localPage(request, cursor);
      }
      const result = await cloud.listPage(request);
      request.signal.throwIfAborted();
      if (result.kind === 'missing' && request.folderId === undefined) {
        cloudNames.set(directoryKey(request), new Set());
        const fromDisk = await localPage(request, { offset: 0, cloudRevision: null });
        return fromDisk.kind === 'page' ? fromDisk : result;
      }
      if (result.kind !== 'page') return result;
      const names =
        request.cursor === undefined
          ? new Set<string>()
          : (cloudNames.get(directoryKey(request)) ?? new Set());
      for (const entry of result.page.entries) names.add(nameOf(entry));
      cloudNames.set(directoryKey(request), names);
      const probe = await listLocal(request.path, 0, 1);
      if (!probe.ok) return result;
      const { page } = result;
      return {
        kind: 'page',
        page: {
          ...page,
          revision: combinedRevision(page.revision, probe.revision),
          nextCursor:
            page.nextCursor ??
            (probe.totalCount > 0
              ? encodeCursor({ offset: 0, cloudRevision: page.revision })
              : null),
        },
      };
    },

    async readRevisions(paths, signal) {
      const result = await cloud.readRevisions(paths, signal);
      if (!enabled() || result.kind !== 'revisions') return result;
      signal.throwIfAborted();
      const revisions = new Map(result.revisions);
      await Promise.all(
        paths.map(async (path) => {
          const probe = await listLocal(path, 0, 1);
          if (probe.ok)
            revisions.set(
              path,
              combinedRevision(result.revisions.get(path) ?? null, probe.revision),
            );
        }),
      );
      return { kind: 'revisions', revisions };
    },
  };
}
