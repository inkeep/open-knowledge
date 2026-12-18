import { resolve } from 'node:path';
import { isReservedConfigSegment } from '@inkeep/openknowledge-core';
import type {
  CloudConvertBlocker,
  CloudConvertPathSample,
  CloudConvertStaysLocalItem,
  CloudConvertWaiting,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { brainSettingsFile, LOCATOR_VERSION_CEILING } from '@inkeep/openknowledge-core/server';
import {
  getLocalDir,
  lockServesV1BrainFamilies,
  readServerLock,
} from '@inkeep/openknowledge-server';
import { readStoredBrainNames } from '@inkeep/openknowledge-sqlite-storage/db/stored-brain-names';
import {
  bindingWorkspaceId,
  cloudExclusions,
  type DocumentPreflight,
  docMappings,
  keptDocuments,
  liveAssetParents,
  liveDocuments,
  liveFolders,
  type NativeBindingChoice,
  newerSchemaBlockers,
  openBrainDatabaseForReading,
  preflightDocuments,
  unresolvedCustodyRows,
} from './cloud-database.ts';
import { readOwnerLocalIdsForCloud } from './cloud-owner.ts';
import { observePageFiles } from './cloud-page-files.ts';
import {
  blocker,
  brainSettingsStayingLocal,
  type CloudConversionSettings,
  chosenBrainSettings,
  cloudUploadScope,
  countAgentConversations,
  isDocumentLanePath,
  isOversizedPageFile,
  listLegacySkills,
  pageFilesOffTheFileLane,
  pathSample,
  scanFolderForCloud,
  staysLocalItem,
  tooLargeFilesItem,
} from './cloud-scan.ts';
import {
  type HeldFilePaths,
  heldFilePaths,
  moveNameClashes,
  type PageFileObservation,
  type WaitingRow,
  waitingPages,
} from './cloud-waiting.ts';
import { identifyRoot } from './inventory.ts';
import { readBrainLocator } from './locator.ts';
import { brainDatabasePath, folderStateRoot } from './state-root.ts';

export interface CloudConversionCounts {
  readonly documents: number;
  readonly historyEntries: number;
  readonly comments: number;
  readonly attachments: number;
}

export interface CloudConversionInventory {
  readonly projectName: string;
  readonly projectDescription: string;
  readonly kind: 'folder' | 'app-only';
  readonly localProjectId: string;
  readonly counts: CloudConversionCounts;
  readonly privateCommentsFromOthers: number;
  readonly readOnlyPages: CloudConvertPathSample;
  readonly staysLocal: readonly CloudConvertStaysLocalItem[];
  readonly blockers: readonly CloudConvertBlocker[];
  readonly waiting: CloudConvertWaiting;
  readonly settings: CloudConversionSettings;
}

export interface InventoryLocalBrainOptions extends NativeBindingChoice {
  readonly contentDir: string;
  readonly projectDir: string;
  readonly stateRoot?: string;
  readonly ownerLocalIds?: readonly string[];
  readonly maxFileBytes: number;
}

export class NotLocalBrainError extends Error {
  readonly code = 'not-local-brain';
  constructor(folder: string) {
    super(`${folder} is not an imported local brain`);
    this.name = 'NotLocalBrainError';
  }
}

export class LocalBrainHeldByOpenError extends Error {
  readonly code = 'local-brain-held-by-open';
  constructor(folder: string) {
    super(`The first open of ${folder} has not made its import active yet`);
    this.name = 'LocalBrainHeldByOpenError';
  }
}

function storeBackedHostServes(brainDir: string): boolean {
  const lock = readServerLock(getLocalDir(brainDir));
  return lock !== null && lock.draining !== true && lockServesV1BrainFamilies(lock);
}

export async function inventoryLocalBrainForCloud(
  options: InventoryLocalBrainOptions,
): Promise<CloudConversionInventory> {
  const root = await identifyRoot(options.contentDir);
  const brainDir = resolve(options.projectDir);
  const stateRoot = resolve(options.stateRoot ?? folderStateRoot(root.path));
  const locator = await readBrainLocator(root, LOCATOR_VERSION_CEILING);
  if (!locator) {
    if (storeBackedHostServes(brainDir)) throw new LocalBrainHeldByOpenError(root.path);
    throw new NotLocalBrainError(root.path);
  }
  const ownerLocalIds = new Set(
    options.ownerLocalIds ??
      (await readOwnerLocalIdsForCloud({ projectDir: brainDir, contentDir: root.path })).ids,
  );
  const scan = await scanFolderForCloud(root.path, {
    projectDir: brainDir,
    maxFileBytes: options.maxFileBytes,
  });
  const scope = cloudUploadScope(root.path, { projectDir: brainDir });
  const db = await openBrainDatabaseForReading(
    brainDatabasePath(stateRoot, locator.projectId),
    options,
  );
  let database: {
    name: string;
    description: string;
    pages: DocumentPreflight;
    rows: readonly WaitingRow[];
    pageFiles: readonly PageFileObservation[];
    offTheFileLane: {
      readonly nonUtf8: readonly string[];
      readonly unavailable: readonly string[];
    };
    heldFiles: HeldFilePaths;
    schema: string[];
    leftOut: readonly string[];
    ignored: readonly string[];
  };
  try {
    const { brains, brainId } = await readStoredBrainNames(db);
    const described =
      (await db.query('SELECT 1 FROM pragma_table_info(?) WHERE name = ?', [brains, 'description']))
        .rows.length > 0;
    const { rows } = await db.query<{ name: string; description: string }>(
      `SELECT name, ${described ? 'description' : "''"} AS description FROM ${brains} WHERE ${brainId} = ?`,
      [locator.projectId],
    );
    const schema = await newerSchemaBlockers(db);
    const documents = await liveDocuments(db);
    const workspaceId = await bindingWorkspaceId(db, locator.projectId);
    const mapped = await docMappings(db, workspaceId);
    const waitingRows = await unresolvedCustodyRows(db, locator.projectId, documents);
    const heldFiles = heldFilePaths(
      new Set(waitingRows.map((row) => row.docId)),
      mapped,
      documents,
    );
    const offTheFileLane = await pageFilesOffTheFileLane(
      root.path,
      scan.attachments,
      new Set(documents.map((doc) => doc.path)),
    );
    const pageLane = new Set([...offTheFileLane.nonUtf8, ...offTheFileLane.unavailable]);
    const exclusions = cloudExclusions(
      documents,
      await liveFolders(db),
      (path) => scope.admitsDocument(path) && isDocumentLanePath(path, scope),
      {
        kept: scan.attachments
          .map((attachment) => attachment.relPath)
          .filter((relPath) => !pageLane.has(relPath) && !heldFiles.has(relPath)),
        local: [...scan.tooLarge, ...scan.unstorableNames].filter(
          (relPath) => !heldFiles.has(relPath),
        ),
      },
      await liveAssetParents(db),
    );
    const pages = await preflightDocuments(
      db,
      keptDocuments(documents, exclusions),
      ownerLocalIds,
      options.maxFileBytes,
    );
    database = {
      name: rows[0].name,
      description: rows[0].description,
      schema,
      pages,
      rows: waitingRows,
      pageFiles: await observePageFiles(db, root.path, workspaceId, mapped, pages.pages),
      offTheFileLane,
      heldFiles,
      leftOut: exclusions.documentPaths,
      ignored: exclusions.documentPaths.filter(
        (path) => !path.split('/').some(isReservedConfigSegment),
      ),
    };
  } finally {
    db.close();
  }
  const settings = await chosenBrainSettings(brainSettingsFile(brainDir));
  const settingsStayingLocal = await brainSettingsStayingLocal(brainDir);
  const legacySkills = await listLegacySkills(root.path);
  const agentConversations = await countAgentConversations({
    lockDir: getLocalDir(brainDir),
    globalDir: stateRoot,
    contentDir: root.path,
  });
  const { heldFiles } = database;
  const stayPages = new Set([
    ...database.offTheFileLane.nonUtf8,
    ...database.offTheFileLane.unavailable,
  ]);
  const files = scan.attachments.filter(
    (file) => !stayPages.has(file.relPath) && !heldFiles.has(file.relPath),
  );
  const pageFiles = files.filter((file) => isOversizedPageFile(file, scope));
  const unavailable = new Set([
    ...scan.unavailableDocuments,
    ...database.offTheFileLane.unavailable,
  ]);
  const readOnlyPages = database.pages.readOnlyPages.filter(
    (path) => !heldFiles.has(path) && !unavailable.has(path),
  );
  const clashes = moveNameClashes(
    {
      documents: database.pages.pages.map(({ document }) => document.path),
      attachments: [...files.map((attachment) => attachment.relPath), ...readOnlyPages],
    },
    scan.nameCollisions,
  );
  return {
    projectName: database.name,
    projectDescription: database.description,
    kind: 'folder',
    localProjectId: locator.projectId,
    counts: {
      documents: database.pages.stats.documents,
      historyEntries: database.pages.stats.historyEntries,
      comments: database.pages.stats.commentThreads,
      attachments: files.length - pageFiles.length,
    },
    privateCommentsFromOthers: database.pages.stats.privateThreadsFromOthers,
    readOnlyPages: pathSample([...pageFiles.map((file) => file.relPath), ...readOnlyPages].sort()),
    staysLocal: [
      ...tooLargeFilesItem(
        [
          ...scan.tooLarge.filter((relPath) => !heldFiles.has(relPath)),
          ...database.pages.tooLargePages,
        ].sort(),
        options.maxFileBytes,
      ),
      ...staysLocalItem('oversized-history', database.pages.pagesWithOversizedHistory),
      ...staysLocalItem('oversized-comments', database.pages.pagesWithOversizedComments),
      ...staysLocalItem('unstorable-name', scan.unstorableNames),
      ...staysLocalItem('secret-file', scan.secrets),
      ...staysLocalItem('ignored-document', database.ignored),
      ...staysLocalItem('legacy-skill', legacySkills),
      ...staysLocalItem('local-only-setting', settingsStayingLocal),
      ...staysLocalItem('agent-conversations', [], agentConversations),
    ],
    blockers: [
      ...blocker('schema-mismatch', database.schema),
      ...blocker('name-collision', clashes.blocking),
    ],
    waiting: waitingPages({
      rows: database.rows,
      scan: {
        unreadableDocuments: [...scan.unreadableDocuments, ...database.offTheFileLane.nonUtf8],
        unavailableDocuments: [
          ...scan.unavailableDocuments,
          ...database.offTheFileLane.unavailable,
        ],
        unsentNameClashes: clashes.unsent,
      },
      leftOut: database.leftOut,
      pageFiles: database.pageFiles,
    }),
    settings,
  };
}
