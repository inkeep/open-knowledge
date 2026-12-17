import {
  addDocumentFolders,
  asTargetNamespace,
  createTargetNamespace,
} from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  type BrainAssetInventory,
  createBrainAssetInventory,
  fileTargetResolvers,
} from './brain-asset-inventory.ts';
import { isSupportedDocFile } from './doc-extensions.ts';
import {
  createTolerantDocumentResolver,
  type LocalTargetInventory,
} from './local-target-assessment.ts';
import type { CatalogSnapshotEntry, DocRegistry, MirroredHeadResult } from './storage/providers.ts';
import type { StoredLocalTargets } from './stored-link-graph.ts';
import {
  catalogTextDocumentNames,
  type LocalWriteTargets,
  withLocalFileTargets,
} from './write-advisory-links.ts';

type LocalTargetAssets = Pick<
  BrainAssetInventory,
  'fileTargets' | 'folderPaths' | 'resolveFileByBasename' | 'resolveWikiFile'
>;

function buildLocalTargetInventory(
  documentNames: Iterable<string>,
  textNames: readonly string[],
  assets: LocalTargetAssets,
  localFiles?: LocalWriteTargets,
): LocalTargetInventory {
  const files = assets.fileTargets();
  const documents = asTargetNamespace('document', documentNames);
  const folders = addDocumentFolders(createTargetNamespace('folder', assets.folderPaths()), [
    ...documents,
    ...textNames,
  ]);
  const withTexts =
    textNames.length === 0 ? undefined : fileTargetResolvers([...files, ...textNames]);
  return withLocalFileTargets(
    {
      resolveDocument: (documentPath) => documents.resolve(documentPath),
      resolveFile: (path) => (withTexts?.fileTargets ?? files).resolve(path),
      resolveFileByBasename:
        withTexts === undefined
          ? assets.resolveFileByBasename
          : (basename, sourceDocumentPath) =>
              withTexts.basenames.resolveEmbed(basename, sourceDocumentPath) ?? undefined,
      resolveWikiFile: withTexts?.resolveWikiFile ?? assets.resolveWikiFile,
      resolveTolerantDocument: createTolerantDocumentResolver(documents),
      resolveFolder: (path) => folders.resolve(path),
    },
    localFiles,
  );
}

export interface CatalogLocalTargetsSource {
  readonly catalogSnapshot: () => readonly CatalogSnapshotEntry[];
  readonly folderGraph: DocRegistry['folderGraph'];
  readonly onChange: (listener: () => void) => () => void;
  readonly readMirroredHead: (name: DocumentPath) => Promise<MirroredHeadResult>;
}

export function createCatalogLocalTargets(
  source: CatalogLocalTargetsSource,
  localFiles?: LocalWriteTargets,
): StoredLocalTargets & { readonly close: () => void } {
  const assets = createBrainAssetInventory({
    folderGraph: source.folderGraph,
    onChange: source.onChange,
  });
  let built:
    | {
        pages: ReadonlyMap<string, DocumentPath>;
        inventory: LocalTargetInventory;
        ids: ReadonlyMap<string, string>;
      }
    | undefined;
  const stop = source.onChange(() => {
    built = undefined;
  });
  const current = () => {
    if (built === undefined) {
      const catalog = source.catalogSnapshot();
      const pages = new Map<string, DocumentPath>(
        catalog
          .filter((entry) => isSupportedDocFile(entry.path))
          .map((entry) => [entry.path, entry.path]),
      );
      const ids = new Map<string, string>();
      for (const folder of source.folderGraph())
        for (const asset of folder.assets ?? [])
          if (asset.assetId !== undefined) ids.set(asset.path, asset.assetId);
      for (const entry of catalog)
        if (!isSupportedDocFile(entry.path)) ids.set(entry.path, entry.id);
      built = {
        pages,
        ids,
        inventory: buildLocalTargetInventory(
          pages.values(),
          catalogTextDocumentNames(source),
          assets,
          localFiles,
        ),
      };
    }
    return built;
  };
  return {
    mirroredMarkdown: async (documentPath) => {
      const path = current().pages.get(documentPath);
      if (path === undefined) return undefined;
      const head = await source.readMirroredHead(path);
      return head.ok ? head.content : undefined;
    },
    inventory: () => current().inventory,
    idOf: (path) => current().ids.get(path),
    close: () => {
      stop();
      assets.close();
    },
  };
}
