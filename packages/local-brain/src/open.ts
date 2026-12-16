import { randomUUID } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { type BrainOpenRefusalCode, isBrainOpenRefusedError } from '@inkeep/openknowledge-core';
import {
  EPHEMERAL_BRAIN_DIR_PREFIX,
  LOCAL_BRAIN_OPEN_ERROR_CODES,
} from '@inkeep/openknowledge-core/brain-discovery';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import {
  LOCATOR_VERSION_CEILING,
  type LocatorVersionCeiling,
} from '@inkeep/openknowledge-core/server';
import { FolderLock, syncCustodyMappingFolds } from '@inkeep/openknowledge-daemon';
import { publishFile, syncFileAndParents } from '@inkeep/openknowledge-native-config';
import {
  type ContentFilter,
  type FolderSyncHold,
  FolderSyncPausedError,
  getLogger,
  type LiveContentFilter,
  type LocalBrainDetails,
  type LocalBrainDetailsChange,
  tracedFlush,
  tracedMkdir,
  tracedMkdtemp,
  tracedRename,
} from '@inkeep/openknowledge-server';
import { isCorruptDatabase } from '@inkeep/openknowledge-sqlite-storage/db/errors';
import {
  applyLocalBrainMigrations as applyLocalProjectMigrations,
  assertBrainIntact,
  checkpointForRebuild,
} from '@inkeep/openknowledge-sqlite-storage/db/migrate';
import { resolveCurrentNativeBinding } from '@inkeep/openknowledge-sqlite-storage/db/native-binding';
import {
  type NodeBrainDb as NodeProjectDb,
  openNodeSqliteDb,
} from '@inkeep/openknowledge-sqlite-storage/db/open';
import { raiseWalCheckpointSize } from '@inkeep/openknowledge-sqlite-storage/db/wal-checkpoints';
import {
  inspectLocalRebuild,
  inspectLocalStore,
} from '@inkeep/openknowledge-sqlite-storage/local-store-inspector';
import {
  assertSnapshotUnchanged,
  type BackupSource,
  BrainDatabaseDamagedError,
  discardUnfinishedRebuild,
  preserveBrain,
  RebuildDeferredError,
  rebuildNotice,
  rebuildRefusal,
  rebuildScratch,
  recordRebuild,
  removeRebuildLeftover,
  verifiedRound,
} from './brain-backup.ts';
import { compareBrainDirectories, readBrainDirectoryIdentity } from './brain-directory-identity.ts';
import { createBrainContentFilter } from './brain-file-admission.ts';
import {
  type ConvergeOptions,
  type ConvergeTarget,
  convergeFolder,
  convergeTarget,
  recordEarlierBrains,
  recordedConvergedBrain,
  recordedEarlierDatabases,
  restoreConvergedBrain,
} from './converge.ts';
import { assertBrainNotConverted } from './conversion.ts';
import { diskIntakeWriter } from './disk-intake-writer.ts';
import { earlierBrainRefusal } from './earlier-brain.ts';
import {
  type OwnedBrain,
  recordFailedImport,
  retireFailedImports,
  retireSupersededImports,
} from './failed-imports.ts';
import { activeBinding, type FolderDatabase, findFolderDatabases } from './folder-databases.ts';
import {
  branchLockStore,
  folderBranchCheck,
  type GitFenceObservation,
  GitTransitionDuringPass,
  LocalGitFence,
} from './git-fence.ts';
import {
  acquireBrainOwnership,
  ImportCheckError,
  type ImportedPageIdentity,
  LocalBrainImport,
  type LocalImportOptions,
  type LocalImportProgressListener,
} from './import.ts';
import { hasExternalLocator } from './imported-folder-check.ts';
import {
  assertRootIdentity,
  countImportedDocs,
  InventoryChangedError,
  identifyRoot,
  type RootIdentity,
  type UnchangedLocalFile,
} from './inventory.ts';
import {
  adoptBrainLocatorName,
  adoptEarlierBrainLocator,
  type BrainLocator,
  readBrainLocator,
  retireBrainLocator,
  UnrecognisedBrainIdError,
} from './locator.ts';
import { importMappingPath, readImportMapping, writeImportMapping } from './mapping.ts';
import {
  BRAIN_DATABASE_FILE,
  brainDatabasePath,
  deletedBrainRecordPath,
  folderStateRoot,
  isRegularFile,
} from './state-root.ts';
import { refreshBrainSummary } from './write-brain-summary.ts';

interface OpenLocalBrainBaseOptions {
  readonly initialName?: string;
  readonly folder: string;
  readonly stateRoot?: string;
  readonly nativeBinding?: string;
  readonly nativeBindingRoot?: string;
  readonly reimportMissingDatabase?: boolean;
  readonly onImportStart?: (brainId: string, stateDirectory: string) => void;
  readonly onImportProgress?: LocalImportProgressListener;
  readonly derivedSynchronous?: 'normal';
  readonly allowConverting?: boolean;
  readonly converge?: ConvergeOptions;
  readonly singleDocRelPath?: string;
  readonly metadataRoot?: string;
  readonly checkFirstImportLater?: true;
  readonly loadPrincipal?: () => Promise<{ readonly id: string }>;
}

export type OpenLocalBrainOptions = OpenLocalBrainBaseOptions &
  (
    | { readonly projectDir: string; readonly filter?: undefined }
    | { readonly filter: ContentFilter; readonly projectDir?: string }
  );

export class BrainDatabaseMissingError extends Error {
  readonly code = LOCAL_BRAIN_OPEN_ERROR_CODES.databaseMissing;
  readonly folder: string;
  readonly projectId: string;
  readonly databasePath: string;

  constructor(folder: string, brainId: string, databasePath: string) {
    super(
      `The OpenKnowledge database for ${folder} is not on this computer (expected ${databasePath})`,
    );
    this.name = 'BrainDatabaseMissingError';
    this.folder = folder;
    this.projectId = brainId;
    this.databasePath = databasePath;
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }
}

type WalkSnapshot = Pick<
  ContentFilter,
  'isExcluded' | 'isDirExcluded' | 'isPathIgnored' | 'isSkillFolderFile'
> &
  Pick<LiveContentFilter, 'isSkillFolderFileAsync'>;

interface IntakeFilter {
  createWalkSnapshot(): WalkSnapshot;
  isExcluded(relativePath: string): boolean;
  isDirExcluded(relativePath: string): boolean;
  isSkillFolderFile(relativePath: string): boolean;
  isSkillFolderFileAsync(relativePath: string): Promise<boolean>;
  isPathIgnored(relativePath: string): boolean;
  refresh(): void;
  isUnderSkillRoot(relativePath: string): boolean;
}

interface LocalFirstImportCheck {
  takeImportedPages(): ReadonlyMap<string, ImportedPageIdentity>;
  finish(
    onProgress?: LocalImportProgressListener,
    signal?: AbortSignal,
  ): Promise<readonly UnchangedLocalFile[]>;
}

export interface OpenLocalBrain {
  readonly db: NodeProjectDb;
  readonly projectId: string;
  readonly bindingId: string;
  readonly generation: string;
  readonly folder: string;
  readonly stateDirectory: string;
  readonly filter: ContentFilter;
  readonly intakeFilter: IntakeFilter;
  readonly rebuildBackup?: string;
  readonly rebuiltOnThisOpen?: true;
  readonly setAsideDatabase?: string;
  readonly setAsideOnThisOpen?: true;
  readonly earlierBrainDatabases?: readonly string[];
  readonly earlierBrainsOnThisOpen?: true;
  readonly importedUnchanged?: readonly UnchangedLocalFile[];
  readonly firstImportCheck?: LocalFirstImportCheck;
  readDetails(): Promise<LocalBrainDetails>;
  updateDetails(change: LocalBrainDetailsChange): Promise<LocalBrainDetails>;
  onContentExclusionChange(listener: () => void): () => void;
  close(): void;
}

const IMPORT_CAPTURE_ATTEMPTS = 3;

function progressAfterEarlierReads(
  onProgress: LocalImportProgressListener,
  attempt: number,
  storedBefore: number,
  onStored: (stored: number) => void,
): LocalImportProgressListener {
  return (progress) => {
    if (progress.phase === 'scanning' && attempt > 1) return;
    if (progress.phase !== 'importing') {
      onProgress(progress);
      return;
    }
    onStored(progress.done);
    const done = storedBefore + progress.done;
    onProgress({ phase: 'importing', done, total: Math.max(progress.total, done) });
  };
}

const IMPORT_ACTION = 'Importing this folder';

interface ImportFence {
  readonly fence: LocalGitFence;
  readonly observed: GitFenceObservation;
}

export class FirstImportRefusedError extends FolderSyncPausedError {
  readonly code = 'folder-sync-paused' satisfies BrainOpenRefusalCode;

  constructor(hold: FolderSyncHold) {
    super(IMPORT_ACTION, hold);
    const { lockedBranch, checkedOutBranch, kind } = hold.pause;
    this.name = 'FirstImportRefusedError';
    this.message =
      kind === 'mismatch' && lockedBranch !== null && checkedOutBranch !== null
        ? `${IMPORT_ACTION} isn't available while the folder is on ${checkedOutBranch}; check out ${lockedBranch} to import it.`
        : `${IMPORT_ACTION} isn't available while folder sync is paused: ${hold.description}.`;
  }
}

async function settledImportLook(fence: LocalGitFence): Promise<GitFenceObservation> {
  const hold = await folderBranchCheck(fence).settled();
  if (hold !== undefined) throw new FirstImportRefusedError(hold);
  const observed = fence.observe();
  if (observed.kind === 'busy') throw new GitTransitionDuringPass();
  return observed;
}

function lookKey(observed: GitFenceObservation): string {
  return observed.kind === 'steady' ? `steady:${observed.key}` : observed.kind;
}

async function admitImport(
  folder: string,
  db: NodeProjectDb,
  bindingId: string,
): Promise<ImportFence> {
  const store = branchLockStore((body) => db.transaction(body), bindingId);
  let admitted = false;
  const fence = new LocalGitFence(folder, {
    store: {
      load: () => store.load(),
      save: async (serialized) => {
        if (admitted) await store.save(serialized);
      },
    },
  });
  await fence.load();
  const observed = await settledImportLook(fence);
  await fence.persisted();
  admitted = true;
  try {
    await store.save(JSON.stringify(fence.currentLock()));
  } catch (cause) {
    throw new Error('The branch lock could not be saved', { cause });
  }
  return { fence, observed };
}

async function assertImportStayedOnBranch({ fence, observed }: ImportFence): Promise<void> {
  if (lookKey(await settledImportLook(fence)) !== lookKey(observed))
    throw new GitTransitionDuringPass();
}

async function stageThroughChanges(
  staging: LocalBrainImport,
  onProgress: LocalImportProgressListener | undefined,
  brainId: string,
): Promise<void> {
  let storedBefore = 0;
  let storedThisRead = 0;
  for (let attempt = 1; ; attempt++) {
    storedThisRead = 0;
    try {
      await staging.stage(
        onProgress &&
          progressAfterEarlierReads(onProgress, attempt, storedBefore, (stored) => {
            storedThisRead = stored;
          }),
      );
      return;
    } catch (error) {
      if (!(error instanceof InventoryChangedError) || attempt >= IMPORT_CAPTURE_ATTEMPTS)
        throw error;
      storedBefore += storedThisRead;
      getLogger('local-brain').info(
        { err: error, projectId: brainId, attempt, attempts: IMPORT_CAPTURE_ATTEMPTS },
        'A file changed while the import read the folder, so it reads the folder again and stores only the pages it has not stored as they are now',
      );
    }
  }
}

async function rememberEarlierBrains(
  convergence: ConvergeTarget,
  location: BrainLocator,
  scanned: readonly FolderDatabase[],
): Promise<void> {
  try {
    await recordEarlierBrains(
      convergence,
      location,
      scanned.map((database) => database.projectId),
    );
  } catch (error) {
    getLogger('local-brain').warn(
      { err: error, outcome: 'earlier-projects-not-recorded' },
      'Could not record the earlier projects of this folder; later opens may not show the notice',
    );
  }
}

async function rememberedEarlierBrains(
  convergence: ConvergeTarget,
  location: BrainLocator,
): Promise<readonly string[]> {
  const recorded = recordedConvergedBrain(convergence);
  return recorded === undefined
    ? []
    : await recordedEarlierDatabases(convergence, recorded, location);
}

function earlierBrainDatabases(
  convergence: ConvergeTarget,
  current: string,
  setAside: string | undefined,
  retiring: ReadonlySet<string>,
  nativeBinding: string | undefined,
): readonly FolderDatabase[] {
  try {
    const { found, uninspectable } = findFolderDatabases({
      stateRoot: convergence.stateRoot,
      boundTo: (rootPath) => rootPath === convergence.root.path,
      states: ['active', 'paused'],
      skip: new Set([current, ...retiring]),
      ...(nativeBinding === undefined ? {} : { nativeBinding }),
    });
    for (const database of uninspectable)
      getLogger('local-brain').warn(
        {
          outcome: 'earlier-project-uninspectable',
          databasePath: database.databasePath,
          reason: database.reason,
          detail: database.detail,
        },
        'Could not read a database while looking for earlier projects of this folder; it is not listed',
      );
    return found.filter((database) => database.databasePath !== setAside);
  } catch (error) {
    getLogger('local-brain').warn(
      { err: error, outcome: 'earlier-projects-not-listed' },
      'Could not look for earlier projects of this folder; no notice is shown',
    );
    return [];
  }
}

function intakeFilterFor(
  filter: ContentFilter,
  walkSnapshot: () => WalkSnapshot,
  isSkillFolderFileAsync: (relativePath: string) => Promise<boolean>,
  exclusionChanged: () => void,
): IntakeFilter {
  return {
    createWalkSnapshot: walkSnapshot,
    isExcluded: (relativePath) => filter.isExcluded(relativePath),
    isDirExcluded: (relativePath) => filter.isDirExcluded(relativePath),
    isSkillFolderFile: (relativePath) => filter.isSkillFolderFile(relativePath),
    isSkillFolderFileAsync,
    isPathIgnored: (relativePath) => filter.isPathIgnored(relativePath),
    refresh: () => {
      const before = filter.inPlaceSkillDirsFingerprint();
      filter.refreshInPlaceSkillDirs();
      if (filter.inPlaceSkillDirsFingerprint() !== before) exclusionChanged();
    },
    isUnderSkillRoot: (relativePath) => filter.isUnderSkillRoot(relativePath),
  };
}

async function retireReplacedLocator(
  root: RootIdentity,
  stateRoot: string,
  nativeBinding: string | undefined,
  ceiling: LocatorVersionCeiling,
  acquire: (locator: BrainLocator) => FolderLock,
): Promise<void> {
  if (root.metadataRoot !== undefined || !hasExternalLocator(root.path)) return;
  const locator = await readBrainLocator(root, ceiling);
  if (!locator) return;
  const database = brainDatabasePath(stateRoot, locator.projectId);
  if (activeBinding(database, locator.projectId, nativeBinding, root).state !== 'replaced') return;
  const lock = acquire(locator);
  try {
    await retireBrainLocator(root, locator, ceiling);
  } finally {
    lock.release();
  }
}

async function brainLocation(
  root: RootIdentity,
  stateRoot: string,
  nativeBinding: string | undefined,
  reimportMissingDatabase: boolean,
  ceiling: LocatorVersionCeiling,
  requestedFormatVersion: 1 | 3,
  removedFailedImportId: string | undefined,
  own: (locator: BrainLocator) => FolderLock,
): Promise<BrainLocator> {
  const locator = await readBrainLocator(root, ceiling);
  if (locator) {
    const databasePath = brainDatabasePath(stateRoot, locator.projectId);
    if (await pathExists(databasePath)) return locator;
    if (
      !reimportMissingDatabase &&
      !isRegularFile(deletedBrainRecordPath(stateRoot, locator.projectId))
    )
      throw new BrainDatabaseMissingError(root.path, locator.projectId, databasePath);
    await retireBrainLocator(root, locator, ceiling);
  }
  const path = importMappingPath(stateRoot, root);
  const existing = await readImportMapping(path, ceiling);
  const reusable = async (mapping: BrainLocator) => {
    const database = brainDatabasePath(stateRoot, mapping.projectId);
    return (
      (await pathExists(database)) &&
      activeBinding(database, mapping.projectId, nativeBinding, root).state !== 'replaced'
    );
  };
  if (existing && (await reusable(existing))) return existing;
  const converged =
    requestedFormatVersion === 3 || locator?.formatVersion === 3 || existing?.formatVersion === 3;
  const proposed: BrainLocator = {
    formatVersion: converged ? 3 : 1,
    projectId: removedFailedImportId ?? generateResourceId('brain'),
    generation: randomUUID(),
  };
  own(proposed);
  const databasePath = brainDatabasePath(stateRoot, proposed.projectId);
  await tracedMkdir(dirname(databasePath), { recursive: true, mode: 0o700 });
  const initial = openNodeSqliteDb(databasePath, { nativeBinding });
  try {
    await applyLocalProjectMigrations(initial);
  } finally {
    initial.close();
  }
  await tracedFlush(databasePath, async () => {
    syncFileAndParents(databasePath);
  });
  return writeImportMapping(path, proposed, {
    replace: existing !== null,
    ceiling,
    adopt: reusable,
  });
}

export async function openLocalBrain(options: OpenLocalBrainOptions): Promise<OpenLocalBrain> {
  if (options.nativeBinding && options.nativeBindingRoot)
    throw new Error('Choose one native binding source');
  const nativeBinding = options.nativeBindingRoot
    ? resolveCurrentNativeBinding(options.nativeBindingRoot)
    : options.nativeBinding;
  const root = await identifyRoot(options.folder, options.metadataRoot);
  const stateRoot = resolve(options.stateRoot ?? folderStateRoot(root.path));
  const ceiling = LOCATOR_VERSION_CEILING;
  const convergence =
    options.converge === undefined ? undefined : convergeTarget(options.converge, root, stateRoot);
  assertBrainNotConverted(root.metadataRoot ?? root.path, {
    stateRoot,
    versionCeiling: ceiling,
    ...(options.allowConverting === true ? { allowConverting: true } : {}),
  });
  const ownership = FolderLock.acquire({ folder: root.path, stateDir: stateRoot });
  let owned: OwnedBrain | undefined;
  const acquire = (locator: BrainLocator) => acquireBrainOwnership(root, stateRoot, locator);
  const own = (locator: BrainLocator) => {
    if (owned?.projectId !== locator.projectId) {
      owned?.lock.release();
      owned = undefined;
      owned = { projectId: locator.projectId, lock: acquire(locator) };
    }
    return owned.lock;
  };
  let db: NodeProjectDb | undefined;
  let importer: LocalBrainImport | undefined;
  try {
    await retireReplacedLocator(root, stateRoot, nativeBinding, ceiling, acquire);
    await adoptEarlierBrainLocator(root, ceiling);
    const recorded = convergence ? recordedConvergedBrain(convergence) : undefined;
    const setAside = convergence
      ? await restoreConvergedBrain(convergence, nativeBinding)
      : undefined;
    const mappingPath = importMappingPath(stateRoot, root);
    const retirement = await retireFailedImports(stateRoot, mappingPath, ceiling, acquire);
    owned = retirement.reusable;
    const retiring = retirement.kept;
    await adoptBrainLocatorName(root);
    if (!(await readBrainLocator(root, ceiling)))
      await retireSupersededImports(stateRoot, root, ceiling, nativeBinding);
    const location = await brainLocation(
      root,
      stateRoot,
      nativeBinding,
      options.reimportMissingDatabase === true,
      ceiling,
      convergence ? 3 : 1,
      retirement.reusable?.projectId,
      own,
    );
    const brainOwnership = own(location);
    if (convergence) await convergeFolder(convergence, location);
    const databasePath = brainDatabasePath(stateRoot, location.projectId);
    const stat = await lstat(databasePath);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)
      throw new Error('Project database is unsafe');
    let filter: ContentFilter;
    let walkSnapshot: () => WalkSnapshot;
    let isSkillFolderFileAsync: (relativePath: string) => Promise<boolean>;
    if (options.filter === undefined) {
      const live = await createBrainContentFilter({
        projectDir: options.projectDir,
        contentDir: root.path,
        ...(options.singleDocRelPath === undefined
          ? {}
          : { singleDocRelPath: options.singleDocRelPath }),
      });
      filter = live;
      walkSnapshot = () => live.createDiscoverySnapshot();
      isSkillFolderFileAsync = (relativePath) => live.isSkillFolderFileAsync(relativePath);
    } else {
      const fixed = options.filter;
      filter = fixed;
      const view: WalkSnapshot = {
        isExcluded: (relativePath, opts) => fixed.isExcluded(relativePath, opts),
        isDirExcluded: (relativePath, opts) => fixed.isDirExcluded(relativePath, opts),
        isPathIgnored: (relativePath, opts) => fixed.isPathIgnored(relativePath, opts),
        isSkillFolderFile: (relativePath) => fixed.isSkillFolderFile(relativePath),
        isSkillFolderFileAsync: async (relativePath) => fixed.isSkillFolderFile(relativePath),
      };
      walkSnapshot = () => view;
      isSkillFolderFileAsync = view.isSkillFolderFileAsync;
    }
    const exclusionListeners = new Set<() => void>();
    const intakeFilter = intakeFilterFor(filter, walkSnapshot, isSkillFolderFileAsync, () => {
      for (const listener of exclusionListeners) listener();
    });
    const principal = await options.loadPrincipal?.().catch(() => undefined);
    const intake = {
      initialName: options.initialName,
      folder: root.path,
      stateDir: stateRoot,
      projectId: location.projectId,
      bindingId: location.projectId,
      generation: location.generation,
      filter: intakeFilter,
      assetFilter: {
        isExcluded: (relativePath, opts) => filter.isExcluded(relativePath, opts),
        isPathIgnored: (relativePath, opts) => filter.isPathIgnored(relativePath, opts),
        isDirExcluded: (relativePath, opts) => filter.isDirExcluded(relativePath, opts),
        isSkillFolderFile: (relativePath) => filter.isSkillFolderFile(relativePath),
        isSkillFolderFileAsync,
        createWalkSnapshot: walkSnapshot,
      },
      versionCeiling: ceiling,
      locatorFormatVersion: convergence || location.formatVersion === 3 ? 3 : 1,
      ...(root.metadataRoot === undefined ? {} : { metadataRoot: root.metadataRoot }),
      ...(principal === undefined
        ? {}
        : { writer: diskIntakeWriter(principal.id, location.projectId) }),
    } satisfies Omit<LocalImportOptions, 'db'>;
    const active = await readBrainLocator(root, ceiling);
    const source = { stateRoot, databasePath, sourceFolder: root.path, location };
    let rebuiltOnThisOpen = false;
    if (active && !active.conversion) {
      await refusingRebuild(location.projectId, async () => {
        const decision = inspectLocalRebuild(databasePath, nativeBinding);
        if (decision?.reason === 'corruption')
          await refuseCorruptBrain(source, options, decision.cause, decision.schemaVersion);
        if (decision?.reason !== 'migration-squash') return;
        await rebuildLocalBrain({
          root,
          location,
          databasePath,
          intake,
          nativeBinding,
          decision,
          options,
        });
        rebuiltOnThisOpen = true;
      });
    }
    try {
      db = openNodeSqliteDb(databasePath, {
        fileMustExist: true,
        nativeBinding,
        ...(options.derivedSynchronous === undefined
          ? {}
          : { derivedSynchronous: options.derivedSynchronous }),
      });
      await applyLocalProjectMigrations(db);
      await db.transaction((tx) => syncCustodyMappingFolds(tx));
    } catch (error) {
      if (active && isCorruptDatabase(error)) {
        const schema = await db
          ?.query<{ version: number }>(
            'SELECT created_at AS version FROM __drizzle_migrations ORDER BY created_at DESC LIMIT 1',
          )
          .catch(() => undefined);
        await refusingRebuild(location.projectId, () =>
          refuseCorruptBrain(source, options, error, schema?.rows[0]?.version),
        );
      }
      throw error;
    }
    const rebuildBackup = await rebuildNotice(db, stateRoot, location.projectId);
    importer = await LocalBrainImport.open({
      ...intake,
      db,
      ownership,
      projectOwnership: brainOwnership,
    });
    let imported = false;
    let importedUnchanged: readonly UnchangedLocalFile[] = [];
    let checkLater: LocalFirstImportCheck['finish'] | undefined;
    let importedPages: ReadonlyMap<string, ImportedPageIdentity> = new Map();
    if (!active) {
      const staging = importer;
      const importFence = await admitImport(root.path, db, location.projectId);
      const restoreCheckpoints = await raiseWalCheckpointSize(db, {
        phase: 'import',
        databasePath,
      });
      options.onImportStart?.(location.projectId, dirname(databasePath));
      await stageThroughChanges(staging, options.onImportProgress, location.projectId);
      await assertImportStayedOnBranch(importFence);
      importedPages = staging.takeImportedPages();
      const checkAndActivate: LocalFirstImportCheck['finish'] = async (onProgress, signal) => {
        try {
          await staging.verify(onProgress, signal);
        } catch (error) {
          if (error instanceof ImportCheckError)
            await recordFailedImport(mappingPath, location.projectId).catch(
              (recordError: unknown) =>
                getLogger('local-brain').warn(
                  {
                    err: recordError,
                    outcome: 'failed-import-not-recorded',
                    projectId: location.projectId,
                  },
                  'A failed import check could not be recorded, so the next open checks the same copies',
                ),
            );
          throw error;
        }
        signal?.throwIfAborted();
        await staging.activate(undefined, onProgress);
        await restoreCheckpoints();
        const unchanged = staging.takeVerifiedFiles();
        if (convergence) await convergeFolder(convergence, location);
        return unchanged;
      };
      imported = true;
      if (options.checkFirstImportLater === true) checkLater = checkAndActivate;
      else importedUnchanged = await checkAndActivate(options.onImportProgress);
    }
    const scanned =
      convergence && (recorded === undefined || imported)
        ? earlierBrainDatabases(
            convergence,
            location.projectId,
            setAside?.path,
            retiring,
            nativeBinding,
          )
        : [];
    const rememberScanned = async () => {
      if (convergence && scanned.length > 0)
        await rememberEarlierBrains(convergence, location, scanned);
    };
    if (checkLater === undefined) await rememberScanned();
    const earlier =
      scanned.length > 0
        ? scanned.map((database) => database.databasePath)
        : convergence && recorded !== undefined
          ? await rememberedEarlierBrains(convergence, location)
          : [];
    const owner = importer;
    const database = db;
    const check = checkLater;
    let checking: Promise<readonly UnchangedLocalFile[]> | undefined;
    return {
      db,
      projectId: location.projectId,
      bindingId: location.projectId,
      generation: location.generation,
      folder: root.path,
      stateDirectory: dirname(databasePath),
      ...(rebuildBackup === undefined
        ? {}
        : {
            rebuildBackup,
            ...(rebuiltOnThisOpen ? { rebuiltOnThisOpen: true as const } : {}),
          }),
      async readDetails() {
        const { rows } = await database.query<LocalBrainDetails>(
          'SELECT name, description FROM brains WHERE brain_id = ?',
          [location.projectId],
        );
        return rows[0];
      },
      async updateDetails({ name, description }) {
        const { rows } = await database.query<LocalBrainDetails>(
          'UPDATE brains SET name = coalesce(?, name), description = coalesce(?, description) WHERE brain_id = ? RETURNING name, description',
          [name ?? null, description ?? null, location.projectId],
        );
        if (name !== undefined) await refreshBrainSummary(database, location.projectId);
        return rows[0];
      },
      filter,
      intakeFilter,
      ...(setAside === undefined
        ? {}
        : {
            setAsideDatabase: setAside.path,
            ...(setAside.onThisOpen ? { setAsideOnThisOpen: true as const } : {}),
          }),
      ...(earlier.length === 0 ? {} : { earlierBrainDatabases: earlier }),
      ...(scanned.length === 0 ? {} : { earlierBrainsOnThisOpen: true as const }),
      ...(importedUnchanged.length === 0 ? {} : { importedUnchanged }),
      ...(check === undefined
        ? {}
        : {
            firstImportCheck: {
              takeImportedPages: () => {
                const pages = importedPages;
                importedPages = new Map();
                return pages;
              },
              finish: (onProgress, signal) => {
                checking ??= (async () => {
                  const unchanged = await check(onProgress, signal);
                  await rememberScanned();
                  return unchanged;
                })();
                return checking;
              },
            },
          }),
      onContentExclusionChange: (listener) => {
        exclusionListeners.add(listener);
        return () => {
          exclusionListeners.delete(listener);
        };
      },
      close: () => {
        owner.close();
        database.close();
      },
    };
  } catch (error) {
    importer?.close();
    db?.close();
    owned?.lock.release();
    ownership.release();
    if (error instanceof UnrecognisedBrainIdError)
      throw earlierBrainRefusal(root, stateRoot, ceiling) ?? error;
    throw error;
  }
}

async function refusingRebuild(projectId: string, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (cause) {
    if (cause instanceof BrainDatabaseDamagedError) throw cause;
    const error = rebuildRefusal(cause) ?? cause;
    if (isBrainOpenRefusedError(error))
      getLogger('local-brain').warn(
        { err: error, outcome: error.code, projectId },
        'This open did not rebuild the brain; its database and files are unchanged',
      );
    throw error;
  }
}

function reportBackupStarting(
  options: OpenLocalBrainOptions,
  brainId: string,
  databasePath: string,
): void {
  options.onImportStart?.(brainId, dirname(databasePath));
  options.onImportProgress?.({ phase: 'scanning', done: 0, total: 0 });
}

async function refuseCorruptBrain(
  source: Omit<BackupSource, 'schemaVersion' | 'reason'>,
  options: OpenLocalBrainOptions,
  cause: unknown,
  schemaVersion?: number,
): Promise<never> {
  const { projectId } = source.location;
  getLogger('local-brain').error(
    {
      err: cause,
      outcome: 'brain-database-damaged',
      projectId,
      databasePath: source.databasePath,
      schemaVersion,
    },
    'SQLite detected damage in the brain database. Attempting a backup before refusing the open',
  );
  reportBackupStarting(options, projectId, source.databasePath);
  let backup: string;
  try {
    backup = await preserveBrain({
      ...source,
      reason: 'corruption',
      ...(schemaVersion === undefined ? {} : { schemaVersion }),
    });
  } catch (error) {
    getLogger('local-brain').error(
      {
        err: error,
        outcome: 'brain-database-damaged',
        projectId,
        databasePath: source.databasePath,
      },
      'Could not save a backup of the damaged brain database',
    );
    throw new BrainDatabaseDamagedError(source.sourceFolder, undefined, { cause: error });
  }
  throw new BrainDatabaseDamagedError(source.sourceFolder, backup, { cause });
}

async function rebuildLocalBrain({
  root,
  location,
  databasePath,
  intake,
  nativeBinding,
  decision,
  options,
}: {
  root: RootIdentity;
  location: BrainLocator;
  databasePath: string;
  intake: Omit<LocalImportOptions, 'db'>;
  nativeBinding: string | undefined;
  decision: Extract<ReturnType<typeof inspectLocalRebuild>, { reason: 'migration-squash' }>;
  options: OpenLocalBrainOptions;
}): Promise<void> {
  const startedAt = Date.now();
  const id = location.projectId;
  const source = { stateRoot: intake.stateDir, databasePath, sourceFolder: root.path, location };
  const old = inspectLocalStore(databasePath, {
    includeRootIdentity: true,
    ...(nativeBinding === undefined ? {} : { nativeBinding }),
  });
  try {
    assertBrainIntact(databasePath, nativeBinding);
    checkpointForRebuild(databasePath, nativeBinding);
  } catch (error) {
    if (isCorruptDatabase(error))
      await refuseCorruptBrain(source, options, error, decision.schemaVersion);
    throw error;
  }
  if (!old.ok)
    throw new RebuildDeferredError('Its database could not be read. Open the folder again.', {
      cause: new Error(old.detail),
    });
  const [binding] = old.bindings;
  const [brain] = old.brains;
  if (
    old.bindings.length !== 1 ||
    old.brains.length !== 1 ||
    brain.brainId !== id ||
    binding.projectId !== id ||
    binding.bindingId !== id ||
    binding.generation !== location.generation ||
    binding.state !== 'active' ||
    !binding.rootIdentity ||
    compareBrainDirectories({
      recorded: binding.rootIdentity,
      current: readBrainDirectoryIdentity(root),
    }) !== 'same'
  )
    throw new RebuildDeferredError(
      binding === undefined || binding.rootPath === root.path
        ? `${root.path} was replaced since this brain was last open there. Put the original folder back, then open it again.`
        : `This brain was last open in ${binding.rootPath}, and ${root.path} is a different folder. Open the original folder instead.`,
    );
  const fence = new LocalGitFence(root.path, {
    store: { load: async () => decision.branchLock, save: async () => {} },
  });
  await fence.load();
  const observed = await settledImportLook(fence);
  if (observed.kind === 'steady' && decision.branchLock === undefined)
    throw new RebuildDeferredError(
      'It has no record of the Git branch this brain used. Check out that branch and open the folder once in the last OpenKnowledge release before this one, then open it here again.',
    );
  const emptyFolder =
    'No pages were found. Check that the original folder is available and open it again.';
  reportBackupStarting(options, id, databasePath);
  if ((await countImportedDocs(root, intake.filter)) === 0)
    throw new RebuildDeferredError(emptyFolder);
  const scratch = rebuildScratch(databasePath, id);
  await discardUnfinishedRebuild(scratch);
  const backup = await preserveBrain({
    ...source,
    schemaVersion: decision.schemaVersion,
    reason: decision.reason,
  });
  await using cleanup = new AsyncDisposableStack();
  await tracedMkdir(scratch.staging, { mode: 0o700 });
  cleanup.defer(() => removeRebuildLeftover(scratch.staging));
  const metadata = await tracedMkdtemp(join(tmpdir(), EPHEMERAL_BRAIN_DIR_PREFIX));
  cleanup.defer(() => removeRebuildLeftover(metadata));
  const file = join(scratch.staging, BRAIN_DATABASE_FILE);
  let round: string | undefined;
  {
    using handles = new DisposableStack();
    const db = openNodeSqliteDb(file, { nativeBinding });
    handles.defer(() => db.close());
    await applyLocalProjectMigrations(db);
    const importer = await LocalBrainImport.open({
      ...intake,
      initialName: brain.name,
      db,
      stateDir: scratch.staging,
      metadataRoot: metadata,
    });
    handles.defer(() => importer.close());
    await db.query('UPDATE brains SET description = ? WHERE brain_id = ?', [brain.description, id]);
    const store = branchLockStore((body) => db.transaction(body), id);
    await store.save(JSON.stringify(fence.currentLock()));
    await stageThroughChanges(importer, options.onImportProgress, id);
    if (importer.takeImportedPages().size === 0) throw new RebuildDeferredError(emptyFolder);
    await importer.verify(options.onImportProgress);
    await importer.activate(undefined, options.onImportProgress);
    round = await verifiedRound(db, id);
  }
  if (round === undefined) throw new Error('The replacement database has no verified import');
  assertBrainIntact(file, nativeBinding);
  checkpointForRebuild(file, nativeBinding);
  const { pending } = scratch;
  await tracedRename(file, pending);
  cleanup.defer(() => removeRebuildLeftover(pending));
  checkpointForRebuild(databasePath, nativeBinding);
  await assertSnapshotUnchanged(databasePath, backup);
  await assertRootIdentity(root);
  const current = await readBrainLocator(root, intake.versionCeiling);
  if (current?.projectId !== id || current.generation !== location.generation || current.conversion)
    throw new RebuildDeferredError(
      'The brain changed during the rebuild. Open the original folder again.',
    );
  await assertImportStayedOnBranch({ fence, observed });
  await recordRebuild(scratch.receipt, { round, directory: basename(backup) });
  await tracedRename(pending, databasePath, async () => publishFile(pending, databasePath, true));
  getLogger('local-brain').info(
    {
      outcome: 'brain-rebuilt',
      projectId: id,
      backup,
      schemaVersion: decision.schemaVersion,
      durationMs: Date.now() - startedAt,
    },
    'Rebuilt the brain database from its folder',
  );
}
