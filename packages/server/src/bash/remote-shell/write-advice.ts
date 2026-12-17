import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { brainDocumentAdvisor } from '../../mcp/brain/shared/advise.ts';
import type { FolderAssetNode } from '../../storage/providers.ts';
import {
  registryWriteAdvisoryTargets,
  type WriteTargetInventory,
} from '../../write-advisory-links.ts';
import type { StagedChanges } from '../crdt-fs.ts';
import { linkTargetsKey } from '../exec-report.ts';
import type { RemoteShellTree } from './contract.ts';

function parentOf(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf('/')));
}

function carriedTo(path: string, fates: ReadonlyMap<string, string | null>): string | null {
  for (let at = path.length; at > 0; at = path.lastIndexOf('/', at - 1)) {
    const to = fates.get(path.slice(0, at));
    if (to !== undefined) return to === null ? null : `${to}${path.slice(at)}`;
  }
  return path;
}

function committedTree(tree: RemoteShellTree, changes: StagedChanges) {
  const { catalog } = changes;
  const deletedDocs = new Set(catalog.deletedDocs.map((entry) => entry.path));
  const movedDocs = new Map(changes.movedDocs.map((move) => [move.from, move.to]));
  const documentPaths = [
    ...tree.catalog.flatMap((entry) =>
      deletedDocs.has(entry.path) ? [] : [movedDocs.get(entry.path) ?? entry.path],
    ),
    ...changes.documents.flatMap((document) =>
      document.documentPath === undefined ? [document.path] : [],
    ),
  ];
  const fates = new Map<string, string | null>([
    ...catalog.deletedFolders.map((path) => [path, null] as const),
    ...catalog.renamedFolders.map(({ from, to }) => [from, to] as const),
  ]);
  const folders = new Map<string, Pick<FolderAssetNode, 'path' | 'byteLength' | 'state'>[]>();
  for (const folder of tree.folders) {
    const path = carriedTo(folder.path, fates);
    if (path !== null) folders.set(path, []);
  }
  for (const path of catalog.createdFolders) folders.set(path, []);
  const deletedAssets = new Set(catalog.deletedAssets);
  const movedAssets = new Map(changes.movedAssets.map((move) => [move.from, move.to]));
  const originals = new Map(
    tree.folders.flatMap((folder) => folder.assets ?? []).map((asset) => [asset.path, asset]),
  );
  const assets = [
    ...[...originals.values()].flatMap((asset) =>
      deletedAssets.has(asset.path)
        ? []
        : [{ ...asset, path: movedAssets.get(asset.path) ?? asset.path }],
    ),
    ...catalog.createdAssets.flatMap(({ from, to }) => {
      const copied = originals.get(from);
      return copied === undefined ? [] : [{ ...copied, path: to }];
    }),
    ...changes.files.flatMap((file) =>
      file.replaces === undefined ? [{ path: file.path, byteLength: file.bytes.byteLength }] : [],
    ),
  ];
  for (const asset of assets) {
    const parent = parentOf(asset.path);
    folders.set(parent, [...(folders.get(parent) ?? []), asset]);
  }
  return {
    documentPaths,
    inventory: {
      folderGraph: () => [...folders].map(([path, held]) => ({ path, assets: held })),
      catalogSnapshot: () => documentPaths.map((path) => ({ path })),
    },
  };
}

export function storeAdvisor(paths: readonly DocumentPath[], inventory: WriteTargetInventory) {
  return brainDocumentAdvisor({ admittedNames: async () => paths }, () =>
    registryWriteAdvisoryTargets(inventory),
  );
}

export function stagedAdvice(tree: RemoteShellTree, changes: StagedChanges) {
  const { documentPaths, inventory } = committedTree(tree, changes);
  return {
    advise: storeAdvisor(documentPaths, inventory),
    linkTargetsKey: linkTargetsKey(inventory),
  };
}
