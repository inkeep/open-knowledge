import { randomUUID } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import type { ServerInfoBrainCapabilities } from '@inkeep/openknowledge-core';
import { cloudStateDirectoryMode } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import { isResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { fetchWebsiteSkill } from '@inkeep/openknowledge-core/server';
import type { DeviceSettingValue } from '@inkeep/openknowledge-core/settings';
import { BRAIN_SETTINGS, createSettingsService } from '@inkeep/openknowledge-core/settings';
import {
  assertServedWritesGated,
  type BrainAssetInventory,
  type BrainSettingsFamilyContext,
  type BrainSettingsHost,
  brainCallSemantics,
  createBrainAssetInventory,
  createMutationGate,
  createReadOnlyWhileExtension,
  errorResponse,
  type LocalAssets,
  type LocalBrainIdentity,
  LossCaptureRing,
  localPinResolver,
  type MutationGate,
  type Principal,
  type PublicApiRouteLabels,
  ServerShuttingDownError,
  tracedMkdir,
  uploadedItemReads,
} from '@inkeep/openknowledge-server';
import {
  type AccountV1,
  BRAIN_MCP_CONTRACT,
  BRAIN_MCP_CONTRACT_HEADER,
  BRAIN_MCP_ID_HEADER,
  BRAIN_MCP_PATH,
  type BrainNameSource,
  createAuthenticatedBrainMcpHandler,
} from '@inkeep/openknowledge-server/brain-mcp';
import {
  type BrainRuntime,
  type BrainRuntimeOptions,
  createBrainRuntime,
} from '@inkeep/openknowledge-server/brain-runtime';
import {
  createDocExtensions,
  type DocExtensions,
} from '@inkeep/openknowledge-server/doc-extensions';
import {
  type AssetStore,
  getLogger,
  hostNameRulesOf,
  notImplemented,
} from '@inkeep/openknowledge-server/storage-runtime';
import { createSyncHandshakeSpanExtension } from '@inkeep/openknowledge-server/sync-handshake-span-extension';
import { ARCHIVE_OFF } from '@inkeep/openknowledge-sqlite-storage/archive/archive-mode';
import { createBrainSettingsStore } from '@inkeep/openknowledge-sqlite-storage/brain-settings-store';
import type { BrainStorageBundle } from '@inkeep/openknowledge-sqlite-storage/brain-storage';
import { LOCAL_HISTORY_LINEAGE } from '@inkeep/openknowledge-sqlite-storage/history/lineage-policy';
import { sharedWaitingHeadMirror } from '@inkeep/openknowledge-sqlite-storage/link-tables/mirror-wait';
import { readWhenLinkTablesReady } from '@inkeep/openknowledge-sqlite-storage/link-tables/readiness';
import { storedLinkReads } from '@inkeep/openknowledge-sqlite-storage/link-tables/reads';
import { observeLinkTableWrites } from '@inkeep/openknowledge-sqlite-storage/link-tables/writes';
import {
  applyLocalBrainMigrations,
  createBrainStorageProviders,
  ensureLocalPrincipal,
  type NodeBrainDb,
  openNodeSqliteDb,
  parseBrainId,
} from '@inkeep/openknowledge-sqlite-storage/node-storage';
import { createRenameCandidateReader } from '@inkeep/openknowledge-sqlite-storage/persistence/rename-candidates';
import { openRemovedDocsJournal } from '@inkeep/openknowledge-sqlite-storage/removed-docs-journal';
import { createSlideAssetReader } from '@inkeep/openknowledge-sqlite-storage/slides/assets';
import { SlideSourceApi } from '@inkeep/openknowledge-sqlite-storage/slides/source-api';
import type { BrainOpenGate } from './brain-open-gate.ts';
import { createBrowserApi } from './browser-api.ts';
import { type CloseStepObserver, createCloseSteps } from './close-steps.ts';
import { settingsBehindPageRule } from './folder-brain-settings.ts';
import { linkReadWarmer, startLinkUpkeep } from './link-upkeep.ts';
import { listenNodeBrain } from './listener.ts';
import { localOriginRules } from './local-admission.ts';
import { type NativeBindingOptions, nativeBindingFor } from './native-binding.ts';
import {
  boundShutdown,
  brainStoppingResponse,
  isBrainApiRead,
  SHUTDOWN_TIMEOUT_MS,
} from './shutdown.ts';
import { unmatchedApiAnswer } from './unmatched-api.ts';

const MAX_DOC_BYTES = 512 * 1024;
const LINK_WARM_BUDGET_MS = 2_000;
const LINK_WARM_MIRROR_MS = 1_500;
const WRITE_ADVICE_WARM_MS = 50;
const LINK_READ_WAIT = 'host_linkRead_wait';

const UNBOUNDED_RENAME_BUDGET = {
  pages: Number.POSITIVE_INFINITY,
  bytes: Number.POSITIVE_INFINITY,
} as const;

interface BrainCompositionOptions {
  readonly diagnosticsRecord: DeviceSettingValue<'diagnostics.record'>;
  readonly onCloseStep?: CloseStepObserver;
  readonly principalResolver?: BrainRuntimeOptions['principalResolver'];
  readonly localPrincipal?: Principal;
  readonly brainName?: string;
  readonly brain?: BrainNameSource;
  readonly shutdownTimeoutMs?: number;
  readonly maxResidentDocuments?: number;
  readonly linkCandidateCap?: number;
  readonly writeAdviceWarmMs?: number;
  readonly agentSessionOptions?: BrainRuntimeOptions['agentSessionOptions'];
  readonly fetch?: typeof fetch;
  readonly websiteFetch?: typeof fetch;
  readonly serverSkillMoves?: boolean;
  readonly collabClients?: () => number;
  readonly currentBranch?: () => string | undefined;
  readonly folderSyncState?: BrainRuntimeOptions['folderSyncState'];
  readonly legacyConflictRecords?: boolean;
  readonly rebuildBackup?: string;
  readonly setAsideBrainDatabase?: string;
  readonly earlierBrainDatabases?: readonly string[];
  readonly search?: {
    readonly service: NonNullable<BrainRuntimeOptions['searchService']>;
  };
  readonly folderSyncExecution?: BrainRuntimeOptions['folderSyncExecution'];
  readonly folderSyncEnforcement?: BrainRuntimeOptions['folderSyncEnforcement'];
  readonly folderSyncClients?: BrainRuntimeOptions['folderSyncClients'];
}

export interface NodeBrainOptions extends NativeBindingOptions, BrainCompositionOptions {
  readonly databasePath: string;
  readonly brainId: string;
  readonly port?: number;
}

export interface ComposeNodeBrainOptions
  extends BrainCompositionOptions,
    Pick<
      BrainRuntimeOptions,
      | 'admitFromDisk'
      | 'readsAwaitOpen'
      | 'agentWriteDisk'
      | 'collaborationTiming'
      | 'firstEditPages'
      | 'notTextFiles'
      | 'releaseTextSibling'
      | 'restoreDiskAck'
      | 'pageIdentityFallback'
      | 'maintenanceAfter'
      | 'bridgeGuards'
      | 'removedDocs'
      | 'localTrash'
      | 'hostDocuments'
      | 'skillCopies'
      | 'localSkills'
      | 'writeSkillAsset'
      | 'settleProjection'
      | 'skillProvenance'
      | 'localSkillImports'
      | 'recordSkillBaseline'
      | 'writeTargets'
      | 'findSymlink'
      | 'admitContentPath'
      | 'agentThreads'
      | 'localPageEditingLine'
      | 'renamedOnDiskTo'
    > {
  readonly lossCapture?: {
    readonly projectDir: string;
    readonly home: string;
    readonly recordingEnabled?: () => boolean;
  };
  readonly assetInventory?: BrainAssetInventory;
  readonly settleLinks?: () => Promise<void>;
  readonly db: NodeBrainDb;
  readonly storage: BrainStorageBundle;
  readonly brainId: string;
  readonly serverInstanceId: string;
  readonly onDrained?: () => Promise<void>;
  readonly onClosed: () => void | Promise<void>;
  readonly brainSettings?: BrainSettingsHost<BrainSettingsFamilyContext>;
  readonly assets?: LocalAssets;
  readonly localBrain?: LocalBrainIdentity;
  readonly brainMcpPath?: '/mcp' | typeof BRAIN_MCP_PATH;
  readonly singleFile?: boolean;
  readonly docExtensions?: DocExtensions;
  readonly brainOpen?: BrainOpenGate;
}

export type StartNodeBrainOptions = Omit<NodeBrainOptions, 'port'>;

export interface RunningNodeBrain {
  readonly brainId: string;
  readonly serverInstanceId: string;
  readonly runtime: BrainRuntime;
  readonly principalResolver: BrainRuntimeOptions['principalResolver'];
  readonly publicApiRoutes: PublicApiRouteLabels;
  readonly mutations: MutationGate;
  readonly settleLinks: () => Promise<void>;
  readonly closed: Promise<void>;
  readonly assets?: LocalAssets;
  readonly brainMcpPath: string | null;
  fetch(request: Request): Promise<Response>;
  bindAccountApi(api: AccountV1): void;
  close(): Promise<void>;
}

function compositionOf(options: BrainCompositionOptions) {
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? SHUTDOWN_TIMEOUT_MS;
  if (!Number.isSafeInteger(shutdownTimeoutMs) || shutdownTimeoutMs < 1)
    throw new Error('shutdownTimeoutMs must be a positive safe integer');
  const maxResidentDocuments = options.maxResidentDocuments ?? 64;
  if (!Number.isSafeInteger(maxResidentDocuments) || maxResidentDocuments < 1)
    throw new Error('maxResidentDocuments must be a positive safe integer');
  const localPrincipal = options.localPrincipal;
  const principalResolver =
    options.principalResolver ??
    (localPrincipal ? localPinResolver(() => localPrincipal) : undefined);
  if (!principalResolver) throw new Error('A principal resolver or local principal is required');
  const origins = localPrincipal ? localOriginRules() : undefined;
  return {
    shutdownTimeoutMs,
    maxResidentDocuments,
    principalResolver,
    isOriginAllowed: origins?.isOriginAllowed,
    admitApiOrigin: origins?.admitApiOrigin,
    isMcpOriginAllowed: origins?.isMcpOriginAllowed,
    mcpOriginRefusal: origins?.mcpOriginRefusal,
  };
}

async function storedBrainId(db: NodeBrainDb, requestedId: string): Promise<string> {
  const trimmed = requestedId.trim();
  const legacyKey = trimmed.toLowerCase();
  if (legacyKey === requestedId || !isResourceId('brain', trimmed)) return requestedId;
  const { rows } = await db.query<{ id: string }>(
    'SELECT brain_id AS id FROM brains WHERE brain_id IN (?, ?) ORDER BY brain_id = ? DESC LIMIT 1',
    [requestedId, legacyKey, requestedId],
  );
  return rows[0]?.id ?? requestedId;
}

export async function startNodeBrain(options: StartNodeBrainOptions): Promise<RunningNodeBrain> {
  const closeSteps = createCloseSteps(options.onCloseStep);
  const requestedBrainId = parseBrainId(options.brainId);
  compositionOf(options);
  if (!options.databasePath.trim() || options.databasePath === ':memory:')
    throw new Error('A persistent database path is required');
  const nativeBinding = nativeBindingFor(options);
  const databasePath = resolve(options.databasePath);
  await tracedMkdir(dirname(databasePath), {
    recursive: true,
    mode: cloudStateDirectoryMode(dirname(databasePath)),
  });
  const db = openNodeSqliteDb(databasePath, { nativeBinding });
  try {
    await applyLocalBrainMigrations(db);
    const brainId = await storedBrainId(db, requestedBrainId);
    const storage = await createBrainStorageProviders({
      archive: ARCHIVE_OFF,
      db,
      brainId,
      holderId: randomUUID(),
      localDiskNameRules: hostNameRulesOf(process.platform),
      historyLineage: LOCAL_HISTORY_LINEAGE,
    });
    return await composeNodeBrain({
      ...options,
      db,
      storage,
      brainId,
      serverInstanceId: randomUUID(),
      onClosed: () => closeSteps.runSync('brain.database.close', () => db.close()),
    });
  } catch (error) {
    closeSteps.runSync('brain.startup.database.close', () => db.close());
    throw error;
  }
}

function hostBrainCapabilities(
  options: Pick<ComposeNodeBrainOptions, 'admitFromDisk'>,
): ServerInfoBrainCapabilities {
  return { localFs: options.admitFromDisk !== undefined, localGit: false };
}

export async function composeNodeBrain(
  options: ComposeNodeBrainOptions,
): Promise<RunningNodeBrain> {
  const closeSteps = createCloseSteps(options.onCloseStep);
  const { db, brainId, serverInstanceId, localPrincipal, storage } = options;
  const {
    shutdownTimeoutMs,
    maxResidentDocuments,
    principalResolver,
    isOriginAllowed,
    admitApiOrigin,
    isMcpOriginAllowed,
    mcpOriginRefusal,
  } = compositionOf(options);
  if (options.assets !== undefined && options.principalResolver !== undefined)
    throw new Error(
      'Local assets answer only the local principal, so they cannot compose with a principal resolver',
    );
  const acceptLocalAlias = true;
  const { brainOpen } = options;
  const mutations = createMutationGate({ runWithinWriteWaitBudget: (write) => write() }, brainOpen);
  const abandonedWork = new Set<Promise<void>>();
  let runtime: BrainRuntime | undefined;
  const releaseOnFailure: (() => unknown)[] = [];
  try {
    if (options.localPrincipal) await ensureLocalPrincipal(db, options.localPrincipal);
    const brainSettings =
      options.brainSettings ??
      (admitApiOrigin === undefined
        ? undefined
        : {
            ...settingsBehindPageRule(
              createSettingsService({
                settings: BRAIN_SETTINGS,
                store: createBrainSettingsStore({ db, brainId }),
              }),
              admitApiOrigin,
            ),
            afterStored: () => runtime?.cc1Broadcaster.signal('settings'),
          });
    const removedDocs =
      options.removedDocs ??
      (await openRemovedDocsJournal(db, brainId, {
        isNamed: (name) => storage.docRegistry.idForName(name) !== undefined,
      }));
    const docExtensions = options.docExtensions ?? createDocExtensions();
    const linkTableWrites = observeLinkTableWrites();
    const stopLinkTableWrites = db.onWrites(linkTableWrites.committed);
    releaseOnFailure.push(stopLinkTableWrites);
    const linkUpkeep =
      options.settleLinks === undefined
        ? startLinkUpkeep({ db, closeBudgetMs: Math.floor(shutdownTimeoutMs / 2) })
        : { settle: options.settleLinks, close: async () => undefined };
    releaseOnFailure.push(() => linkUpkeep.close());
    const warmLinksOnceOpen = linkReadWarmer({
      mirrorWaitingPages: sharedWaitingHeadMirror(db, LINK_WARM_MIRROR_MS),
      settle: () => linkUpkeep.settle(),
      budgetMs: LINK_WARM_BUDGET_MS,
    });
    const warmLinks = async () => {
      await brainOpen?.waitToRead({ operationId: LINK_READ_WAIT });
      await warmLinksOnceOpen();
    };
    const writeAdviceWarmMs = options.writeAdviceWarmMs ?? WRITE_ADVICE_WARM_MS;
    const warmLinksForWriteAdvice = linkReadWarmer({
      mirrorWaitingPages: sharedWaitingHeadMirror(db, writeAdviceWarmMs),
      settle: () => linkUpkeep.settle(),
      budgetMs: writeAdviceWarmMs,
    });
    const ownedAssetInventory =
      options.assetInventory === undefined
        ? createBrainAssetInventory({
            folderGraph: () => storage.docRegistry.folderGraph(),
            onChange: (listener) => storage.docRegistry.onChange(listener),
          })
        : undefined;
    if (ownedAssetInventory) releaseOnFailure.push(() => ownedAssetInventory.close());
    const onClosed = async () => {
      stopLinkTableWrites();
      ownedAssetInventory?.close();
      await options.onClosed();
    };
    const websiteTransport = { fetch: options.websiteFetch ?? fetchWebsiteSkill };
    runtime = await createBrainRuntime({
      docExtensions,
      websiteTransport,
      projectId: brainId,
      acceptLocalAlias,
      storage,
      serverInstanceId,
      maxResidentDocuments,
      shutdownTimeoutMs: Math.max(1, Math.floor((shutdownTimeoutMs * 4) / 5)),
      maxDocBytes: MAX_DOC_BYTES,
      ...(options.localPageEditingLine === true ? { localPageEditingLine: true } : {}),
      ...(options.renamedOnDiskTo === undefined
        ? {}
        : { renamedOnDiskTo: options.renamedOnDiskTo }),
      ...(options.linkCandidateCap === undefined
        ? {}
        : { linkCandidateCap: options.linkCandidateCap }),
      principalResolver,
      isOriginAllowed,
      ...(admitApiOrigin === undefined ? {} : { admitApiOrigin }),
      agentSessionOptions: options.agentSessionOptions,
      ...(options.writeTargets === undefined ? {} : { writeTargets: options.writeTargets }),
      ...(options.findSymlink === undefined ? {} : { findSymlink: options.findSymlink }),
      ...(options.admitContentPath === undefined
        ? {}
        : { admitContentPath: options.admitContentPath }),
      recordAgentEffects: true,
      servesUnstampedBuiltinSkill: true,
      ...(options.agentThreads === undefined ? {} : { agentThreads: options.agentThreads }),
      assetInventory: options.assetInventory ?? ownedAssetInventory,
      storedLinkSource: {
        ...storedLinkReads(db, brainId, (brainDb, read) =>
          readWhenLinkTablesReady(brainDb, read, warmLinks),
        ),
        readForWriteAdvice: storedLinkReads(db, brainId, (brainDb, read) =>
          readWhenLinkTablesReady(brainDb, read, warmLinksForWriteAdvice),
        ).read,
        onChange: linkTableWrites.onCommitted,
      },
      renameCandidateReader: createRenameCandidateReader({
        db,
        registry: storage.docRegistry,
        warm: warmLinks,
      }),
      renameCandidateBudget: UNBOUNDED_RENAME_BUDGET,
      ...(brainSettings === undefined ? {} : { brainSettings }),
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(options.admitFromDisk === undefined ? {} : { admitFromDisk: options.admitFromDisk }),
      ...(options.readsAwaitOpen === undefined ? {} : { readsAwaitOpen: options.readsAwaitOpen }),
      ...(options.agentWriteDisk === undefined ? {} : { agentWriteDisk: options.agentWriteDisk }),
      ...(options.collaborationTiming === undefined
        ? {}
        : { collaborationTiming: options.collaborationTiming }),
      ...(options.firstEditPages === undefined ? {} : { firstEditPages: options.firstEditPages }),
      ...(options.notTextFiles === undefined ? {} : { notTextFiles: options.notTextFiles }),
      ...(options.releaseTextSibling === undefined
        ? {}
        : { releaseTextSibling: options.releaseTextSibling }),
      ...(options.hostDocuments === undefined ? {} : { hostDocuments: options.hostDocuments }),
      ...(options.skillCopies === undefined ? {} : { skillCopies: options.skillCopies }),
      ...(options.localSkills === undefined ? {} : { localSkills: options.localSkills }),
      ...(options.writeSkillAsset === undefined
        ? {}
        : { writeSkillAsset: options.writeSkillAsset }),
      ...(options.settleProjection === undefined
        ? {}
        : { settleProjection: options.settleProjection }),
      ...(options.assets === undefined ? {} : { skillAssetReads: options.assets.store }),
      ...(options.skillProvenance === undefined
        ? {}
        : { skillProvenance: options.skillProvenance }),
      ...(options.localSkillImports === undefined
        ? {}
        : { localSkillImports: options.localSkillImports }),
      ...(options.recordSkillBaseline === undefined
        ? {}
        : { recordSkillBaseline: options.recordSkillBaseline }),
      removedDocs,
      ...(options.restoreDiskAck === undefined ? {} : { restoreDiskAck: options.restoreDiskAck }),
      ...(options.pageIdentityFallback === undefined
        ? {}
        : { pageIdentityFallback: options.pageIdentityFallback }),
      ...(options.maintenanceAfter === undefined
        ? {}
        : { maintenanceAfter: options.maintenanceAfter }),
      ...(options.bridgeGuards === undefined ? {} : { bridgeGuards: options.bridgeGuards }),
      ...(options.lossCapture && (options.diagnosticsRecord || options.lossCapture.recordingEnabled)
        ? { lossRing: new LossCaptureRing(options.lossCapture) }
        : {}),
      ...(options.localTrash === undefined ? {} : { localTrash: options.localTrash }),
      ...(options.folderSyncExecution === undefined
        ? {}
        : { folderSyncExecution: options.folderSyncExecution }),
      ...(options.folderSyncEnforcement === undefined
        ? {}
        : { folderSyncEnforcement: options.folderSyncEnforcement }),
      ...(options.folderSyncClients === undefined
        ? {}
        : { folderSyncClients: options.folderSyncClients }),
      ...(options.collabClients === undefined ? {} : { collabClients: options.collabClients }),
      ...(options.currentBranch === undefined ? {} : { currentBranch: options.currentBranch }),
      ...(options.folderSyncState === undefined
        ? {}
        : { folderSyncState: options.folderSyncState }),
      ...(options.assets === undefined
        ? {}
        : { assetSurface: { upload: true, uploadLimits: options.assets.uploads.limits } }),
      servesComments: options.singleFile !== true,
      serverSkillMoves: options.serverSkillMoves === true,
      singleFilePreview: options.singleFile === true,
      ...(options.legacyConflictRecords === undefined
        ? {}
        : { legacyConflictRecords: options.legacyConflictRecords }),
      unmatchedApi: unmatchedApiAnswer,
      ...(options.rebuildBackup === undefined ? {} : { rebuildBackup: options.rebuildBackup }),
      ...(options.setAsideBrainDatabase === undefined
        ? {}
        : { setAsideBrainDatabase: options.setAsideBrainDatabase }),
      ...(options.earlierBrainDatabases === undefined
        ? {}
        : { earlierBrainDatabases: options.earlierBrainDatabases }),
      brainCapabilities: hostBrainCapabilities(options),
      publicApiSemantics: brainCallSemantics(mutations, {
        singleFile: options.singleFile === true,
      }),
      onAbandonedPublicApiWork: (work) => {
        const settled = work.then(
          () => undefined,
          () => undefined,
        );
        abandonedWork.add(settled);
        void settled.then(() => abandonedWork.delete(settled));
      },
      ...(options.search === undefined ? {} : { searchService: options.search.service }),
      ...(brainOpen === undefined
        ? {}
        : { projectOpen: () => brainOpen.clientPhase(), writeAdmission: brainOpen }),
    });
    runtime.hocuspocus.configuration.extensions.push(createSyncHandshakeSpanExtension());
    if (brainOpen !== undefined)
      runtime.hocuspocus.configuration.extensions.push(
        createReadOnlyWhileExtension(() => brainOpen.clientPhase().phase === 'open'),
      );
    const assetStore: AssetStore = options.assets?.store ?? {
      put: () => notImplemented('assetStore', 'put'),
      head: () => notImplemented('assetStore', 'head'),
      delete: () => notImplemented('assetStore', 'delete'),
      get: () => notImplemented('assetStore', 'get'),
    };
    const browser = createBrowserApi({
      db,
      brainId,
      slideSource: new SlideSourceApi({
        brainId,
        storage,
        readAssets: createSlideAssetReader(storage.docRegistry, assetStore),
      }),
      brainName: options.brainName,
      serverSkillMoves: options.serverSkillMoves === true && runtime.skillStores !== undefined,
      singleFile: options.singleFile === true,
      ...(options.search === undefined ? {} : { search: options.search }),
      runtime,
      principalResolver,
      isOriginAllowed,
      ...(admitApiOrigin === undefined ? {} : { admitOrigin: admitApiOrigin }),
      ...(options.localBrain === undefined ? {} : { localBrain: options.localBrain }),
      ...(options.assets === undefined ? {} : { uploads: options.assets.uploads }),
      ...(localPrincipal === undefined
        ? {}
        : {
            localIdentity: {
              id: localPrincipal.id,
              displayName: localPrincipal.displayName,
              displayEmail: localPrincipal.displayEmail,
              source: localPrincipal.source,
            },
          }),
    });
    assertServedWritesGated(mutations, runtime.servedPublicApi, browser.servedPublicApi);
    let accountApi: AccountV1 | undefined;
    const mcp = createAuthenticatedBrainMcpHandler(runtime, {
      projectId: brainId,
      versionFloor: null,
      accountV1: () => accountApi,
      storage,
      assetStore,
      ...(options.brainMcpPath === BRAIN_MCP_PATH
        ? { shellSessions: runtime.application.sessionManager }
        : {}),
      ...(options.assets === undefined
        ? {}
        : {
            uploads: options.assets.mcpUploads(
              uploadedItemReads({
                namespace: storage.namespaceRepository,
                items: runtime.fileItems,
                registry: storage.docRegistry,
                documentItem: runtime.documentItem,
                projectId: brainId,
              }),
            ),
          }),
      publicApi: browser.publicApi,
      comments: options.localPrincipal
        ? {
            workspaceId: brainId,
            providers: browser.comments,
            resolveDocPath: (path) => {
              const resolved = storage.docRegistry.resolvePath(path);
              return resolved.ok ? resolved.id : undefined;
            },
          }
        : undefined,
      maxDocBytes: MAX_DOC_BYTES,
      version: '0.0.0',
      principalResolver,
      isOriginAllowed: isMcpOriginAllowed,
      originRefusalDetail: options.brainMcpPath === BRAIN_MCP_PATH ? mcpOriginRefusal : undefined,
      responseHeaders: {
        [BRAIN_MCP_CONTRACT_HEADER]: BRAIN_MCP_CONTRACT,
        [BRAIN_MCP_ID_HEADER]: brainId,
      },
      ...(options.brain ? { project: options.brain } : {}),
    });

    const brain = runtime;
    const assets = options.assets;
    const brainMcpPath = options.singleFile === true ? null : (options.brainMcpPath ?? '/mcp');
    const shutdown = new AbortController();
    const requests = new Set<Promise<unknown>>();
    let closePromise: Promise<void> | undefined;
    const { promise: closed, resolve: resolveClosed } = Promise.withResolvers<void>();
    return {
      closed,
      runtime: brain,
      principalResolver,
      publicApiRoutes: browser.publicApi.servedPublicApi,
      mutations,
      brainMcpPath,
      settleLinks: () => linkUpkeep.settle(),
      ...(assets === undefined
        ? {}
        : {
            assets: {
              ...assets,
              async handle(request, response) {
                const handler = assets.handlerFor(request);
                if (handler === undefined) return false;
                if (closePromise) {
                  errorResponse(
                    response,
                    503,
                    'urn:openknowledge:error:concurrent-operation',
                    'The server is shutting down.',
                    { handler, extraHeaders: { connection: 'close' } },
                  );
                  return true;
                }
                const pending = assets.handle(request, response);
                requests.add(pending);
                try {
                  return await pending;
                } finally {
                  requests.delete(pending);
                }
              },
            },
          }),
      fetch: async (request: Request) => {
        if (closePromise) return brainStoppingResponse(request);
        const path = new URL(request.url).pathname;
        const isMcp = path === brainMcpPath;
        const admitted = new Request(request, {
          signal:
            isMcp || isBrainApiRead(request.method, path)
              ? AbortSignal.any([request.signal, shutdown.signal])
              : request.signal,
        });
        const pending = isMcp ? mcp(admitted) : browser.fetch(admitted);
        requests.add(pending);
        try {
          return await pending;
        } finally {
          requests.delete(pending);
        }
      },
      brainId,
      serverInstanceId,
      bindAccountApi(api) {
        accountApi = api;
      },
      close() {
        closePromise ??= (async () => {
          closeSteps.runSync('brain.requests.abort', () =>
            shutdown.abort(new ServerShuttingDownError()),
          );
          if (brainOpen !== undefined)
            closeSteps.runSync('brain.open-gate.close', () => brainOpen.close());
          const mutationDrain = closeSteps.run('brain.mutations.close', () => mutations.close());
          const errors: unknown[] = [];
          const first = Promise.withResolvers<never>();
          const collect = (error: unknown, step: string) => {
            errors.push(error);
            getLogger('node-brain').warn(
              { err: error, step },
              'A shutdown step failed while closing the brain',
            );
          };
          const chain = (async () => {
            const run = async (label: string, name: string, step: () => Promise<void>) => {
              const completion = closeSteps.run(name, step);
              const settled = completion.then(
                () => undefined,
                (error: unknown) => collect(error, label),
              );
              try {
                await boundShutdown(settled, label, shutdownTimeoutMs);
              } catch (error) {
                collect(error, label);
                first.reject(error);
              }
              await settled;
            };
            await run('Mutation drain', 'brain.mutation-drain', () => mutationDrain);
            await run('Request drain', 'brain.request-drain', async () => {
              await Promise.allSettled(requests);
              while (abandonedWork.size > 0) await Promise.all(abandonedWork);
            });
            await run('Local teardown', 'brain.local-teardown', async () => {
              await closeSteps.run('brain.link-upkeep.close', () => linkUpkeep.close());
              await closeSteps.run('brain.on-drained', () => options.onDrained?.());
            });
            await run('Brain shutdown', 'brain.shutdown', async () => {
              try {
                await closeSteps.run('brain.runtime.destroy', () => brain.destroy());
              } catch (error) {
                collect(error, 'Brain shutdown');
              }
              try {
                await closeSteps.run('brain.on-closed', onClosed);
              } catch (error) {
                collect(error, 'Brain shutdown');
              } finally {
                closeSteps.runSync('brain.closed.resolve', resolveClosed);
              }
            });
            if (errors.length === 1) throw errors[0];
            if (errors.length > 1) throw new AggregateError(errors, 'Node brain shutdown failed');
          })();
          await Promise.race([chain, first.promise]);
        })();
        return closePromise;
      },
    };
  } catch (error) {
    await closeSteps
      .run('brain.startup.runtime.destroy', () => runtime?.destroy())
      .catch((teardown: unknown) =>
        getLogger('node-brain').warn(
          { err: teardown },
          'Teardown after a failed brain composition failed',
        ),
      );
    for (const release of releaseOnFailure.reverse())
      await closeSteps.run('brain.startup.release', release);
    throw error;
  }
}

export async function bootNodeBrain(options: NodeBrainOptions) {
  const closeSteps = createCloseSteps(options.onCloseStep);
  const port = options.port ?? 0;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid port');
  const brain = await startNodeBrain(options);
  try {
    const host = await listenNodeBrain(brain, port, options.shutdownTimeoutMs);
    let closePromise: Promise<void> | undefined;
    return {
      url: host.url,
      brainId: brain.brainId,
      serverInstanceId: brain.serverInstanceId,
      bindAccountApi: (api: AccountV1) => brain.bindAccountApi(api),
      close() {
        closePromise ??= (async () => {
          const errors: unknown[] = [];
          try {
            await closeSteps.run('host.listener.close', () => host.close());
          } catch (error) {
            errors.push(error);
          }
          try {
            await closeSteps.run('host.brain.close', () => brain.close());
          } catch (error) {
            errors.push(error);
          }
          if (errors.length) throw new AggregateError(errors, 'Node host shutdown failed');
        })();
        return closePromise;
      },
    };
  } catch (error) {
    await closeSteps.run('host.startup.brain.close', () => brain.close());
    throw error;
  }
}

export type NodeBrain = Awaited<ReturnType<typeof bootNodeBrain>>;
