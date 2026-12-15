import { randomUUID } from 'node:crypto';
import type { Dirent, Stats } from 'node:fs';
import { lstat, readdir } from 'node:fs/promises';
import type { Server } from 'node:http';
import { dirname, join } from 'node:path';
import {
  fileRouteOfName,
  isReservedBrainStatePath,
  isTextDocumentName,
  LOCAL_DIR,
  type Principal,
  stripMdExt,
} from '@inkeep/openknowledge-core';
import type { BrainOpenPhase } from '@inkeep/openknowledge-core/schemas/cc1';
import { isInsideLocalHostSandbox } from '@inkeep/openknowledge-core/server';
import type { DeviceSettingValue } from '@inkeep/openknowledge-core/settings';
import {
  assertOpenKnowledgeBrain,
  type BrainFolderGone,
  BrainFolderGoneError,
  type BranchSwitchExpectation,
  changeLocalAlias,
  createImportProgressFile,
  diskBackedCatalogAssetStore,
  folderStateRoot,
  ImportCheckError,
  ignoreLocalStateDir,
  LOCAL_BRAIN_SCOPE,
  type LocalBrainRuntime,
  type LocalBrainRuntimeOptions,
  type LocalBranchSwitch,
  type LocalImportProgressListener,
  type LocalNamespaceChange,
  localBrainsRoot,
  openLocalBrainRuntime,
  readImportedMetadata,
  recordImportedBrain,
  refreshBrainSummary,
} from '@inkeep/openknowledge-local-brain';
import {
  type AssetStore,
  acquireServerAuthority,
  assertServerContentPath,
  type BrainSettingsService,
  brainPublicApiFamilyOf,
  type ContentScope,
  canonicalContentPath,
  cleanupOrphanUploadTempfiles,
  contentPathAdmission,
  createBrainAcpRegistry,
  createFileIntakeDeriveLossObserver,
  createLocalAssets,
  createLocalSkillImports,
  createLocalWriteTargets,
  createSkillBaselineRecorder,
  getLocalDir,
  getLogger,
  isClientPathErrno,
  isNeverSyncedInboundFolder,
  isNeverSyncedInboundPath,
  LocalAssetStore,
  LocalLease,
  loadPrincipal,
  lockKindFromEnv,
  prepareBrainLogsDir,
  readServerLock,
  reclaimRecordedPublishCopies,
  ServerAuthorityCollisionError,
  type ServerExitDetail,
  type ServerExitReason,
  ServerLockCollisionError,
  scopedDeleteSource,
  settleSingleFileSession,
  snapshotServerContentScope,
  symlinkFinder,
  V1_BRAIN_FAMILIES_CAPABILITY,
  withLocalDiscoveryLease,
} from '@inkeep/openknowledge-server';
import { BRAIN_MCP_PATH } from '@inkeep/openknowledge-server/brain-mcp';
import {
  type BrainRuntime,
  type BrainRuntimeOptions,
  directoryScopeOf,
  pageInScope,
} from '@inkeep/openknowledge-server/brain-runtime';
import {
  createDocExtensions,
  type DocExtensions,
} from '@inkeep/openknowledge-server/doc-extensions';
import { migrateLegacySkillFolders } from '@inkeep/openknowledge-server/legacy-skill-migration';
import { createLocalSkillHost } from '@inkeep/openknowledge-server/local-skill-host';
import {
  carryOverSkillsLock,
  createFolderSkillProvenance,
  studioSkillProvenanceHost,
} from '@inkeep/openknowledge-server/skill-provenance';
import {
  recordWatcherDecision,
  startWatcherDecisionSummary,
} from '@inkeep/openknowledge-server/watcher-decisions';
import { recordBrainOpen } from '@inkeep/openknowledge-sqlite-storage/identity/brain-opens';
import { createCommentsService } from '@inkeep/openknowledge-sqlite-storage/node-storage';
import {
  createFolderAgentThreads,
  type FolderAgentThreadOptions,
  type ListenerAddress,
} from './agent-threads.ts';
import { type ComposeNodeBrainOptions, composeNodeBrain, type RunningNodeBrain } from './boot.ts';
import { type BrainOpenGate, createBrainOpenGate } from './brain-open-gate.ts';
import { watchCatalogChangePaths } from './catalog-change-paths.ts';
import { type CloseStepObserver, createCloseSteps } from './close-steps.ts';
import { createDiskPageIdentityReader } from './disk-page-identities.ts';
import { folderBrainSettings, settingsBehindPageRule } from './folder-brain-settings.ts';
import { createFolderProjection } from './folder-projection.ts';
import { type FolderSearch, startFolderSearch } from './folder-search.ts';
import { watchFolderIgnoreRules, watchFolderSettings } from './folder-watchers.ts';
import { createHostDocumentNotices } from './host-document-notices.ts';
import { hasLegacyConflictRecords } from './legacy-conflict-records.ts';
import { localOriginRules } from './local-admission.ts';
import { createHostLocalApi, type HostMachineOptions } from './local-api.ts';
import { createLocalExternalSkillDocuments } from './local-external-skills.ts';
import { createLocalFileChangeRelay } from './local-file-change-relay.ts';
import { runningNamedBrainDirs } from './named-brain.ts';
import { openFolderRemovedDocs } from './removed-docs.ts';
import {
  hostHomeDir,
  type NodeBrainShell,
  type ServeNodeBrainOptions,
  serveNodeBrain,
} from './shell.ts';
import { SHUTDOWN_TIMEOUT_MS } from './shutdown.ts';
import { createFolderSkillAssetWriter } from './skill-assets.ts';
import { createFolderSkillCopies } from './skill-copies.ts';
import { StoreDocumentNotices } from './store-document-notices.ts';
import { createTestHooks, mountTestHooks } from './test-hooks.ts';
import { createWritesFirst } from './writes-first.ts';

export { createFolderAgentThreads, type FolderAgentThreadOptions } from './agent-threads.ts';
export { createHostLocalApi, type HostLocalApi } from './local-api.ts';
export { hostHomeDir } from './shell.ts';

const DISK_READ_WAIT = 'host_diskRead_wait';

export interface LocalFolderBrainOptions {
  readonly recordingEnabled?: () => boolean;
  readonly diagnosticsRecord: DeviceSettingValue<'diagnostics.record'>;
  readonly initialName?: string;
  readonly onCloseStep?: CloseStepObserver;
  readonly contentDir: string;
  readonly brainDir?: string;
  readonly stateRoot?: string;
  readonly nativeBindingRoot?: string;
  readonly reimportMissingDatabase?: boolean;
  readonly onInitialImportStart?: ((brainId: string) => void) | undefined;
  readonly onImportProgress?: LocalImportProgressListener;
  readonly serverSkillMoves?: boolean;
  readonly servesUi?: boolean;
  readonly authorityRegistryPath?: string;
  readonly collabClients?: () => number;
  readonly serving?: Promise<void>;
  readonly closing?: AbortSignal;
  readonly listener?: ListenerAddress;
  readonly shutdownTimeoutMs?: number;
  readonly writeAdviceWarmMs?: ComposeNodeBrainOptions['writeAdviceWarmMs'];
  readonly enableTestRoutes?: boolean;
  readonly configHomeDir?: string;
  readonly skillsHome?: string;
  readonly collaborationTiming?: ComposeNodeBrainOptions['collaborationTiming'];
  readonly agentSessionOptions?: ComposeNodeBrainOptions['agentSessionOptions'];
  readonly ephemeral?: boolean;
  readonly singleDocRelPath?: string;
  readonly holdPublication?: LocalBrainRuntimeOptions['holdPublication'];
  readonly verifyNameClashes?: LocalBrainRuntimeOptions['verifyNameClashes'];
  readonly holdIntake?: LocalBrainRuntimeOptions['holdIntake'];
  readonly trashLifetimeMs?: LocalBrainRuntimeOptions['trashLifetimeMs'];
  readonly eraseHooks?: LocalBrainRuntimeOptions['eraseHooks'];
  readonly osTrash?: LocalBrainRuntimeOptions['osTrash'];
  readonly bridgeGuards?: BrainRuntimeOptions['bridgeGuards'];
  readonly onFolderGone?: (gone: BrainFolderGone) => void;
}

export interface LocalFolderBrain extends RunningNodeBrain {
  readonly assetStore: AssetStore;
  readonly brainSettings: BrainSettingsService;
  readonly lockDir: string;
  readonly localPrincipal: Principal;
  readonly localBrain: LocalBrainRuntime;
  readonly documentNotices?: StoreDocumentNotices;
  readonly brainOpen?: BrainOpenGate;
  readonly opening?: Promise<void>;
  settleProjection(budgetMs: number): Promise<boolean>;
  settleStoreWrites(): Promise<boolean>;
  switchBranch(expected?: BranchSwitchExpectation): Promise<LocalBranchSwitch>;
}

const PROJECTION_DEADLINE_MS = 5000;
const OPEN_CHECK_BROADCAST_MS = 250;
const BACKGROUND_WORK_GRACE_MS = 1000;
const UNCAPPED_RESIDENT_DOCUMENTS = Number.MAX_SAFE_INTEGER;

const READ_METHODS: ReadonlySet<string> = new Set(['GET', 'HEAD', 'OPTIONS']);

function mayCommit(request: Request): boolean {
  if (READ_METHODS.has(request.method)) return false;
  const path = new URL(request.url).pathname;
  return (
    path.startsWith('/api/') ||
    path === BRAIN_MCP_PATH ||
    brainPublicApiFamilyOf(path) !== undefined
  );
}

function afterGrace(serving: Promise<void>, graceMs: number): Promise<void> {
  return serving.then(
    () =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, graceMs).unref();
      }),
  );
}

function acquireFolderAuthority(options: {
  readonly scope: ContentScope;
  readonly brainDir: string;
  readonly lockDir: string;
  readonly serverInstanceId: string;
  readonly registryPath?: string;
}): () => void {
  const brainDir = canonicalContentPath(options.brainDir);
  try {
    return acquireServerAuthority({
      scope: options.scope,
      projectDir: brainDir,
      serverInstanceId: options.serverInstanceId,
      ...(options.registryPath === undefined ? {} : { registryPath: options.registryPath }),
    }).release;
  } catch (error) {
    if (error instanceof ServerAuthorityCollisionError && error.existing.projectDir === brainDir) {
      const existing = readServerLock(options.lockDir);
      if (existing?.pid === error.existing.pid)
        throw new ServerLockCollisionError(existing, join(options.lockDir, 'server.lock'));
    }
    throw error;
  }
}

function sweepOrphanUploads(
  uploadStagingDir: string,
  contentDir: string,
  log: ReturnType<typeof getLogger>,
): void {
  reclaimRecordedPublishCopies(uploadStagingDir, contentDir);
  try {
    cleanupOrphanUploadTempfiles(uploadStagingDir, { ageMs: 0 });
  } catch (error) {
    log.error({ err: error }, '[server] upload-tempfile sweep failed');
  }
}

type NamespaceRegistry = Pick<
  LocalBrainRuntime['storage']['docRegistry'],
  'idForName' | 'pathForId'
>;

function syncDocExtension(
  docExtensions: DocExtensions,
  registry: NamespaceRegistry,
  change: LocalNamespaceChange,
): void {
  if (change.kind === 'deleted') {
    docExtensions.forgetDocExtension(change.name);
    return;
  }
  if (change.kind === 'renamed') docExtensions.forgetDocExtension(change.from);
  const name = change.kind === 'renamed' ? change.to : change.name;
  const id = registry.idForName(name);
  docExtensions.registerStoredDocExtension(
    name,
    id === undefined ? undefined : registry.pathForId(id),
  );
}

export function folderBrainDocumentId(
  brain: Pick<LocalFolderBrain, 'localBrain'>,
): (relPath: string) => string | undefined {
  return (relPath) => brain.localBrain.storage.docRegistry.idForName(stripMdExt(relPath));
}

export function folderDocuments(
  brain: Pick<LocalFolderBrain, 'documentNotices' | 'localBrain'>,
): Pick<Parameters<typeof createHostLocalApi>[0], 'documents'> {
  return brain.documentNotices === undefined
    ? {}
    : {
        documents: {
          docNotices: brain.documentNotices,
          refreshDocumentsFromDisk: (paths: readonly string[]) =>
            brain.localBrain.files.recheckDocuments(paths),
        },
      };
}

export function folderComments(
  brain: Pick<LocalFolderBrain, 'brainId' | 'localBrain'>,
): Pick<Parameters<typeof createHostLocalApi>[0], 'comments'> {
  const store = createCommentsService({
    db: brain.localBrain.project.db,
    workspaceId: brain.brainId,
  });
  return { comments: { listMentionCandidates: () => store.listMentionCandidates() } };
}

export function folderBrainOpens(
  brain: Pick<LocalFolderBrain, 'principalResolver' | 'brainId' | 'localBrain'>,
): Pick<Parameters<typeof createHostLocalApi>[0], 'principalResolver' | 'recordBrainOpen'> {
  return {
    principalResolver: brain.principalResolver,
    recordBrainOpen: async (principalId) => {
      const { db, bindingId } = brain.localBrain.project;
      const openedAt = await recordBrainOpen(db, {
        brainId: brain.brainId,
        principalId,
      });
      await refreshBrainSummary(db, bindingId);
      return openedAt;
    },
  };
}

export function folderSyncApi(
  brain: Pick<LocalFolderBrain, 'localBrain' | 'switchBranch'>,
): Pick<Parameters<typeof createHostLocalApi>[0], 'folderSync'> {
  const { gitFence } = brain.localBrain;
  return {
    folderSync: {
      read: () => {
        gitFence.observe();
        return gitFence.folderSync();
      },
      switchBranch: async (expected) => {
        const result = await brain.switchBranch(expected);
        switch (result.kind) {
          case 'switched':
            return { outcome: 'switched', folderSync: gitFence.folderSync() };
          case 'not-checked-out':
            return {
              outcome: 'refused',
              refusal: {
                reason: 'not_checked_out',
                retryable: false,
                branch: result.branch,
                checkedOutBranches: [...result.checkedOutBranches],
              },
            };
          case 'refused':
            return {
              outcome: 'refused',
              refusal: {
                reason: 'blocked_by_git',
                retryable: false,
                pauses: [...result.pauses],
                description: result.description,
              },
            };
        }
      },
    },
  };
}

type FolderAuthority = {
  readonly brainDir: string;
  readonly lockDir: string;
  readonly scope: ContentScope;
  readonly serverInstanceId: string;
  readonly release: () => void;
};

export async function startLocalFolderBrain(
  options: LocalFolderBrainOptions,
): Promise<LocalFolderBrain> {
  const closeSteps = createCloseSteps(options.onCloseStep);
  const brainDir = options.brainDir ?? options.contentDir;
  const serverInstanceId = randomUUID();
  const scope = snapshotServerContentScope(options.contentDir, options.singleDocRelPath);
  const lockDir = getLocalDir(brainDir);
  const release = acquireFolderAuthority({
    scope,
    brainDir,
    lockDir,
    serverInstanceId,
    ...(options.authorityRegistryPath === undefined
      ? {}
      : { registryPath: options.authorityRegistryPath }),
  });
  try {
    return await openLocalFolderBrain(options, {
      brainDir,
      lockDir,
      scope,
      serverInstanceId,
      release,
    });
  } catch (error) {
    try {
      closeSteps.runSync('local.startup.authority.release', release);
    } catch (cleanupError) {
      getLogger('local-folder-host').error(
        { err: cleanupError },
        'The content ownership record was not released',
      );
    }
    throw error;
  }
}

async function openLocalFolderBrain(
  options: LocalFolderBrainOptions,
  { brainDir, lockDir, scope, serverInstanceId, release }: FolderAuthority,
): Promise<LocalFolderBrain> {
  const closeSteps = createCloseSteps(options.onCloseStep);
  const { contentDir } = options;
  const log = getLogger('local-folder-host');
  await ignoreLocalStateDir(brainDir);
  if (options.ephemeral !== true) await ignoreLocalStateDir(contentDir);
  const stateRoot =
    options.stateRoot ??
    (options.ephemeral === true ? join(lockDir, 'state') : folderStateRoot(contentDir));
  if (options.ephemeral !== true)
    await migrateLegacySkillFolders({ home: hostHomeDir(options), log });
  let progressFile: ReturnType<typeof createImportProgressFile> | undefined;
  let importRecordCompletion: Promise<void> | undefined;
  const endImportRecord = (): Promise<void> => {
    importRecordCompletion ??= (async () => {
      await progressFile
        ?.finish()
        .catch((error: unknown) =>
          log.warn(
            { err: error },
            'The import progress record was not removed after its import ended',
          ),
        );
    })();
    return importRecordCompletion;
  };
  const writesFirst = createWritesFirst();
  let runtime: BrainRuntime | undefined;
  const localFileChanges = createLocalFileChangeRelay();
  let localBrain: LocalBrainRuntime;
  let namespaceRegistry: NamespaceRegistry | undefined;
  const docExtensions = createDocExtensions();
  let documentNotices: StoreDocumentNotices | undefined;
  let unreadableFiles: readonly string[] | undefined;
  const removedDocs = openFolderRemovedDocs(brainDir, log);
  let folderGoneReported = false;
  const reportFolderGone = (gone: BrainFolderGone): void => {
    if (folderGoneReported) return;
    folderGoneReported = true;
    removedDocs.discard();
    options.onFolderGone?.(gone);
  };
  try {
    localBrain = await openLocalBrainRuntime({
      initialName: options.initialName,
      folder: contentDir,
      projectDir: brainDir,
      stateRoot,
      ...(options.nativeBindingRoot === undefined
        ? {}
        : { nativeBindingRoot: options.nativeBindingRoot }),
      reimportMissingDatabase: options.reimportMissingDatabase === true,
      derivedSynchronous: 'normal',
      yieldToWrites: writesFirst.yieldToWrites,
      onImportStart: (brainId, stateDirectory) => {
        options.onInitialImportStart?.(brainId);
        progressFile = createImportProgressFile(
          options.ephemeral === true ? dirname(lockDir) : stateDirectory,
        );
      },
      onImportProgress: (progress) => {
        progressFile?.report(progress);
        options.onImportProgress?.(progress);
      },
      ...(options.ephemeral === true
        ? {
            metadataRoot: brainDir,
            ...(options.singleDocRelPath === undefined
              ? {}
              : { singleDocRelPath: options.singleDocRelPath }),
          }
        : { converge: { projectDir: brainDir }, checkFirstImportLater: true as const }),
      resident: async (name) => runtime?.hocuspocus.documents.get(name),
      residentDocuments: () => runtime?.hocuspocus.documents,
      observeResidentPublish: (name, document) => {
        const report = runtime?.deriveLossReporter;
        return (
          report &&
          createFileIntakeDeriveLossObserver(report, name, document, localBrain.assetInventory)
        );
      },
      invalidateResident: async (name, removal, removed) => {
        await runtime?.unloadResident(name, removal, removed);
      },
      invalidateUnboundResident: async (name) => {
        await runtime?.unloadUnboundResident(name);
      },
      retirePendingResidents: async () => {
        const retire = runtime?.retirePendingResidents;
        if (retire === undefined) return { retired: [], blocked: [] };
        return retire.call(runtime);
      },
      pendingResidentRetirements: () => {
        const report = runtime?.pendingResidentRetirements;
        return report === undefined ? { retired: [], blocked: [] } : report.call(runtime);
      },
      onDiskAck: (name, stateVector) => runtime?.cc1Broadcaster.emitDiskAck(name, stateVector),
      onUntrackedFileChange: (relPaths) => localFileChanges.deliver(relPaths),
      onNamespaceChange: (change) => {
        removedDocs.noteChange(change);
        if (namespaceRegistry !== undefined)
          syncDocExtension(docExtensions, namespaceRegistry, change);
        if (change.kind === 'renamed') runtime?.cc1Broadcaster.signal('comments');
      },
      onDocumentNotice: () => runtime?.cc1Broadcaster.signal('sync-status'),
      onFileSyncPass: async (pass) => {
        removedDocs.saveNotedChanges();
        if (pass.fenced !== undefined) return;
        unreadableFiles = pass.unreadable ?? [];
        try {
          await documentNotices?.observe(unreadableFiles);
        } catch (error) {
          log.warn(
            { err: error },
            'Store document notices could not be updated after a file sync pass',
          );
        }
      },
      onError: (error) => log.error({ err: error }, 'Local filesync failed'),
      onFolderGone: reportFolderGone,
      recordWatcherDecision,
      ...(options.holdPublication === undefined
        ? {}
        : { holdPublication: options.holdPublication }),
      ...(options.verifyNameClashes === undefined
        ? {}
        : { verifyNameClashes: options.verifyNameClashes }),
      ...(options.holdIntake === undefined ? {} : { holdIntake: options.holdIntake }),
      residentLifetimes: true,
      removedDocs: { forget: (name) => removedDocs.forget(name) },
      ...(options.trashLifetimeMs === undefined
        ? {}
        : { trashLifetimeMs: options.trashLifetimeMs }),
      ...(options.eraseHooks === undefined ? {} : { eraseHooks: options.eraseHooks }),
      ...(options.osTrash === undefined ? {} : { osTrash: options.osTrash }),
    });
  } catch (error) {
    if (error instanceof BrainFolderGoneError)
      reportFolderGone({ folder: error.folder, reason: error.reason });
    await endImportRecord();
    throw error;
  }
  const local = localBrain;
  const uploadStagingDir = join(
    options.ephemeral === true ? lockDir : join(local.project.stateDirectory, LOCAL_DIR),
    'tmp',
  );
  const firstImportCheck = local.firstImportCheck;
  const brainOpen = firstImportCheck === undefined ? undefined : createBrainOpenGate();
  if (brainOpen !== undefined)
    options.closing?.addEventListener('abort', () => brainOpen.close(), { once: true });
  const whenFilesRun = async (): Promise<boolean> =>
    brainOpen === undefined || (await brainOpen.settled) === 'open';
  const backgroundAfter =
    brainOpen === undefined
      ? options.serving
      : Promise.all([options.serving, brainOpen.opened]).then(() => undefined);
  const currentBranch = (): string | undefined => {
    return local.gitFence.syncedBranch();
  };
  let importedPages = firstImportCheck?.takeImportedPages();
  const pageIdentitiesOnDisk = createDiskPageIdentityReader(contentDir, (name) => {
    const id = local.storage.docRegistry.idForName(name);
    return id === undefined || local.files.isHeld(name)
      ? undefined
      : local.storage.docRegistry.pathForId(id);
  });
  namespaceRegistry = local.storage.docRegistry;
  if (options.ephemeral !== true) {
    documentNotices = new StoreDocumentNotices(local.project.db, local.project.projectId, () =>
      runtime?.cc1Broadcaster.signal('sync-status'),
    );
  }
  const home = hostHomeDir(options);
  const hostDocumentNotices =
    options.ephemeral === true
      ? undefined
      : createHostDocumentNotices({
          db: local.project.db,
          brainId: local.project.projectId,
          projectDir: brainDir,
          homedirOverride: home,
          signal: () => runtime?.cc1Broadcaster.signal('sync-status'),
        });
  const externalSkills = createLocalExternalSkillDocuments({
    projectDir: brainDir,
    homedirOverride: home,
    log,
    ...(hostDocumentNotices === undefined ? {} : { notices: hostDocumentNotices }),
  });
  const brainSettings = folderBrainSettings(brainDir, {
    ...local.folderBranch,
    written: local.refreshBrainSettingsWhileSyncing,
  });
  let settingsWatcher: Awaited<ReturnType<typeof watchFolderSettings>> | undefined;
  let ignoreWatcher: Awaited<ReturnType<typeof watchFolderIgnoreRules>> | undefined;
  const brainsRoot = localBrainsRoot(stateRoot);
  const recorded = await recordImportedBrain({
    projectsRoot: brainsRoot,
    projectId: local.project.projectId,
    contentRoot: local.project.folder,
  }).catch((error: unknown) => {
    log.warn(
      { err: error, outcome: 'metadata-not-recorded' },
      'The local brain name was not recorded; agents may not list this folder yet',
    );
    return undefined;
  });
  let currentAlias =
    recorded?.alias ?? readImportedMetadata(brainsRoot, local.project.projectId)?.alias;
  let search: FolderSearch | undefined;
  let composed: RunningNodeBrain;
  let assetStore: AssetStore;
  let principal: Principal;
  const persistence = local.storage.collaborationPersistence;
  const projection = createFolderProjection({
    drain: async (budgetMs) => (await persistence.drain?.(budgetMs, { stop: false })) ?? true,
    reconcile: (scope) =>
      scope === 'commits' ? local.files.project() : local.files.reconcileSettled(),
    stop: () => local.files.stopProjection(),
    quiesce: () => local.files.quiesce(),
  });
  const settleProjection = async (budgetMs: number): Promise<boolean> => {
    if (brainOpen === undefined || brainOpen.phase().phase === 'open')
      return projection.project(budgetMs, undefined);
    const startedAt = performance.now();
    const outcome = await Promise.race([
      brainOpen.settled,
      new Promise<'unsettled'>((resolve) => setTimeout(resolve, budgetMs, 'unsettled').unref()),
    ]);
    if (outcome === 'unsettled') return false;
    if (outcome !== 'open') return true;
    return projection.project(Math.max(0, budgetMs - (performance.now() - startedAt)), undefined);
  };
  const skillCopies = createFolderSkillCopies({ brainDir, contentDir, settleProjection });
  const skillProvenance = studioSkillProvenanceHost(
    createFolderSkillProvenance({
      projectDir: brainDir,
      contentDir,
      home,
      ...(local.storage.skillImports === undefined
        ? {}
        : { projectRecords: local.storage.skillImports }),
      revertableSkills: (lock) => local.storage.historyStore.revertableSkills(lock),
    }),
  );
  const stopWatcherDecisionSummary = startWatcherDecisionSummary();
  let checkEndsImportRecord = false;
  try {
    if (unreadableFiles !== undefined) await documentNotices?.observe(unreadableFiles);
    principal = local.principal ?? (await loadPrincipal(brainDir));
    if (local.storage.skillImports !== undefined)
      await carryOverSkillsLock(brainDir, local.storage.skillImports);
    removedDocs.restore((name) => local.storage.docRegistry.idForName(name) !== undefined);
    sweepOrphanUploads(uploadStagingDir, contentDir, log);
    const discovery = new LocalLease({
      lockDir,
      init: {
        brainId: local.project.projectId,
        port: options.listener?.port ?? 0,
        ...(options.listener === undefined ? {} : { url: options.listener.url }),
        worktreeRoot: brainDir,
        kind: lockKindFromEnv(process.env) ?? 'interactive',
        capabilities: [
          'http',
          'ws',
          ...(options.servesUi === true ? ['ui'] : []),
          V1_BRAIN_FAMILIES_CAPABILITY,
        ],
      },
    });
    const storage = {
      ...local.storage,
      lease: withLocalDiscoveryLease(local.storage.lease, discovery),
    };
    const folderSearch = startFolderSearch({
      db: local.project.db,
      brainId: local.project.projectId,
      storage,
      closeBudgetMs: Math.floor((options.shutdownTimeoutMs ?? SHUTDOWN_TIMEOUT_MS) / 2),
      onCaughtUp: () => runtime?.cc1Broadcaster.signal('files'),
      yieldToWrites: writesFirst.yieldToWrites,
      ...(backgroundAfter === undefined ? {} : { startAfter: backgroundAfter }),
      ...(brainOpen === undefined
        ? {}
        : { openFailed: () => brainOpen.phase().phase === 'failed' }),
    });
    search = folderSearch;
    assetStore = diskBackedCatalogAssetStore(
      new LocalAssetStore({ contentDir, uploadStagingDir }),
      (sha256) => local.assets.pathsForSha256(sha256),
    );
    const registry = local.storage.docRegistry;
    const onDiskLink = symlinkFinder(contentDir);
    const findSymlink = (path: string) => onDiskLink(registry.resolveLinkedPath?.(path) ?? path);
    const admitContentPath = contentPathAdmission(scope, contentDir);
    const assets = createLocalAssets({
      projectId: local.project.projectId,
      contentDir,
      uploadStagingDir,
      findSymlink,
      assetStore,
      contentFilter: local.project.filter,
      assertContentPath: (path) => assertServerContentPath(scope, path),
      getAttachmentFolderPath: () => brainSettings.value('content.attachmentFolderPath'),
      log,
      afterUpload: async (path) => {
        if (!(await projection.project(PROJECTION_DEADLINE_MS, undefined)))
          log.warn(
            { outcome: 'projection-upload-incomplete', path },
            'The uploaded file is stored but not yet in the brain catalog; a later projection pass or the next boot adds it',
          );
      },
      assetIdFor: (path) => local.storage.docRegistry.resolveAssetPath(path)?.assetId,
      documentIdFor: (path) => {
        const resolved = registry.resolvePath(path);
        return resolved.ok ? resolved.id : undefined;
      },
      assetPathFor: (assetId) => local.storage.docRegistry.resolveAssetId(assetId)?.path,
      ...(brainOpen === undefined ? {} : { writeAdmission: brainOpen }),
      folderBranch: local.folderBranch,
    });
    const firstEditHasNoLink = (path: string): boolean => {
      try {
        return registry.symlinkAt?.(path) === undefined && findSymlink(path) === undefined;
      } catch (error) {
        log.warn(
          { err: error, path },
          'A first edit was refused: its path could not be checked for a link',
        );
        return false;
      }
    };
    composed = await composeNodeBrain({
      ...(options.onCloseStep === undefined ? {} : { onCloseStep: options.onCloseStep }),
      docExtensions,
      agentThreads: options.ephemeral !== true,
      db: local.project.db,
      storage,
      brainId: local.project.projectId,
      serverInstanceId,
      localPrincipal: principal,
      brainMcpPath: BRAIN_MCP_PATH,
      singleFile: options.ephemeral === true,
      brain: async () =>
        currentAlias === undefined ? undefined : { scope: LOCAL_BRAIN_SCOPE, name: currentAlias },
      localBrain: {
        folder: local.project.folder,
        alias: () => currentAlias,
        readDetails: local.project.readDetails,
        updateDetails: local.project.updateDetails,
        changeAlias: async (alias) => {
          const changed = await changeLocalAlias({
            projectsRoot: brainsRoot,
            projectId: local.project.projectId,
            alias,
          });
          if (changed.kind === 'invalid')
            throw new Error(`The alias ${alias} cannot name a local brain.`);
          if (changed.kind === 'changed' || changed.kind === 'unchanged')
            currentAlias = changed.alias;
          return changed.kind;
        },
      },
      serverSkillMoves: options.serverSkillMoves === true,
      ...(backgroundAfter === undefined ? {} : { maintenanceAfter: backgroundAfter }),
      ...(brainOpen === undefined ? {} : { brainOpen }),
      maxResidentDocuments: UNCAPPED_RESIDENT_DOCUMENTS,
      localPageEditingLine: true,
      renamedOnDiskTo: (name) => removedDocs.renamedOnDiskTo(name),
      ...(options.collaborationTiming === undefined
        ? {}
        : { collaborationTiming: options.collaborationTiming }),
      ...(options.agentSessionOptions === undefined
        ? {}
        : { agentSessionOptions: options.agentSessionOptions }),
      ...(options.collabClients === undefined ? {} : { collabClients: options.collabClients }),
      currentBranch,
      folderSyncState: () => local.gitFence.folderSync(),
      ...(options.shutdownTimeoutMs === undefined
        ? {}
        : { shutdownTimeoutMs: options.shutdownTimeoutMs }),
      ...(options.writeAdviceWarmMs === undefined
        ? {}
        : { writeAdviceWarmMs: options.writeAdviceWarmMs }),
      admitFromDisk: async (name) => {
        if (brainOpen !== undefined && !brainOpen.admitsNow({})) {
          if (!(await local.files.pageOnDisk(name))) return;
          const takenIn = await unloadedFromDisk(
            contentDir,
            [`${name}.md`, `${name}.mdx`, name],
            storedEntries(local.storage.docRegistry),
            local.project.filter,
          );
          if (!takenIn) return;
          await brainOpen.waitToRead({ operationId: DISK_READ_WAIT });
        }
        await local.files.admitFromDisk(name);
      },
      readsAwaitOpen: async (paths, { missedMore }) => {
        if (brainOpen === undefined || brainOpen.phase().phase === 'open') return false;
        if (missedMore) return true;
        return unloadedFromDisk(
          contentDir,
          paths,
          storedEntries(local.storage.docRegistry),
          local.project.filter,
        );
      },
      agentWriteDisk: {
        beforeWrite: (name, budgetMs) => local.files.takeInBeforeAgentWrite(name, budgetMs),
        afterWrite: (name, settle) => local.files.settleAfterAgentWrite(name, settle),
      },
      firstEditPages: {
        admits: (name) =>
          pageInScope(local.project.filter, name) && firstEditHasNoLink(`${name}.md`),
      },
      notTextFiles: {
        holds: (name) =>
          isTextDocumentName(name) &&
          local.storage.docRegistry.resolveAssetPath(name) !== undefined,
      },
      releaseTextSibling: (pagePath) => local.files.releaseTextSiblingOf(pagePath),
      findSymlink,
      admitContentPath,
      hostDocuments: externalSkills,
      skillCopies: skillCopies.recorder,
      localSkills: createLocalSkillHost({ projectDir: brainDir, contentDir, home }),
      skillProvenance,
      ...(options.ephemeral === true
        ? {}
        : {
            writeSkillAsset: createFolderSkillAssetWriter({
              contentDir,
              brainDir,
              uploadStagingDir,
              assertContentPath: (path) => assertServerContentPath(scope, path),
              isSkillFolderFile: (path) => {
                local.project.intakeFilter.refresh();
                return local.project.intakeFilter.isSkillFolderFile(path);
              },
              hold: (path) => local.assets.hold(path),
              storedSha256: (path) => local.storage.docRegistry.resolveAssetPath(path)?.sha256,
              settleProjection: () => settleProjection(PROJECTION_DEADLINE_MS),
            }),
            settleProjection: () => settleProjection(PROJECTION_DEADLINE_MS),
            localSkillImports: createLocalSkillImports({ contentDir }),
          }),
      recordSkillBaseline: createSkillBaselineRecorder({
        store: local.storage.historyStore,
        settle: () => projection.settle(PROJECTION_DEADLINE_MS),
      }),
      writeTargets: createLocalWriteTargets({ contentDir, contentFilter: local.project.filter }),
      removedDocs: removedDocs.cache,
      assetInventory: local.assetInventory,
      settleLinks: () => folderSearch.settleLinks(),
      restoreDiskAck: (name) => local.files.restoreDiskAck(name),
      pageIdentityFallback: async (docNames) => {
        const imported = importedPages;
        if (imported === undefined) return pageIdentitiesOnDisk(docNames);
        return new Map(
          docNames.flatMap((docName) => {
            const page = imported.get(docName);
            return page === undefined ? [] : [[docName, page] as const];
          }),
        );
      },
      localTrash: {
        assertDeleteSource: scopedDeleteSource(scope, contentDir),
        resolveAssetPath: (path) => {
          const asset = local.storage.docRegistry.resolveAssetPath(path);
          return asset === undefined ? undefined : { path: asset.path, assetId: asset.assetId };
        },
        byteJournal: {
          decorate: (inner, links) => local.byteJournal.decorate(inner, links),
          deleteAsset: (path, assetId, run, assertAtMove) =>
            local.byteJournal.deleteAsset(path, assetId, run, assertAtMove),
          holdFolderDelete: (path) => local.holdFolderDelete(path),
        },
        folderBranch: local.folderBranch,
      },
      ...(options.bridgeGuards === undefined ? {} : { bridgeGuards: options.bridgeGuards }),
      diagnosticsRecord: options.diagnosticsRecord,
      lossCapture: { projectDir: brainDir, home, recordingEnabled: options.recordingEnabled },
      search,
      brainSettings: settingsBehindPageRule(brainSettings, localOriginRules().admitApiOrigin),
      assets,
      ...(local.project.rebuildBackup === undefined
        ? {}
        : { rebuildBackup: local.project.rebuildBackup }),
      ...(local.project.setAsideDatabase === undefined
        ? {}
        : { setAsideBrainDatabase: local.project.setAsideDatabase }),
      ...(local.project.earlierBrainDatabases === undefined
        ? {}
        : { earlierBrainDatabases: local.project.earlierBrainDatabases }),
      legacyConflictRecords: hasLegacyConflictRecords(lockDir, (file, reason, error) =>
        log.warn(
          { file, reason, err: error },
          'A saved-conflict file from an earlier version could not be read as expected, so the notice is shown',
        ),
      ),
      onDrained: async () => {
        closeSteps.runSync('local.writes-first.close', () => {
          log.info(writesFirst.stats(), 'background work waited for agent writes');
          writesFirst.close();
        });
        for (const stop of stopCounting) closeSteps.runSync('local.counters.stop', () => stop?.());
        closeSteps.runSync('local.uploads.close', () => assets.uploads.close());
        const failures: unknown[] = [];
        await closeSteps
          .run('local.skill-copies.close', () => skillCopies.close())
          .catch((error: unknown) => failures.push(error));
        await closeSteps
          .run('local.projection.close', () =>
            projection.close(Math.floor((options.shutdownTimeoutMs ?? SHUTDOWN_TIMEOUT_MS) / 5)),
          )
          .catch((error: unknown) => failures.push(error));
        await closeSteps
          .run('local.search.close', () => search?.close())
          .catch((error: unknown) => failures.push(error));
        await closeSteps
          .run('local.folder-watchers.close', () =>
            Promise.all([settingsWatcher?.close(), ignoreWatcher?.close()]),
          )
          .catch((error: unknown) => failures.push(error));
        await closeSteps
          .run('local.external-skills.close', () => externalSkills.close())
          .catch((error: unknown) => failures.push(error));
        await closeSteps
          .run('local.files.close', () => local.files.close())
          .catch((error: unknown) => failures.push(error));
        closeSteps.runSync('local.watcher-summary.stop', stopWatcherDecisionSummary);
        try {
          closeSteps.runSync('local.removed-docs.flush', () => removedDocs.flush());
        } catch (error) {
          log.warn(
            { err: error },
            '[removed-docs-journal] failed to persist removal journal during shutdown',
          );
          failures.push(error);
        }
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1)
          throw new AggregateError(failures, 'Local teardown failed after the drain');
      },
      onClosed: async () => {
        try {
          await closeSteps.run('local.brain.close', () => local.close());
        } finally {
          try {
            if (checkEndsImportRecord)
              await closeSteps.run('local.import-progress.finish', endImportRecord);
          } finally {
            closeSteps.runSync('local.authority.release', release);
          }
        }
      },
    });
    checkEndsImportRecord = brainOpen !== undefined;
  } catch (error) {
    closeSteps.runSync('local.startup.writes-first.close', () => writesFirst.close());
    closeSteps.runSync('local.startup.removed-docs.discard', () => removedDocs.discard());
    try {
      await closeSteps.run('local.startup.search.close', () => search?.close());
    } catch (cleanupError) {
      log.error({ err: cleanupError }, 'The search index was not stopped after its host failed');
    }
    try {
      await closeSteps.run('local.startup.brain.close', () => local.close());
    } catch (cleanupError) {
      log.error(
        { err: cleanupError },
        'The local brain was not closed after its host failed to start',
      );
    }
    closeSteps.runSync('local.startup.watcher-summary.stop', stopWatcherDecisionSummary);
    throw error;
  } finally {
    if (!checkEndsImportRecord) await endImportRecord();
  }
  runtime = composed.runtime;
  const composedRuntime = composed.runtime;
  localFileChanges.bind((relPaths) => composedRuntime.localFilesChanged(relPaths));
  let sentFolderSync = JSON.stringify(local.gitFence.folderSync());
  const stopCounting = [
    local.gitFence.onChange(() => {
      const next = JSON.stringify(local.gitFence.folderSync());
      if (next === sentFolderSync) return;
      sentFolderSync = next;
      composedRuntime.emitServerInfo();
    }),
    persistence.onAppended(projection.noteCommit),
    local.storage.docRegistry.onChange(projection.noteCommit),
    watchCatalogChangePaths(local.storage.docRegistry, (paths) =>
      composedRuntime.cc1Broadcaster.signal('files', undefined, directoryScopeOf(paths)),
    ),
  ];
  const registry = local.storage.docRegistry;
  const placements = local.storage.skillCopyPlacements;
  const startSkillUpkeep = () => {
    skillCopies.startResync({
      skillsHome: home,
      nameForId: (id) => registry.nameForId(id),
      onAppended: (listener) => persistence.onAppended?.(listener),
      onCatalogChange: (listener) => registry.onChange?.(listener),
      catalogPaths: () => registry.catalogSnapshot?.().map((entry) => entry.canonicalPath) ?? [],
      onRefreshed: () => composedRuntime.cc1Broadcaster.signal('files'),
      conversion: {
        converted: () => placements.converted(),
        convert: (rows, finish) =>
          composedRuntime.convertSkillCopies?.(rows, finish) ?? Promise.resolve(false),
        markConverted: () => placements.finishConversion(),
      },
    });
  };
  if (brainOpen === undefined) startSkillUpkeep();
  try {
    settingsWatcher = await watchFolderSettings(brainDir, composedRuntime.cc1Broadcaster);
    ignoreWatcher = await watchFolderIgnoreRules({
      brainDir,
      broadcaster: composedRuntime.cc1Broadcaster,
      filter: local.project.filter,
      reconcile: async () => {
        if (await whenFilesRun()) await local.files.reconcile();
      },
    });
  } catch (error) {
    await composed
      .close()
      .catch((cleanupError: unknown) =>
        log.error(
          { err: cleanupError },
          'The local brain was not closed after its config watch failed',
        ),
      );
    if (checkEndsImportRecord) await endImportRecord();
    throw error;
  }
  const projectCommitsSince = async (since: number): Promise<number> => {
    if (brainOpen !== undefined && brainOpen.phase().phase !== 'open') return since;
    await projection.project(PROJECTION_DEADLINE_MS, since);
    return projection.commits();
  };
  const projectBeforeEachEvent = (response: Response, since: number): Response => {
    const source = response.body;
    if (!source || !response.headers.get('content-type')?.includes('text/event-stream'))
      return response;
    const reader = source.getReader();
    let projected = since;
    return new Response(
      new ReadableStream<Uint8Array>({
        async pull(controller) {
          const { value, done } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          projected = await projectCommitsSince(projected);
          controller.enqueue(value);
        },
        cancel(reason) {
          return reader.cancel(reason);
        },
      }),
      { status: response.status, statusText: response.statusText, headers: response.headers },
    );
  };
  const testHooks = mountTestHooks({
    enabled: options.enableTestRoutes === true,
    stateRoot,
    contentDir,
    create: () =>
      createTestHooks({
        contentDir,
        docExtensions: composed.runtime.application.docExtensions,
        runtime: composed.runtime,
        settleLinks: () => composed.settleLinks(),
        opened: whenFilesRun,
        files: local.files,
        settleProjection: (budgetMs) => projection.projectVerdict(budgetMs, undefined),
        admitOrigin: localOriginRules().admitApiOrigin,
        serverReset: {
          sessions: composed.runtime.application.sessionManager,
          presence: composed.runtime.agentPresence,
          unloadResident: (docName) => composed.runtime.unloadResident(docName),
          removedDocs: removedDocs.cache,
          resetSettings:
            options.configHomeDir !== undefined &&
            isInsideLocalHostSandbox(stateRoot, options.configHomeDir)
              ? async () => {
                  settingsWatcher.resetForTest();
                  await ignoreWatcher.refreshForTest();
                }
              : undefined,
        },
      }),
  });
  const opening =
    brainOpen === undefined || firstImportCheck === undefined
      ? undefined
      : finishFirstOpen({
          gate: brainOpen,
          check: firstImportCheck,
          importRecord: {
            report: (progress) => progressFile?.report(progress),
            end: endImportRecord,
          },
          broadcast: (phase) => composedRuntime.cc1Broadcaster.emitProjectOpen(phase),
          close: () => composed.close(),
          folderGone: reportFolderGone,
          afterCheck: () => {
            if (brainOpen.isClosed()) return;
            importedPages = undefined;
            startSkillUpkeep();
          },
          log,
        });
  const beginWriteOnceOpen = (): (() => void) => {
    if (brainOpen === undefined || brainOpen.phase().phase === 'open') return writesFirst.begin();
    let ended = false;
    let endWrite: (() => void) | undefined;
    void brainOpen.settled.then((settled) => {
      if (settled === 'open' && !ended) endWrite = writesFirst.begin();
    });
    return () => {
      ended = true;
      endWrite?.();
    };
  };
  return {
    ...composed,
    brainSettings,
    lockDir,
    localPrincipal: principal,
    localBrain: local,
    switchBranch: (expected) => local.switchBranch(expected),
    ...(documentNotices === undefined ? {} : { documentNotices }),
    ...(brainOpen === undefined ? {} : { brainOpen }),
    ...(opening === undefined ? {} : { opening }),
    assetStore,
    async fetch(request) {
      if (testHooks !== undefined) {
        const hooked = await testHooks(request);
        if (hooked !== undefined) return hooked;
      }
      if (!mayCommit(request)) return composed.fetch(request);
      const endWrite = beginWriteOnceOpen();
      try {
        const before = projection.commits();
        const response = await composed.fetch(request);
        return projectBeforeEachEvent(response, await projectCommitsSince(before));
      } finally {
        endWrite();
      }
    },
    settleProjection,
    settleStoreWrites: () => projection.settle(PROJECTION_DEADLINE_MS),
  };
}

function finishFirstOpen({
  gate,
  check,
  importRecord,
  broadcast,
  close,
  folderGone,
  afterCheck,
  log,
}: {
  readonly gate: BrainOpenGate;
  readonly check: NonNullable<LocalBrainRuntime['firstImportCheck']>;
  readonly importRecord: { readonly report: LocalImportProgressListener; end(): Promise<void> };
  readonly broadcast: (phase: BrainOpenPhase) => void;
  readonly close: () => Promise<void>;
  readonly folderGone: (gone: BrainFolderGone) => void;
  readonly afterCheck: () => void;
  readonly log: ReturnType<typeof getLogger>;
}): Promise<void> {
  let lastChecking = Number.NEGATIVE_INFINITY;
  gate.onPhase((phase) => {
    if (phase.phase === 'checking') {
      const now = performance.now();
      if (now - lastChecking < OPEN_CHECK_BROADCAST_MS && phase.done < phase.total) return;
      lastChecking = now;
    }
    broadcast(phase);
  });
  const startedAt = performance.now();
  let pages = 0;
  const elapsed = () => ({ durationMs: Math.round(performance.now() - startedAt), pages });
  log.info({}, 'The open is checking its import');
  const opening = (async () => {
    let checked: ReturnType<typeof elapsed>;
    try {
      await check.finish((progress) => {
        importRecord.report(progress);
        if (progress.phase !== 'verifying') return;
        pages = progress.total;
        gate.checking(progress.done, progress.total);
      });
      checked = elapsed();
      afterCheck();
    } catch (error) {
      if (error instanceof ImportCheckError) {
        log.warn(
          { failureCount: error.failureCount, failures: error.failures.length, ...elapsed() },
          'The import check found pages whose stored copy does not match, so the brain takes no changes',
        );
        gate.fail(error.failures, error.failureCount);
      } else if (gate.isClosed()) {
        log.info(elapsed(), 'The import check stopped because the brain closed');
      } else {
        if (error instanceof BrainFolderGoneError)
          folderGone({ folder: error.folder, reason: error.reason });
        log.error(
          { err: error, ...elapsed() },
          'The brain could not finish checking its import, so it closed',
        );
        await close().catch((closeError: unknown) =>
          log.error({ err: closeError }, 'The brain did not close after its import check failed'),
        );
      }
      throw error;
    } finally {
      await importRecord.end();
    }
    await gate.open();
    if (gate.phase().phase === 'open')
      log.info(checked, 'The import passed its check, so the brain is open');
    else log.info(elapsed(), 'The import check stopped because the brain closed');
  })();
  opening.catch(() => undefined);
  return opening;
}

export interface LocalFolderHostOptions
  extends Omit<
      LocalFolderBrainOptions,
      | 'diagnosticsRecord'
      | 'recordingEnabled'
      | 'servesUi'
      | 'serverSkillMoves'
      | 'collabClients'
      | 'serving'
      | 'closing'
    >,
    Pick<
      ServeNodeBrainOptions<LocalFolderBrain>,
      | 'host'
      | 'port'
      | 'startedByBackgroundProcess'
      | 'anyPortIfUnavailable'
      | 'reactShellDistDir'
      | 'devPageOrigin'
      | 'skillsHome'
      | 'onRetireRequested'
      | 'idleShutdownMs'
      | 'onIdle'
      | 'keepaliveGraceMs'
      | 'shutdownTimeoutMs'
    > {
  readonly diagnosticsRecord: DeviceSettingValue<'diagnostics.record'>;
  readonly skipAgedDiagnosticsCleanup?: true;
  readonly localOpCliArgs?: readonly string[];
  readonly agentThreads?: Omit<FolderAgentThreadOptions, 'localOpCliArgs'>;
  readonly machine?: HostMachineOptions;
  readonly backgroundWorkGraceMs?: number;
}

export type ImportAgainEvent =
  | { readonly kind: 'opening'; readonly opening: Promise<void> }
  | { readonly kind: 'failed'; readonly error: unknown };

export interface LocalFolderHost {
  readonly url: string;
  readonly port: number;
  readonly httpServer: Server;
  readonly lockDir: string;
  readonly serverInstanceId: string;
  readonly runtime: BrainRuntime;
  readonly localBrain: LocalBrainRuntime;
  readonly assetStore: AssetStore;
  readonly localPrincipal: Principal;
  readonly opening?: Promise<void>;
  onImportAgain(listener: (event: ImportAgainEvent) => void): () => void;
  close(reason?: ServerExitReason, detail?: ServerExitDetail): Promise<void>;
  settleProjection(budgetMs: number): Promise<boolean>;
}

export async function startLocalFolderHost(
  options: LocalFolderHostOptions,
): Promise<LocalFolderHost> {
  const closeSteps = createCloseSteps(options.onCloseStep);
  const log = getLogger('local-folder-host');
  const brainDir = options.brainDir ?? options.contentDir;
  assertOpenKnowledgeBrain(brainDir);
  const homeDir = hostHomeDir(options);
  const diagnosticsRecord = options.diagnosticsRecord;
  if (diagnosticsRecord && options.skipAgedDiagnosticsCleanup !== true)
    prepareBrainLogsDir(brainDir, {
      home: homeDir,
      runningProjectDirs: runningNamedBrainDirs,
      ...(options.authorityRegistryPath === undefined
        ? {}
        : { authorityRegistryPath: options.authorityRegistryPath }),
    });
  const lockDir = getLocalDir(brainDir);
  const acpRegistry =
    options.agentThreads?.registry ??
    createBrainAcpRegistry({ lockDir, homeDir, log: getLogger('acp-registry') });
  const { onRetireRequested, ...servedOptions } = options;
  const brainServices: Pick<
    ServeNodeBrainOptions<LocalFolderBrain>,
    'onRetireRequested' | 'createAgentThreads'
  > = options.ephemeral === true
    ? {}
    : {
        ...(onRetireRequested === undefined ? {} : { onRetireRequested }),
        createAgentThreads: (brain, address) =>
          createFolderAgentThreads(brain, address, {
            ...options.agentThreads,
            localOpCliArgs: options.localOpCliArgs,
            registry: acpRegistry,
          }),
      };
  let shell: NodeBrainShell | undefined;
  const importedAgain = new WeakSet<LocalFolderBrain>();
  const importAgainListeners = new Set<(event: ImportAgainEvent) => void>();
  const announceImportAgain = (event: ImportAgainEvent) => {
    for (const listener of importAgainListeners) listener(event);
  };
  const retryOpen = async (brain: LocalFolderBrain): Promise<boolean> => {
    const phase = brain.brainOpen?.phase().phase;
    if (phase === 'failed') return shell?.restart() ?? false;
    return phase === 'checking' && importedAgain.has(brain);
  };
  const watchOpening = (brain: LocalFolderBrain, closing: AbortSignal) => {
    const opening = brain.opening?.catch(async (error: unknown) => {
      if (!(error instanceof ImportCheckError) && !closing.aborted) {
        await served
          .close()
          .catch((closeError: unknown) =>
            log.error({ err: closeError }, 'The host did not close after an open failed'),
          );
      }
      throw error;
    });
    opening?.catch(() => undefined);
    return opening;
  };
  const served = await serveNodeBrain<LocalFolderBrain>({
    ...servedOptions,
    diagnosticsRecord,
    ...brainServices,
    lockDir,
    releaseLock: () => undefined,
    telemetryBrainDir: brainDir,
    onRestartFailed: (error) => announceImportAgain({ kind: 'failed', error }),
    createLocalApi: (brain, machineSkills) =>
      createHostLocalApi({
        contentDir: options.contentDir,
        projectDir: brainDir,
        projectId: brain.brainId,
        principal: brain.localPrincipal,
        ...folderBrainOpens(brain),
        acpRegistry,
        mutations: brain.mutations,
        singleFile: options.ephemeral === true,
        runtime: brain.runtime,
        homeDirOverride: homeDir,
        machineSkills,
        brainDocumentId: folderBrainDocumentId(brain),
        ...(brain.localBrain.storage.skillImports === undefined
          ? {}
          : { skillImports: brain.localBrain.storage.skillImports }),
        settleStoreWrites: () => brain.settleStoreWrites(),
        ...folderDocuments(brain),
        ...folderComments(brain),
        ...folderSyncApi(brain),
        ...options.machine,
        brainOpen: { retry: () => retryOpen(brain) },
      }),
    skillsHome: homeDir,
    start: async (started) => {
      const again = shell !== undefined;
      shell = started;
      const brain = await startLocalFolderBrain({
        ...options,
        recordingEnabled: started.recordingEnabled,
        diagnosticsRecord: started.recordingEnabled?.() ?? diagnosticsRecord,
        ...(again ? { onInitialImportStart: undefined } : {}),
        configHomeDir: homeDir,
        servesUi: options.reactShellDistDir !== undefined,
        serverSkillMoves: true,
        collabClients: started.collabClients,
        closing: started.closing,
        ...(started.listener === undefined ? {} : { listener: started.listener }),
        serving: afterGrace(
          started.serving,
          options.backgroundWorkGraceMs ?? BACKGROUND_WORK_GRACE_MS,
        ),
      });
      if (again) {
        importedAgain.add(brain);
        announceImportAgain({
          kind: 'opening',
          opening: watchOpening(brain, started.closing) ?? Promise.resolve(),
        });
      }
      return brain;
    },
  });
  const firstClosing = shell?.closing;
  const opening = firstClosing === undefined ? undefined : watchOpening(served.brain, firstClosing);
  return {
    url: served.url,
    port: served.port,
    httpServer: served.httpServer,
    lockDir,
    get serverInstanceId() {
      return served.brain.serverInstanceId;
    },
    get runtime() {
      return served.brain.runtime;
    },
    get localBrain() {
      return served.brain.localBrain;
    },
    get assetStore() {
      return served.brain.assetStore;
    },
    get localPrincipal() {
      return served.brain.localPrincipal;
    },
    ...(opening === undefined ? {} : { opening }),
    onImportAgain(listener) {
      importAgainListeners.add(listener);
      return () => importAgainListeners.delete(listener);
    },
    close:
      options.ephemeral === true
        ? async (reason, detail) => {
            await closeSteps.run('local.single-file.settle', () =>
              settleSingleFileSession(
                (budgetMs) => served.brain.settleProjection(budgetMs),
                brainDir,
                log,
              ),
            );
            await served.close(reason, detail);
          }
        : served.close,
    settleProjection: (budgetMs) => served.brain.settleProjection(budgetMs),
  };
}

interface StoredEntries {
  readonly dirs: ReadonlySet<string>;
  readonly files: ReadonlySet<string>;
}

interface StoredView {
  folderGraph(): readonly {
    readonly path: string;
    readonly assets?: readonly { readonly path: string }[];
  }[];
  catalogSnapshot?(): readonly {
    readonly name: string;
    readonly suffix: string;
    readonly canonicalPath: string;
  }[];
}

interface IntakeRules {
  isExcluded(relativePath: string): boolean;
  isDirExcluded(relativePath: string): boolean;
  isPathIgnored(relativePath: string): boolean;
}

function parentOf(path: string): string {
  return path.slice(0, Math.max(0, path.lastIndexOf('/')));
}

function storedEntries(view: StoredView): StoredEntries {
  const dirs = new Set<string>(['']);
  const files = new Set<string>();
  const addDir = (path: string): void => {
    for (let at = path; at !== '' && !dirs.has(at); at = parentOf(at)) dirs.add(at);
  };
  const addFile = (path: string): void => {
    files.add(path);
    addDir(parentOf(path));
  };
  for (const folder of view.folderGraph()) {
    addDir(folder.path);
    for (const asset of folder.assets ?? []) addFile(asset.path);
  }
  for (const entry of view.catalogSnapshot?.() ?? []) {
    addFile(`${entry.name}${entry.suffix}`);
    addFile(entry.canonicalPath);
  }
  return { dirs, files };
}

async function unloadedFromDisk(
  contentDir: string,
  paths: readonly string[],
  stored: StoredEntries,
  intake: IntakeRules,
): Promise<boolean> {
  const unloaded = await Promise.all(
    paths.map(async (path) => {
      if (stored.files.has(path)) return false;
      if (!stored.dirs.has(path)) return storeWouldTakeIn(contentDir, path, intake);
      return holdsUnstoredEntry(contentDir, path, stored, intake);
    }),
  );
  return unloaded.includes(true);
}

async function storeWouldTakeIn(
  contentDir: string,
  path: string,
  intake: IntakeRules,
): Promise<boolean> {
  const segments = path.split('/');
  if (segments.some((segment) => segment.includes('\\'))) return false;
  for (let depth = 1; depth <= segments.length; depth++) {
    const prefix = segments.slice(0, depth).join('/');
    let entry: Stats;
    try {
      entry = await lstat(join(contentDir, prefix));
    } catch (error) {
      return !absentOnDisk(error);
    }
    if (!storeTakesIn(prefix, entry, intake)) return false;
    if (depth < segments.length && !entry.isDirectory()) return false;
  }
  return true;
}

async function holdsUnstoredEntry(
  contentDir: string,
  dir: string,
  stored: StoredEntries,
  intake: IntakeRules,
): Promise<boolean> {
  let entries: Dirent[];
  try {
    entries = await readdir(join(contentDir, dir), { withFileTypes: true });
  } catch (error) {
    return !absentOnDisk(error);
  }
  return entries.some((entry) => {
    const path = dir === '' ? entry.name : `${dir}/${entry.name}`;
    return !stored.dirs.has(path) && !stored.files.has(path) && storeTakesIn(path, entry, intake);
  });
}

function absentOnDisk(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT' || isClientPathErrno(error);
}

function storeTakesIn(
  path: string,
  entry: Pick<Dirent, 'isSymbolicLink' | 'isDirectory' | 'isFile'>,
  intake: IntakeRules,
): boolean {
  if (entry.isSymbolicLink() || isReservedBrainStatePath(path)) return false;
  if (entry.isDirectory()) return !isNeverSyncedInboundFolder(path) && !intake.isDirExcluded(path);
  if (!entry.isFile() || isNeverSyncedInboundPath(path)) return false;
  return fileRouteOfName(path) === 'page' ? !intake.isExcluded(path) : !intake.isPathIgnored(path);
}
