import { resolve } from 'node:path';
import { isReservedConfigSegment } from '@inkeep/openknowledge-core';
import type {
  CloudConvertInclude,
  CloudConvertWaiting,
  CloudConvertWaitingCause,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { brainSettingsFile, LOCATOR_VERSION_CEILING } from '@inkeep/openknowledge-core/server';
import type {
  BrainImportBatch,
  BrainImportManifest,
} from '@inkeep/openknowledge-sqlite-storage/brain-import';
import {
  bindingWorkspaceId,
  cloudExclusions,
  docMappings,
  keptDocuments,
  type LiveFolder,
  liveAssetParents,
  liveDocuments,
  liveFolders,
  type NativeBindingChoice,
  openBrainDatabaseForReading,
  planCloudImport,
  type ReplayedDocument,
  unresolvedCustodyRows,
} from './cloud-database.ts';
import { fileMayBeAt, observePageFiles } from './cloud-page-files.ts';
import {
  type CloudConversionSettings,
  type CloudExportAttachment,
  type CloudFolderSyncFile,
  chosenBrainSettings,
  cloudFold,
  cloudUploadScope,
  describeAttachments,
  isDocumentLanePath,
  isOversizedPageFile,
  pageFilesOffTheFileLane,
  scanFolderForCloud,
} from './cloud-scan.ts';
import {
  heldDocumentCause,
  heldFilePaths,
  moveNameClashes,
  type PageFileObservation,
  pageHolds,
  stillWaitingAfterMove,
  type WaitingRow,
  waitingPages,
} from './cloud-waiting.ts';
import { identifyRoot } from './inventory.ts';
import { readBrainLocator } from './locator.ts';
import { openLocalBrainRuntime } from './runtime.ts';
import { brainDatabasePath, folderStateRoot } from './state-root.ts';

export interface ExportLocalBrainOptions extends NativeBindingChoice {
  readonly contentDir: string;
  readonly projectDir: string;
  readonly stateRoot?: string;
  readonly ownerLocalIds: readonly string[];
  readonly include: CloudConvertInclude;
  readonly maxFileBytes: number;
}

export interface CloudExportSeed {
  readonly relPath: string;
  readonly documentPath: string;
  readonly docId: string;
  readonly replicaUpdate: Uint8Array;
  readonly baseBytes: Uint8Array;
  readonly hold?: CloudConvertWaitingCause;
  readonly deletedOnDisk?: boolean;
}

export interface CloudExportLink {
  readonly relPath: string;
  readonly target: string;
}

export interface CloudExportStranded {
  readonly relPath: string;
  readonly hold: CloudConvertWaitingCause;
}

export interface CloudConversionExport {
  readonly localProjectId: string;
  readonly manifest: BrainImportManifest;
  readonly batches: readonly BrainImportBatch[];
  readonly attachments: readonly CloudExportAttachment[];
  readonly folderSyncFiles: readonly CloudFolderSyncFile[];
  readonly localOnlyAttachments: readonly string[];
  readonly keptAttachments: readonly string[];
  readonly seeds: readonly CloudExportSeed[];
  readonly stranded: readonly CloudExportStranded[];
  readonly links: readonly CloudExportLink[];
  readonly settings: CloudConversionSettings;
  readonly waiting: CloudConvertWaiting;
}

function exportedLinks(
  batches: readonly BrainImportBatch[],
  folders: readonly LiveFolder[],
): CloudExportLink[] {
  const folderPaths = new Map(folders.map((folder) => [folder.folderId, folder.path]));
  return batches
    .filter((batch) => batch.table === 'symlinks')
    .flatMap((batch) => batch.rows)
    .map((row) => {
      const parent = typeof row.parent_folder_id === 'string' ? row.parent_folder_id : null;
      const name = String(row.name);
      return {
        relPath: parent === null ? name : `${folderPaths.get(parent)}/${name}`,
        target: String(row.target),
      };
    })
    .sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
}

function seedsFor(
  pages: readonly ReplayedDocument[],
  pageFiles: readonly PageFileObservation[],
  holds: ReadonlyMap<string, CloudConvertWaitingCause>,
): CloudExportSeed[] {
  const encoder = new TextEncoder();
  const files = new Map(pageFiles.map((file) => [file.docId, file]));
  const seeds: CloudExportSeed[] = [];
  for (const { document: doc, update, source } of pages) {
    const file = files.get(doc.docId);
    if (file === undefined) continue;
    const seed = {
      relPath: file.path,
      documentPath: doc.path,
      docId: doc.docId,
      replicaUpdate: update,
    };
    const hold = holds.get(doc.docId);
    if (hold !== undefined)
      seeds.push({
        ...seed,
        baseBytes: encoder.encode(source),
        hold,
        ...(file.onDisk.kind === 'missing' ? { deletedOnDisk: true } : {}),
      });
    else if (file.onDisk.kind === 'file') {
      const pageIsNewer = file.onDisk.text !== source && file.onDisk.holdsSyncedBytes;
      seeds.push({ ...seed, baseBytes: pageIsNewer ? file.onDisk.bytes : encoder.encode(source) });
    }
  }
  return seeds.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
}

async function documentsHeldBeforeTheMove(
  options: ExportLocalBrainOptions,
): Promise<ReadonlySet<string>> {
  const root = await identifyRoot(options.contentDir);
  const locator = await readBrainLocator(root, LOCATOR_VERSION_CEILING);
  if (locator === null) return new Set();
  const db = await openBrainDatabaseForReading(
    brainDatabasePath(resolve(options.stateRoot ?? folderStateRoot(root.path)), locator.projectId),
    options,
  );
  try {
    const rows = await unresolvedCustodyRows(db, locator.projectId, await liveDocuments(db));
    return new Set(rows.map((row) => row.docId));
  } finally {
    db.close();
  }
}

async function strandedFiles(
  folder: string,
  held: ReadonlySet<string>,
  mapped: ReadonlyMap<string, string>,
  pageFiles: readonly PageFileObservation[],
  leftOut: ReadonlySet<string>,
  rows: readonly WaitingRow[],
  pageAt: ReadonlyMap<string, string>,
): Promise<CloudExportStranded[]> {
  const observedAt = new Map(pageFiles.map((file) => [file.docId, file]));
  const pagePaths = new Set(pageFiles.map((file) => file.path));
  const stranded: CloudExportStranded[] = [];
  for (const docId of held) {
    const relPath = mapped.get(docId);
    const pageHold = heldDocumentCause(rows, docId);
    if (relPath === undefined || pageHold === null) continue;
    const hold =
      pageAt.get(docId)?.normalize('NFC') === relPath.normalize('NFC')
        ? pageHold
        : 'left-at-old-name';
    const observed = observedAt.get(docId);
    if (
      observed !== undefined &&
      cloudFold(observed.path) === cloudFold(relPath) &&
      (observed.mapped || observed.onDisk.kind !== 'missing')
    )
      continue;
    if (pagePaths.has(relPath) || leftOut.has(relPath)) continue;
    if (await fileMayBeAt(folder, relPath)) stranded.push({ relPath, hold });
  }
  return stranded.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
}

export async function exportLocalBrainForCloud(
  options: ExportLocalBrainOptions,
): Promise<CloudConversionExport> {
  const brainDir = resolve(options.projectDir);
  const failures: unknown[] = [];
  const held = await documentsHeldBeforeTheMove(options);
  const runtime = await openLocalBrainRuntime({
    folder: options.contentDir,
    projectDir: brainDir,
    ...(options.stateRoot !== undefined ? { stateRoot: options.stateRoot } : {}),
    ...(options.nativeBinding !== undefined ? { nativeBinding: options.nativeBinding } : {}),
    ...(options.nativeBindingRoot !== undefined
      ? { nativeBindingRoot: options.nativeBindingRoot }
      : {}),
    allowConverting: true,
    holdDocument: (docId) => held.has(docId),
    holdUnreadableDocuments: true,
    resident: async () => undefined,
    invalidateResident: async () => undefined,
    onError: (error) => failures.push(error),
  });
  try {
    const uploadScope = cloudUploadScope(runtime.project.folder, { projectDir: brainDir });
    const tolerate = (path: string): boolean => {
      const segments = path.split('/');
      if (segments.some(isReservedConfigSegment)) return true;
      if (
        segments.some((_, index) =>
          uploadScope.isDirExcluded(segments.slice(0, index + 1).join('/')),
        )
      )
        return true;
      return (
        /\.mdx?$/i.test(path) &&
        (!uploadScope.admitsDocument(path) || uploadScope.route(path).route === 'file')
      );
    };
    return await runtime.files.withSettlePass(
      async (pass): Promise<CloudConversionExport> => {
        if (failures.length > 0) throw failures[0];
        const db = runtime.project.db;
        const folder = runtime.project.folder;
        const scope = cloudUploadScope(folder, { projectDir: brainDir });
        const scan = await scanFolderForCloud(folder, {
          projectDir: brainDir,
          maxFileBytes: options.maxFileBytes,
        });
        const allDocuments = await liveDocuments(db);
        const folders = await liveFolders(db);
        const workspaceId = await bindingWorkspaceId(db, runtime.project.bindingId);
        const mapped = await docMappings(db, workspaceId);
        const heldFiles = heldFilePaths(held, mapped, allDocuments);
        const offTheFileLane = await pageFilesOffTheFileLane(
          folder,
          scan.attachments,
          new Set(allDocuments.map((doc) => doc.path)),
        );
        const pageLane = new Set([...offTheFileLane.nonUtf8, ...offTheFileLane.unavailable]);
        const files = scan.attachments.filter(
          (attachment) => !pageLane.has(attachment.relPath) && !heldFiles.has(attachment.relPath),
        );
        const movingFiles = files.filter(
          (attachment) => options.include.attachments || isOversizedPageFile(attachment, scope),
        );
        const keptAttachments = files
          .filter((attachment) => !movingFiles.includes(attachment))
          .map((attachment) => attachment.relPath);
        const localOnlyAttachments = [...scan.tooLarge, ...scan.unstorableNames]
          .filter((relPath) => !heldFiles.has(relPath))
          .sort();
        const exclusions = cloudExclusions(
          allDocuments,
          folders,
          (path) => scope.admitsDocument(path) && isDocumentLanePath(path, scope),
          {
            kept: movingFiles.map((attachment) => attachment.relPath),
            local: [...localOnlyAttachments, ...keptAttachments],
          },
          await liveAssetParents(db),
        );
        const plan = await planCloudImport(db, {
          documents: keptDocuments(allDocuments, exclusions),
          exclusions,
          ownerLocalIds: options.ownerLocalIds,
          include: options.include,
        });
        const unavailable = new Set([...scan.unavailableDocuments, ...offTheFileLane.unavailable]);
        const sentReadOnlyPages = plan.readOnlyPages
          .filter(
            ({ document, sourceBytes }) =>
              !held.has(document.docId) &&
              !unavailable.has(document.path) &&
              sourceBytes <= options.maxFileBytes,
          )
          .map(({ document }) => document.path);
        const pagePaths = new Map(allDocuments.map((doc) => [doc.docId, doc.path]));
        const pageFiles = await observePageFiles(db, folder, workspaceId, mapped, plan.pages);
        const rows = await unresolvedCustodyRows(db, runtime.project.bindingId, allDocuments);
        const clashes = moveNameClashes(
          {
            documents: plan.pages.map(({ document }) => document.path),
            attachments: [
              ...movingFiles.map((attachment) => attachment.relPath),
              ...sentReadOnlyPages,
            ],
          },
          scan.nameCollisions,
        );
        const waiting = waitingPages({
          rows,
          scan: {
            unreadableDocuments: [...scan.unreadableDocuments, ...offTheFileLane.nonUtf8],
            unavailableDocuments: [...scan.unavailableDocuments, ...offTheFileLane.unavailable],
            unsentNameClashes: clashes.unsent,
          },
          leftOut: exclusions.documentPaths,
          settled: {
            pass,
            pathOf: (docId) => pagePaths.get(docId) ?? mapped.get(docId) ?? docId,
            tolerate,
          },
          pageFiles,
        });
        const holds = pageHolds(waiting, pageFiles, rows);
        const seeds = seedsFor(plan.pages, pageFiles, holds);
        const described = await describeAttachments(
          folder,
          [...movingFiles, ...sentReadOnlyPages.map((relPath) => ({ relPath }))].sort((a, b) =>
            a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0,
          ),
          { projectDir: brainDir },
        );
        const settings = options.include.settings
          ? await chosenBrainSettings(brainSettingsFile(brainDir))
          : {};
        return {
          localProjectId: runtime.project.projectId,
          manifest: plan.manifest,
          batches: plan.batches,
          attachments: described.imported,
          folderSyncFiles: described.folderSync,
          localOnlyAttachments,
          keptAttachments,
          seeds,
          stranded: await strandedFiles(
            folder,
            held,
            mapped,
            pageFiles,
            new Set(exclusions.documentPaths),
            rows,
            pagePaths,
          ),
          links: exportedLinks(plan.batches, folders),
          settings,
          waiting: stillWaitingAfterMove(
            waiting,
            new Map(
              seeds.flatMap((seed) =>
                seed.hold === undefined ? [] : [[seed.relPath, seed.hold] as const],
              ),
            ),
          ),
        };
      },
      { tolerate, action: 'Moving this brain to the cloud' },
    );
  } finally {
    await runtime.close();
  }
}
