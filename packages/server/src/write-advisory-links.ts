import {
  addDocumentFolders,
  asTargetNamespace,
  createBasenameIndex,
  createTargetNamespace,
  createWikiAssetResolver,
  type LocalTargetDiagnosticEvidence,
  type TargetNamespace,
} from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import { isLinkSourceExcludedDoc } from './cc1-broadcast.ts';
import { isSupportedDocFile } from './doc-extensions.ts';
import {
  assessLocalTargets,
  buildLocalTargetEvidence,
  createTolerantDocumentResolver,
  isWikiForm,
  type LocalTargetAssessment,
  type LocalTargetInventory,
  wikiAssetName,
} from './local-target-assessment.ts';
import { type BrokenOutboundLink, computeBrokenOutboundLinks } from './markdown-link-analysis.ts';
import type { CatalogSnapshotEntry, FolderAssetNode, FolderNode } from './storage/providers.ts';

export interface WriteAdvisoryLink extends BrokenOutboundLink {
  localTarget?: LocalTargetDiagnosticEvidence;
}

export interface WriteAdvisoryTargets {
  fileExists: ((contentRootRelativePath: string) => boolean) | null;
  folderExists: ((folderPath: string) => boolean) | null;
  fileExcluded: ((contentRootRelativePath: string) => boolean) | null;
  imagePathExcluded: ((contentRootRelativePath: string) => boolean) | null;
  resolveWikiFile: ((contentRootRelativePath: string) => string | undefined) | null;
  resolveFileByBasename:
    | ((basename: string, sourceDocumentPath: string) => string | undefined)
    | null;
}

export interface LocalWriteTargets {
  fileExists(contentRootRelativePath: string): boolean;
  fileExcluded(contentRootRelativePath: string): boolean;
  imagePathExcluded(contentRootRelativePath: string): boolean;
}

export function withLocalWriteTargets(
  targets: WriteAdvisoryTargets,
  local: LocalWriteTargets,
): WriteAdvisoryTargets {
  const indexed = targets.fileExists;
  return {
    ...targets,
    fileExists: (path) => indexed?.(path) === true || local.fileExists(path),
    fileExcluded: (path) => local.fileExcluded(path),
    imagePathExcluded: (path) => local.imagePathExcluded(path),
  };
}

export function withLocalFileTargets(
  inventory: LocalTargetInventory,
  local: LocalWriteTargets | undefined,
): LocalTargetInventory {
  if (local === undefined) return inventory;
  return {
    ...inventory,
    resolveFile: (path) =>
      inventory.resolveFile(path) ?? (local.fileExists(path) ? path : undefined),
    isExcludedFile: (path) => local.fileExcluded(path),
  };
}

interface VerdictSubject {
  reason: WriteAdvisoryLink['reason'];
  targetKind: LocalTargetAssessment['targetKind'] | null;
  wikiAsset: boolean;
  mayNameFile: boolean;
}

function hasVerdict(targets: WriteAdvisoryTargets, subject: VerdictSubject): boolean {
  const { reason, targetKind } = subject;
  const filesKnown = targets.fileExists !== null && targets.fileExcluded !== null;
  switch (reason) {
    case 'no_such_document':
      return targets.folderExists !== null && (!subject.mayNameFile || filesKnown);
    case 'no_such_asset':
      return filesKnown && (!subject.wikiAsset || targets.resolveWikiFile !== null);
    case 'excluded':
      return filesKnown;
    case 'unresolvable':
      return targetKind !== 'file' || targets.fileExists !== null;
    default: {
      const unreachable: never = reason;
      return unreachable;
    }
  }
}

type TargetFolder = Pick<FolderNode, 'path'> & {
  readonly assets?: readonly Pick<FolderAssetNode, 'path' | 'byteLength' | 'state'>[];
};

export interface WriteTargetInventory {
  folderGraph(): readonly TargetFolder[];
  catalogSnapshot?(): readonly Pick<CatalogSnapshotEntry, 'path'>[];
}

export function storeFolderGraphTargets(graph: readonly TargetFolder[]): {
  readonly files: readonly string[];
  readonly folders: readonly string[];
  readonly sizes: ReadonlyMap<string, number>;
} {
  const files: string[] = [];
  const sizes = new Map<string, number>();
  for (const folder of graph)
    for (const asset of folder.assets ?? [])
      if (asset.state === undefined) {
        files.push(asset.path);
        sizes.set(asset.path, asset.byteLength);
      }
  return {
    files,
    folders: graph.map((folder) => folder.path).filter((path) => path !== ''),
    sizes,
  };
}

export function catalogTextDocumentNames(registry: {
  catalogSnapshot?(): readonly Pick<CatalogSnapshotEntry, 'path'>[];
}): readonly DocumentPath[] {
  return (registry.catalogSnapshot?.() ?? [])
    .map((entry) => entry.path)
    .filter((path) => !isSupportedDocFile(path));
}

function registryTargetPaths(registry: WriteTargetInventory) {
  const { files, folders } = storeFolderGraphTargets(registry.folderGraph());
  const documentFiles = (registry.catalogSnapshot?.() ?? []).map((entry) => entry.path);
  return { folders, files: [...files, ...documentFiles] };
}

function registryTargetNamespaces(registry: WriteTargetInventory) {
  const { files, folders } = registryTargetPaths(registry);
  return {
    folders: asTargetNamespace('folder', folders),
    files: asTargetNamespace('file', files),
  };
}

export function registryLinkTargetKeys(registry: WriteTargetInventory): ReadonlySet<string> {
  const { files, folders } = registryTargetPaths(registry);
  return new Set([
    ...folders.map((folder) => `folder\u0000${folder}`),
    ...files.map((file) => `file\u0000${file}`),
  ]);
}

function registryAssetResolvers(registry: WriteTargetInventory) {
  const { files } = storeFolderGraphTargets(registry.folderGraph());
  const basenames = createBasenameIndex();
  for (const file of files) basenames.add(file);
  return { basenames, resolveWikiFile: createWikiAssetResolver(files) };
}

export function registryWriteAdvisoryTargets(registry: WriteTargetInventory): WriteAdvisoryTargets {
  let namespaces: ReturnType<typeof registryTargetNamespaces> | undefined;
  const resolved = () => {
    namespaces ??= registryTargetNamespaces(registry);
    return namespaces;
  };
  let assets: ReturnType<typeof registryAssetResolvers> | undefined;
  const assetResolvers = () => {
    assets ??= registryAssetResolvers(registry);
    return assets;
  };
  return {
    fileExists: (contentRootRelativePath) =>
      resolved().files.resolve(contentRootRelativePath) !== undefined,
    folderExists: (folderPath) => resolved().folders.resolve(folderPath) !== undefined,
    fileExcluded: () => false,
    imagePathExcluded: null,
    resolveWikiFile: (contentRootRelativePath) =>
      assetResolvers().resolveWikiFile(contentRootRelativePath),
    resolveFileByBasename: (basename, sourceDocumentPath) =>
      assetResolvers().basenames.resolveEmbed(basename, sourceDocumentPath) ?? undefined,
  };
}

interface AdmittedNamespaces {
  readonly documents: TargetNamespace<'document'>;
  readonly folders: TargetNamespace<'folder'>;
  tolerant: ((documentPath: string) => string | null) | undefined;
}

const frozenAdmittedNamespaces = new WeakMap<readonly string[], AdmittedNamespaces>();

function admittedNamespaces(admittedDocs: Iterable<string>): AdmittedNamespaces {
  const frozen = Array.isArray(admittedDocs) && Object.isFrozen(admittedDocs);
  const cached = frozen ? frozenAdmittedNamespaces.get(admittedDocs) : undefined;
  if (cached !== undefined) return cached;
  const documents = asTargetNamespace('document', admittedDocs);
  const built: AdmittedNamespaces = {
    documents,
    folders: addDocumentFolders(createTargetNamespace('folder'), documents),
    tolerant: undefined,
  };
  if (frozen) frozenAdmittedNamespaces.set(admittedDocs, built);
  return built;
}

function writeAdvisoryInventory(admittedDocs: Iterable<string>, targets: WriteAdvisoryTargets) {
  const fileExists = targets.fileExists ?? undefined;
  const fileExcluded = targets.fileExcluded ?? undefined;
  const { folderExists, resolveWikiFile, resolveFileByBasename } = targets;
  const namespaces = admittedNamespaces(admittedDocs);
  const { documents, folders } = namespaces;
  const resolveFolder = (folderPath: string): string | undefined =>
    folders.resolve(folderPath) ?? (folderExists?.(folderPath) === true ? folderPath : undefined);
  const inventory: LocalTargetInventory = {
    resolveDocument: (documentPath) => documents.resolve(documentPath),
    resolveFile: (relPath) => (fileExists?.(relPath) ? relPath : undefined),
    resolveFileByBasename,
    ...(fileExcluded ? { isExcludedFile: fileExcluded } : {}),
    ...(resolveWikiFile ? { resolveWikiFile } : {}),
    resolveTolerantDocument: (documentPath) => {
      namespaces.tolerant ??= createTolerantDocumentResolver(documents);
      return namespaces.tolerant(documentPath);
    },
    resolveFolder,
  };
  return {
    documents,
    fileExists,
    fileExcluded,
    hasFolder: (folderPath: string): boolean => resolveFolder(folderPath) !== undefined,
    inventory,
  };
}

function assessmentVerdict(targets: WriteAdvisoryTargets, assessment: LocalTargetAssessment) {
  return (
    assessment.reason !== null &&
    hasVerdict(targets, {
      reason: assessment.reason,
      targetKind: assessment.targetKind,
      wikiAsset: wikiAssetName(assessment.occurrence) !== null,
      mayNameFile: !isWikiForm(assessment.occurrence.sourceForm),
    })
  );
}

export function computeWriteAdvisoryLinks(
  markdown: string,
  sourceDocumentPath: string,
  admittedDocs: Iterable<string>,
  targets: WriteAdvisoryTargets,
): WriteAdvisoryLink[] {
  if (isLinkSourceExcludedDoc(sourceDocumentPath)) return [];
  const { documents, fileExists, fileExcluded, hasFolder, inventory } = writeAdvisoryInventory(
    admittedDocs,
    targets,
  );
  const assessments = assessLocalTargets(markdown, sourceDocumentPath, inventory);
  const inlineLinkHrefs = new Set(
    assessments
      .filter(
        ({ occurrence }) =>
          occurrence.sourceForm === 'markdown-inline' && occurrence.role === 'link',
      )
      .map(({ occurrence }) => occurrence.href),
  );
  const graphLinks = computeBrokenOutboundLinks(
    markdown,
    sourceDocumentPath,
    documents,
    fileExists,
    hasFolder,
    fileExcluded,
  ).filter(
    (link) =>
      link.sourceForm === 'jsx' || link.href.startsWith('[[') || inlineLinkHrefs.has(link.href),
  );
  const graphHrefs = new Set(graphLinks.map((link) => link.href));
  const links: WriteAdvisoryLink[] = graphLinks.filter((link) =>
    hasVerdict(targets, {
      reason: link.reason,
      targetKind: null,
      wikiAsset: false,
      mayNameFile: link.sourceForm !== 'jsx' && !link.href.startsWith('[['),
    }),
  );
  const seenRepairSites = new Set<string>();

  for (const assessment of assessments) {
    let reason = assessment.reason;
    if (
      reason === null &&
      assessment.targetKind === 'file' &&
      assessment.occurrence.role === 'image' &&
      assessment.resolvedTarget !== null &&
      targets.imagePathExcluded?.(assessment.resolvedTarget) === true
    ) {
      reason = 'no_such_asset';
    }
    if (reason === null || !assessmentVerdict(targets, { ...assessment, reason })) continue;
    const { href, role, sourceForm, range, reference } = assessment.occurrence;
    if (role === 'link' && sourceForm === 'markdown-inline' && graphHrefs.has(href)) continue;
    const localTarget = buildLocalTargetEvidence(assessment, reason);
    if (localTarget === null) continue;
    const repairRange = reference?.definition.repairRange ?? range;
    const repairSite = `${repairRange.start}:${repairRange.end}`;
    if (seenRepairSites.has(repairSite)) continue;
    seenRepairSites.add(repairSite);
    links.push({
      href,
      resolvedTo: assessment.resolvedTarget,
      reason,
      localTarget,
    });
  }
  return links;
}
