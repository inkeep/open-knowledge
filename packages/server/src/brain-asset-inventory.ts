import {
  type BasenameIndex,
  createBasenameIndex,
  createTargetNamespace,
  createWikiAssetResolver,
  createWikiEmbedResolver,
  type TargetNamespace,
} from '@inkeep/openknowledge-core';
import type { DocRegistry } from './storage/providers.ts';
import { storeFolderGraphTargets } from './write-advisory-links.ts';

export interface BrainAssetInventorySource {
  readonly folderGraph: DocRegistry['folderGraph'];
  readonly onChange: (listener: () => void) => () => void;
}

export interface BrainAssetInventory {
  readonly fileTargets: () => TargetNamespace<'file'>;
  readonly folderPaths: () => readonly string[];
  readonly resolveFileByBasename: (
    basename: string,
    sourceDocumentPath: string,
  ) => string | undefined;
  readonly resolveWikiFile: (contentRootRelativePath: string) => string | undefined;
  readonly resolveEmbed: (basename: string, sourcePath: string) => string | null;
  readonly resolveSize: (basename: string, sourcePath: string) => number | null;
  readonly close: () => void;
}

export interface FileTargetResolvers {
  readonly fileTargets: TargetNamespace<'file'>;
  readonly basenames: BasenameIndex;
  readonly resolveWikiFile: (contentRootRelativePath: string) => string | undefined;
  readonly resolveEmbed: (basename: string, sourcePath: string) => string | null;
}

interface InventorySnapshot extends FileTargetResolvers {
  readonly folderPaths: readonly string[];
  readonly sizes: ReadonlyMap<string, number>;
}

export function fileTargetResolvers(files: readonly string[]): FileTargetResolvers {
  const basenames = createBasenameIndex();
  for (const file of files) basenames.add(file);
  return {
    fileTargets: createTargetNamespace('file', files),
    basenames,
    resolveWikiFile: createWikiAssetResolver(files),
    resolveEmbed: createWikiEmbedResolver(files),
  };
}

function snapshotOf(source: BrainAssetInventorySource): InventorySnapshot {
  const { files, folders, sizes } = storeFolderGraphTargets(source.folderGraph());
  return { ...fileTargetResolvers(files), folderPaths: folders, sizes };
}

export function createBrainAssetInventory(source: BrainAssetInventorySource): BrainAssetInventory {
  let snapshot: InventorySnapshot | undefined;
  const stop = source.onChange(() => {
    snapshot = undefined;
  });
  const current = (): InventorySnapshot => {
    snapshot ??= snapshotOf(source);
    return snapshot;
  };
  const resolveEmbed = (basename: string, sourcePath: string) =>
    current().resolveEmbed(basename, sourcePath);
  return {
    fileTargets: () => current().fileTargets,
    folderPaths: () => current().folderPaths,
    resolveFileByBasename: (basename, sourceDocumentPath) =>
      current().basenames.resolveEmbed(basename, sourceDocumentPath) ?? undefined,
    resolveWikiFile: (contentRootRelativePath) =>
      current().resolveWikiFile(contentRootRelativePath),
    resolveEmbed,
    resolveSize: (basename, sourcePath) => {
      const path = resolveEmbed(basename, sourcePath);
      return path === null ? null : (current().sizes.get(path) ?? null);
    },
    close: () => {
      stop();
      snapshot ??= snapshotOf(source);
    },
  };
}
