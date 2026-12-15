import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import type {
  CatalogSnapshotEntry,
  FolderNode,
  RecordedTimes,
} from '@inkeep/openknowledge-server/storage-runtime';
import { assetEtagOf, assetStoredLeafOf } from './asset-records.ts';
import { folderOf } from './catalog/names.ts';
import type { NamespaceReplica } from './namespace-replica.ts';

export function joinFolderPath(folder: string, leaf: string): string {
  return folder === '' ? leaf : `${folder}/${leaf}`;
}

export function catalogSnapshotOf(replica: NamespaceReplica): CatalogSnapshotEntry[] {
  const entries: CatalogSnapshotEntry[] = [];
  for (const { node, path } of replica.walk()) {
    if (node.kind === 'doc') {
      entries.push({
        id: node.id,
        path: storedDocumentPath(path),
        ...(node.executable ? { executable: true } : {}),
      });
    }
  }
  return entries;
}

export function recordedTimesOf(replica: NamespaceReplica): RecordedTimes {
  const folders = new Map<string, number>();
  const documents = new Map<DocumentPath, number>();
  const files = new Map<string, number>();
  const folderPaths = new Map<string | null, string>([[null, '']]);
  for (const { node, path } of replica.walk()) {
    if (node.kind === 'folder') {
      if (node.createdAt !== undefined) folders.set(path, node.createdAt);
      folderPaths.set(node.folderId, path);
    } else if (node.createdAt !== undefined) {
      documents.set(storedDocumentPath(path), node.createdAt);
    }
  }
  for (const [folderId, folderPath] of folderPaths) {
    for (const file of [...replica.assetsIn(folderId), ...replica.uploadsIn(folderId)])
      if (file.createdAt !== undefined)
        files.set(joinFolderPath(folderPath, file.name), file.createdAt);
  }
  const links = new Map(
    replica
      .symlinks()
      .flatMap((link) =>
        link.createdAt === undefined ? [] : [[replica.pathOf(link), link.createdAt] as const],
      ),
  );
  return { folders, documents, files, links };
}

export function folderGraphOf(replica: NamespaceReplica): FolderNode[] {
  interface GraphEntry {
    childFolders: Set<string>;
    docs: DocumentPath[];
    folderId: string | null;
  }
  const nodes = new Map<string, GraphEntry>();
  const nodeAt = (folder: string): GraphEntry => {
    let entry = nodes.get(folder);
    if (!entry) {
      entry = { childFolders: new Set(), docs: [], folderId: null };
      nodes.set(folder, entry);
    }
    return entry;
  };

  nodeAt('');
  for (const { node, path } of replica.walk()) {
    if (node.kind === 'folder') {
      nodeAt(path).folderId = node.folderId;
      nodeAt(folderOf(path)).childFolders.add(path);
    } else {
      nodeAt(folderOf(path)).docs.push(storedDocumentPath(path));
    }
  }

  return [...nodes.entries()].map(([path, entry]) => {
    const assets = [
      ...replica.assetsIn(entry.folderId).map((asset) => ({
        path: joinFolderPath(path, asset.name),
        ext: asset.ext,
        byteLength: asset.byteLength,
        updatedAt: asset.updatedAt,
        contentModifiedAt: asset.contentModifiedAt,
        contentType: asset.contentType,
        executable: asset.executable,
        scanVerdict: asset.scanVerdict,
        assetId: asset.assetId,
        ...(asset.digestKind === 'sha256' ? { sha256: asset.sha256 } : {}),
        etag: assetEtagOf(asset),
        storedLeaf: assetStoredLeafOf(asset),
      })),
      ...replica.uploadsIn(entry.folderId).map((upload) => ({
        path: joinFolderPath(path, upload.name),
        ext: upload.ext,
        byteLength: upload.byteLength,
        updatedAt: upload.updatedAt,
        contentModifiedAt: upload.updatedAt,
        state: upload.state,
      })),
    ].sort((a, b) => a.path.localeCompare(b.path));
    return {
      path,
      childFolders: [...entry.childFolders].sort(),
      docs: entry.docs.toSorted(),
      ...(assets.length === 0 ? {} : { assets }),
    };
  });
}
