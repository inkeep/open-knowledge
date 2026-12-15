import { Document, type Hocuspocus } from '@hocuspocus/server';
import { LINK_CANDIDATE_PAGE_CAP } from '@inkeep/openknowledge-core';
import type { AgentSessionManager } from './agent-sessions.ts';
import type { AgentWriteDisk } from './agent-write-disk.ts';
import type { NormalizedSummary } from './agent-write-summary.ts';
import {
  assertBrainMutationAuthority,
  type BrainActionAccess,
  type BrainActionAuthority,
  bindBrainActionMethods,
} from './brain-action-authority.ts';
import {
  acquireDocumentAdmission,
  admissionRefusalOf,
  admitResidentDocument,
  documentNameKeys,
  withDocumentAdmission,
} from './brain-admission.ts';
import type { BrainAssetInventory } from './brain-asset-inventory.ts';
import {
  type BrainEditKind,
  type BrainEditRequest,
  type BrainResidentCapacity,
  createMissingBrainDocument,
  editBrainDocument,
  editBrainDocumentWithSource,
  editResponse,
} from './brain-editing.ts';
import { type BrainRollbackRequest, rollbackBrainDocument } from './brain-history.ts';
import {
  brainResidentUnload,
  createBrainLifecycle,
  type ResidentClosing,
} from './brain-lifecycle.ts';
import type { ImportedFileUpload } from './brain-pages/import.ts';
import { type BrainUndoRequest, undoBrainDocument } from './brain-undo.ts';
import type { BrainWorkBudget } from './brain-work-budget.ts';
import type { BrainDerivedViewChannel, CC1SignalScope } from './cc1-broadcast.ts';
import { type DocExtensions, splitDocFilename } from './doc-extensions.ts';
import {
  type AdmissionKey,
  type AdmissionOwner,
  type DocumentAdmission,
  namespaceAdmissionKey,
} from './document-admission.ts';
import type { PageOverTextSibling, PageOverTextSiblingResult } from './document-to-stored-file.ts';
import type { RecentlyRemovedDocs } from './recently-removed-docs.ts';
import { endedResident } from './resident-binding.ts';
import type { ContentPathAdmission } from './server-content-policy.ts';
import type { SearchService } from './services/search.ts';
import { createStoreDuplicate } from './services/store-duplicate.ts';
import type { StoreRenameResult } from './services/store-file-ops.ts';
import {
  type RenameCandidateBudget,
  rewriteStoreRenameReferences,
  storeRenameReferenceDeps,
  tallyStoreRenameReferences,
} from './services/store-rename-references.ts';
import { INTERNAL_BUNDLE_SKILL_NAMES } from './skill-bundles.ts';
import { createSkillCatalog } from './skills-served/catalog.ts';
import { type NamedDocument, StageDocument } from './stage-document.ts';
import { createDocumentCorpusReadService } from './storage/document-corpus-read-service.ts';
import {
  createDocumentReadService,
  lifecycleFromDocumentMap,
} from './storage/document-read-service.ts';
import {
  type AgentDirectWrite,
  type AgentLiveRoute,
  type AgentWriteAttribution,
  type AgentWriteAuthorization,
  type AgentWriteContext,
  type AssetStore,
  type CollaborationPersistence,
  type DocDeleteEntry,
  type DocDeleteRequest,
  type DocFileSuffix,
  type DocFolderCreateRequest,
  type DocRegistry,
  type DocRenameRequest,
  type DocRestorePlan,
  type DocRestoreRequest,
  type DocTombstone,
  type ExecCatalogPlan,
  type ExecCatalogRequest,
  type HistoryStore,
  RENAME_CANDIDATE_BYTE_BUDGET,
  type RenameCandidateReader,
  type SegmentRefusalCause,
  unloadResidents,
} from './storage/providers.ts';
import { storedTextReader } from './storage/stored-text-reader.ts';
import {
  type StoredFileToDocumentRequest,
  swapStoredFileForDocument,
} from './stored-file-to-document.ts';
import type { StoredFileCaller, StoredFileWrite, StoredFileWriteResult } from './stored-files.ts';
import type { SymlinkFinder } from './symlinked-path-refusal.ts';
import {
  type LocalWriteTargets,
  registryWriteAdvisoryTargets,
  withLocalWriteTargets,
} from './write-advisory-links.ts';

export type { BrainRollbackRequest } from './brain-history.ts';

export type BrainContentWrite = (document: NamedDocument, write?: AgentWriteContext) => void;

export function writeBrainContent(
  persistence: Pick<CollaborationPersistence, 'captureAgentWrite'>,
  session: { dc: { document: Document }; origin: unknown },
  documentName: string,
  attribution: AgentWriteAttribution,
  mutate: BrainContentWrite,
  authority?: BrainActionAuthority,
  onCommitted?: AgentDirectWrite['onCommitted'],
  liveRoute?: AgentLiveRoute,
): Promise<void> | undefined {
  if (persistence.captureAgentWrite) {
    const authorization: AgentWriteAuthorization = authority
      ? { authority, createStage: () => new StageDocument(documentName) }
      : { authority: undefined, createStage: () => new StageDocument(documentName) };
    return persistence.captureAgentWrite({
      document: session.dc.document,
      origin: session.origin,
      documentName,
      attribution,
      mutate: (document, write) => {
        if (!(document instanceof Document || document instanceof StageDocument))
          throw new TypeError('Project content writes require a named collaboration document.');
        mutate(document, write);
      },
      ...(liveRoute === undefined ? {} : { liveRoute }),
      ...authorization,
      onCommitted,
    });
  }
  assertBrainMutationAuthority(authority);
  session.dc.document.transact(() => mutate(session.dc.document), session.origin);
  onCommitted?.();
  return undefined;
}

interface BrainApplicationBaseOptions {
  docExtensions: DocExtensions;
  assetStore?: Pick<AssetStore, 'get'>;
  searchService?: SearchService;
  hocuspocus: Hocuspocus;
  sessionManager: AgentSessionManager;
  docRegistry: DocRegistry;
  persistence: CollaborationPersistence;
  historyStore: HistoryStore;
  recentlyRemovedDocs: RecentlyRemovedDocs | undefined;
  removeDerivedDocument?: (name: string) => void | Promise<void>;
  closeDocuments?: (names: string[], status: 'renamed' | 'deleted-upstream') => Promise<unknown>;
  signal?: (channel: BrainDerivedViewChannel, scope?: CC1SignalScope) => void;
  onDocumentsDeleted?: (deleted: readonly DocDeleteEntry[]) => Promise<void>;
  readOptions?: Pick<Parameters<typeof createDocumentReadService>[0], 'lifecycleOf'>;
  admitFromDisk?: Parameters<typeof createDocumentReadService>[0]['admitFromDisk'];
  maxDocBytes?: number;
  linkCandidateCap?: number;
  renameCandidateBudget?: RenameCandidateBudget;
  renameCandidateReader?: RenameCandidateReader;
  workBudget?: BrainWorkBudget;
  residentCapacity: BrainResidentCapacity | undefined;
  resolveEmbed?: (basename: string, sourcePath: string) => string | null;
  assetResolvers?: Pick<BrainAssetInventory, 'resolveWikiFile' | 'resolveFileByBasename'>;
  recordAgentEffects?: boolean;
  servesUnstampedBuiltinSkill?: boolean;
  readOnlySkillNames?: ReadonlySet<string>;
  agentWriteDisk?: AgentWriteDisk;
  writeTargets?: LocalWriteTargets;
  admitsWrite?: (document: Document, name: string) => boolean;
  segmentRefusalCause?: (document: Document) => SegmentRefusalCause | undefined;
  renamedOnDiskTo?: (name: string) => string | undefined;
  residentClosing?: ResidentClosing;
  uploadFile?: ImportedFileUpload;
  placePageOverTextSibling?: (
    page: PageOverTextSibling,
    caller: StoredFileCaller,
  ) => Promise<PageOverTextSiblingResult>;
  releaseTextSibling?: (pagePath: string) => Promise<boolean>;
  writeStoredFile?: (
    write: StoredFileWrite,
    caller: StoredFileCaller,
  ) => Promise<StoredFileWriteResult>;
  findSymlink?: SymlinkFinder;
  admitContentPath?: ContentPathAdmission;
}

type BrainResidentAdmissionOptions =
  | {
      admission: DocumentAdmission;
      retireStaleResident: (name: string, document: Document) => Promise<void>;
    }
  | { admission?: undefined; retireStaleResident?: never };

export type BrainApplicationOptions = BrainApplicationBaseOptions & BrainResidentAdmissionOptions;

export function createBrainApplication(options: BrainApplicationOptions) {
  const {
    docExtensions,
    hocuspocus,
    sessionManager,
    docRegistry,
    persistence,
    historyStore,
    resolveEmbed,
    assetResolvers,
    admission,
    writeTargets,
  } = options;
  const ended =
    persistence.residentLifetimes === undefined
      ? undefined
      : endedResident(persistence.residentLifetimes);
  const residentAdmission = options.admission === undefined ? undefined : options;
  const admitResident =
    residentAdmission &&
    ((name: string, document: Document, owner?: AdmissionOwner) =>
      admitResidentDocument(
        residentAdmission.admission,
        hocuspocus,
        name,
        document,
        residentAdmission.retireStaleResident,
        owner,
        ended,
      ));
  const documentReadService = createDocumentReadService({
    docExtensions,
    hocuspocus,
    docRegistry,
    collaborationPersistence: persistence,
    ...(options.readOptions ?? {
      lifecycleOf: (document) => (document === null ? null : lifecycleFromDocumentMap(document)),
    }),
    ...(options.admitFromDisk === undefined ? {} : { admitFromDisk: options.admitFromDisk }),
  });
  const documentCorpusReadService = createDocumentCorpusReadService({
    collaborationPersistence: persistence,
  });
  const linkCandidateCap = options.linkCandidateCap ?? LINK_CANDIDATE_PAGE_CAP;
  const renameCandidateBudget: RenameCandidateBudget = options.renameCandidateBudget ?? {
    pages: linkCandidateCap,
    bytes: RENAME_CANDIDATE_BYTE_BUDGET,
  };
  const renameReferenceDeps = storeRenameReferenceDeps({
    docExtensions,
    docRegistry,
    persistence,
    documents: hocuspocus.documents,
    candidates: {
      readStoredHeadsCapped: (cap) => documentCorpusReadService.readStoredHeadsCapped(cap),
      linkCandidateCap,
      renameBudget: renameCandidateBudget,
      ...(options.renameCandidateReader === undefined
        ? {}
        : { fencedCandidates: options.renameCandidateReader }),
    },
    ...(admission === undefined
      ? {}
      : {
          admit: (names: readonly string[]) =>
            acquireDocumentAdmission(
              admission,
              undefined,
              names.flatMap((name) => documentNameKeys(docExtensions, admission, name)),
            ),
        }),
    unloadResidents: (unsettled) =>
      unloadResidents(
        {
          open: async (name) => hocuspocus.documents.get(name),
          unload: brainResidentUnload(hocuspocus, sessionManager, options.residentClosing),
        },
        unsettled,
      ),
  });
  const lifecycle = createBrainLifecycle({
    ...options,
    exactCreateNames: true,
    ...(persistence.linkRenameWindows === undefined
      ? {}
      : { linkRenameWindows: persistence.linkRenameWindows }),
    tallyReferences:
      renameReferenceDeps &&
      ((input, renamedAssets, renamedFolders) =>
        tallyStoreRenameReferences(renameReferenceDeps, input, renamedAssets, renamedFolders)),
    rewriteReferences:
      renameReferenceDeps &&
      ((
        mappings,
        renamedAssets,
        renamedFolders,
        attribution,
        authority,
        keepOwnLinks,
        onUncaptured,
      ) =>
        rewriteStoreRenameReferences(
          renameReferenceDeps,
          mappings,
          renamedAssets,
          renamedFolders,
          attribution,
          authority,
          keepOwnLinks,
          onUncaptured,
        )),
  });
  const rename = lifecycle.rename;
  function buildDuplicatePath() {
    const { runExecCommit } = docRegistry;
    const { commitStagedWrites } = persistence;
    if (!runExecCommit || !commitStagedWrites) return undefined;
    return createStoreDuplicate({
      registry: {
        idForName: (name) => docRegistry.idForName(name),
        folderGraph: () => docRegistry.folderGraph(),
        catalogSnapshot: () => docRegistry.catalogSnapshot?.() ?? [],
        clashingSibling: (path) => docRegistry.clashingSibling?.(path),
        runExecCommit: <T>(
          commit: (plan: ExecCatalogPlan) => Promise<T>,
          request: ExecCatalogRequest,
        ) => runExecCommit.call(docRegistry, commit, request) as Promise<T>,
      },
      readService: documentReadService,
      persistence: { commitStagedWrites: (commit) => commitStagedWrites.call(persistence, commit) },
      ...(admission === undefined
        ? {}
        : {
            admit: (names: readonly string[]) =>
              acquireDocumentAdmission(
                admission,
                undefined,
                names.flatMap((name) => documentNameKeys(docExtensions, admission, name)),
              ),
          }),
      residents: {
        open: async (name) =>
          hocuspocus.documents.get(name) ??
          (await hocuspocus.loadingDocuments.get(name)?.catch(() => undefined)),
        unload: brainResidentUnload(hocuspocus, sessionManager, options.residentClosing),
      },
      agentCreates: sessionManager,
      settle: lifecycle.settleExecCommit,
      ...(options.maxDocBytes === undefined ? {} : { maxDocBytes: options.maxDocBytes }),
      ...(options.findSymlink === undefined ? {} : { findSymlink: options.findSymlink }),
      ...(options.admitContentPath === undefined
        ? {}
        : { admitContentPath: options.admitContentPath }),
    });
  }

  function buildStoredFileSwap() {
    const swap = lifecycle.swapAssetForDocument;
    const { assetStore } = options;
    if (swap === undefined || assetStore === undefined) return undefined;
    return (request: StoredFileToDocumentRequest) =>
      withDocumentAdmission(
        admission,
        undefined,
        () =>
          admission === undefined
            ? []
            : [
                ...documentNameKeys(docExtensions, admission, splitDocFilename(request.path).name),
                namespaceAdmissionKey(request.path),
              ],
        () => swapStoredFileForDocument({ registry: docRegistry, assetStore, swap }, request),
      );
  }

  function buildSkillCatalog() {
    const { catalogSnapshot } = docRegistry;
    const { replayStoredState, recentlyWrittenDocs } = persistence;
    if (!catalogSnapshot || !replayStoredState || !recentlyWrittenDocs) return undefined;
    return createSkillCatalog({
      ...(options.assetStore === undefined ? {} : { assets: options.assetStore }),
      ...(options.servesUnstampedBuiltinSkill === true
        ? { servesUnstampedBuiltinSkill: true }
        : {}),
      registry: {
        catalogSnapshot: () => catalogSnapshot.call(docRegistry),
        folderGraph: () => docRegistry.folderGraph(),
        resolveLinkedPath: (path) => docRegistry.resolveLinkedPath?.(path),
        listSymlinks: () => docRegistry.listSymlinks?.() ?? [],
      },
      corpus: documentCorpusReadService,
      ledger: {
        readStoredHead: (name) => persistence.readStoredHead(name),
        readStoredTextAt: storedTextReader((name, into, at) =>
          replayStoredState.call(persistence, name, into, at),
        ),
        recentlyWrittenDocs: (session, since) =>
          recentlyWrittenDocs.call(persistence, session, since),
      },
    });
  }

  const application = {
    searchService: options.searchService,
    linkRenameWindows: persistence.linkRenameWindows,
    linkCandidateCap,
    renameCandidateBudget,
    workBudget: options.workBudget,
    residentCapacity: options.residentCapacity,
    recordAgentEffects: options.recordAgentEffects === true,
    ...(options.admitsWrite === undefined ? {} : { admitsWrite: options.admitsWrite }),
    ...(options.segmentRefusalCause === undefined
      ? {}
      : { segmentRefusalCause: options.segmentRefusalCause }),
    ...(options.renamedOnDiskTo === undefined ? {} : { renamedOnDiskTo: options.renamedOnDiskTo }),
    ...(options.uploadFile === undefined ? {} : { uploadFile: options.uploadFile }),
    ...(options.placePageOverTextSibling === undefined
      ? {}
      : { placePageOverTextSibling: options.placePageOverTextSibling }),
    ...(options.releaseTextSibling === undefined
      ? {}
      : { releaseTextSibling: options.releaseTextSibling }),
    ...(options.writeStoredFile === undefined ? {} : { writeStoredFile: options.writeStoredFile }),
    ...(options.findSymlink === undefined ? {} : { findSymlink: options.findSymlink }),
    ...(options.admitContentPath === undefined
      ? {}
      : { admitContentPath: options.admitContentPath }),
    resolveEmbed,
    docExtensions,
    hocuspocus,
    sessionManager,
    docRegistry,
    historyStore,
    createFolder: lifecycle.createFolder,
    documentReadService,
    writeAdvisoryTargets: () => {
      const registry = registryWriteAdvisoryTargets(docRegistry);
      const targets = writeTargets ? withLocalWriteTargets(registry, writeTargets) : registry;
      return assetResolvers
        ? {
            ...targets,
            resolveWikiFile: assetResolvers.resolveWikiFile,
            resolveFileByBasename: assetResolvers.resolveFileByBasename,
          }
        : targets;
    },
    ...(options.agentWriteDisk === undefined ? {} : { agentWriteDisk: options.agentWriteDisk }),
    readOnlySkillNames: options.readOnlySkillNames ?? INTERNAL_BUNDLE_SKILL_NAMES,
    advisesFromStoreAlone: writeTargets === undefined && assetResolvers === undefined,
    rollbackDocument: (input: BrainRollbackRequest) =>
      rollbackBrainDocument(
        {
          docExtensions,
          hocuspocus,
          persistence,
          historyStore,
          residentCapacity: options.residentCapacity,
          ...(admitResident === undefined ? {} : { admitDocument: admitResident }),
        },
        resolveEmbed && !input.embedResolver
          ? { ...input, embedResolver: { resolveEmbed, sourcePath: input.docName } }
          : input,
      ),
    signal: (channel: BrainDerivedViewChannel, scope?: CC1SignalScope) =>
      options.signal?.(channel, scope),
    documentCorpusReadService,
    skills: buildSkillCatalog(),
    createDocument:
      lifecycle.createDocument &&
      ((
        name: string,
        suffix: Parameters<NonNullable<typeof lifecycle.createDocument>>[1],
        attribution: AgentWriteAttribution,
        authority?: BrainActionAuthority,
        owner?: AdmissionOwner,
      ) =>
        withDocumentAdmission(
          admission,
          owner,
          () => (admission ? documentNameKeys(docExtensions, admission, name) : []),
          () => lifecycle.createDocument?.(name, suffix, attribution, authority) ?? notCreated(),
        )),
    createDocumentWithContent:
      lifecycle.createDocumentWithContent &&
      ((
        name: string,
        suffix: Parameters<NonNullable<typeof lifecycle.createDocumentWithContent>>[1],
        attribution: AgentWriteAttribution,
        source: string,
        authority?: BrainActionAuthority,
        owner?: AdmissionOwner,
      ) =>
        withDocumentAdmission(
          admission,
          owner,
          () => (admission ? documentNameKeys(docExtensions, admission, name) : []),
          () =>
            lifecycle.createDocumentWithContent?.(name, suffix, attribution, source, authority) ??
            notCreated(),
        )),
    ...(persistence.pageGrowthLimit === undefined
      ? {}
      : { pageGrowthLimit: persistence.pageGrowthLimit }),
    renameDocuments: rename
      ? (
          request: DocRenameRequest & { destinationExtension?: DocFileSuffix },
        ): Promise<StoreRenameResult> =>
          rename({ ...request, suffix: request.destinationExtension ?? request.suffix })
      : undefined,
    deleteDocuments:
      lifecycle.delete &&
      ((request: DocDeleteRequest) =>
        withDocumentAdmission(
          admission,
          undefined,
          () =>
            admission === undefined
              ? []
              : request.scope === 'subtree'
                ? admission.keysForSubtree(request.name)
                : documentNameKeys(docExtensions, admission, request.name),
          async () => {
            const remove = lifecycle.delete;
            if (!remove) throw new Error('Document deletion is unavailable.');
            return remove(request);
          },
        )),
    restoreDocuments:
      lifecycle.restore &&
      (async (request: DocRestoreRequest) => {
        const restore = lifecycle.restore;
        if (!restore) throw new Error('Document restore is unavailable.');
        if (admission === undefined) return restore(request);
        for (let attempt = 1; ; attempt++) {
          const planned = await planRestore(docRegistry, request.tombstone);
          const outcome = await withDocumentAdmission(
            admission,
            undefined,
            () => restoreAdmissionKeys(admission, request.tombstone, planned),
            async () => {
              const current = await planRestore(docRegistry, request.tombstone);
              if (attempt < RESTORE_PLAN_ATTEMPTS && !sameRestorePlan(planned, current))
                return undefined;
              return restore(request);
            },
          );
          if (outcome !== undefined) return outcome;
        }
      }),
    swapStoredFileForDocument: buildStoredFileSwap(),
    duplicatePath: buildDuplicatePath(),
    settleExecCommit: lifecycle.settleExecCommit,
    rewriteRenameReferences: lifecycle.rewriteRenameReferences,
    tallyRenameReferences: lifecycle.tallyRenameReferences,
    admitDocument: admitResident,
    writeContent: async (
      session: Parameters<typeof writeBrainContent>[1],
      name: string,
      attribution: AgentWriteAttribution,
      mutate: BrainContentWrite,
      authority?: BrainActionAuthority,
      onCommitted?: AgentDirectWrite['onCommitted'],
      owner?: AdmissionOwner,
      liveRoute?: AgentLiveRoute,
    ): Promise<void> => {
      if (!admitResident)
        return writeBrainContent(
          persistence,
          session,
          name,
          attribution,
          mutate,
          authority,
          onCommitted,
          liveRoute,
        );
      const held = await admitResident(name, session.dc.document, owner);
      try {
        await writeBrainContent(
          persistence,
          session,
          name,
          attribution,
          mutate,
          authority,
          onCommitted,
          liveRoute,
        );
      } catch (error) {
        throw admissionRefusalOf(error) ?? error;
      } finally {
        await held.finish();
      }
    },
  };
  return {
    ...application,
    editDocument: (request: BrainEditRequest) => editBrainDocument(application, request),
    editDocumentWithSource: <Kind extends BrainEditKind>(request: BrainEditRequest<Kind>) =>
      editBrainDocumentWithSource(application, request),
    createMissingDocument: (name: string, path: string, attribution: AgentWriteAttribution) =>
      createMissingBrainDocument(application, name, path, attribution),
    writeAdvice: (
      name: string,
      summary: NormalizedSummary,
      source: string,
      documentScoped: boolean,
    ) => editResponse(application, name, summary, source, undefined, documentScoped),
    forActions(actionAccess: BrainActionAccess) {
      const {
        createDocument,
        createDocumentWithContent,
        createFolder,
        deleteDocuments,
        renameDocuments,
        duplicatePath,
      } = application;
      return bindBrainActionMethods(actionAccess, {
        createDocument:
          createDocument &&
          (async (
            name: string,
            suffix: Parameters<NonNullable<DocRegistry['create']>>[1],
            attribution: AgentWriteAttribution,
          ) => {
            const authority = await actionAccess.require();
            return createDocument(name, suffix, attribution, authority);
          }),
        createDocumentWithContent:
          createDocumentWithContent &&
          (async (
            name: string,
            suffix: Parameters<NonNullable<DocRegistry['create']>>[1],
            attribution: AgentWriteAttribution,
            source: string,
          ) => {
            const authority = await actionAccess.require();
            return createDocumentWithContent(name, suffix, attribution, source, authority);
          }),
        createFolder:
          createFolder &&
          (async (request: DocFolderCreateRequest) => {
            const authority = await actionAccess.require();
            return createFolder({ ...request, authority });
          }),
        deleteDocuments:
          deleteDocuments &&
          (async (request: DocDeleteRequest) => {
            const authority = await actionAccess.require();
            return deleteDocuments({ ...request, authority });
          }),
        renameDocuments:
          renameDocuments &&
          (async (request: Parameters<typeof renameDocuments>[0]) => {
            const authority = await actionAccess.require();
            return renameDocuments({ ...request, authority });
          }),
        duplicatePath:
          duplicatePath &&
          (async (
            ...[kind, path, attribution, , suppliedWriterId, expectedDocId]: Parameters<
              typeof duplicatePath
            >
          ) => {
            const authority = await actionAccess.require();
            return duplicatePath(
              kind,
              path,
              attribution,
              authority,
              suppliedWriterId,
              expectedDocId,
            );
          }),

        writeContent: async (
          session: Parameters<typeof writeBrainContent>[1],
          name: string,
          attribution: AgentWriteAttribution,
          mutate: BrainContentWrite,
        ) =>
          application.writeContent(
            session,
            name,
            attribution,
            mutate,
            await actionAccess.require(),
          ),
        editDocument: (request: BrainEditRequest) =>
          editBrainDocument(application, { ...request, actionAccess }),
      });
    },
    async undoDocument(
      request: BrainUndoRequest,
      attribution: AgentWriteAttribution,
      actionAccess?: BrainActionAccess,
      refusalHandler?: string,
    ) {
      const result = await undoBrainDocument(
        {
          docExtensions,
          sessionManager,
          persistence,
          docRegistry,
          resolveEmbed,
          ...(admitResident === undefined ? {} : { admitDocument: admitResident }),
          ...(options.agentWriteDisk === undefined
            ? {}
            : { agentWriteDisk: options.agentWriteDisk }),
        },
        request,
        attribution,
        actionAccess,
        refusalHandler,
      );
      if (result.undone) options.signal?.('session-activity');
      return result;
    },
  };
}

function notCreated(): never {
  throw new Error('Document creation is unavailable.');
}

const RESTORE_PLAN_ATTEMPTS = 3;

async function planRestore(
  registry: Pick<DocRegistry, 'planRestore'>,
  tombstone: DocTombstone,
): Promise<DocRestorePlan> {
  return (await registry.planRestore?.(tombstone)) ?? { docs: [] };
}

function restoreAdmissionKeys(
  admission: DocumentAdmission,
  tombstone: DocTombstone,
  plan: DocRestorePlan,
): AdmissionKey[] {
  return [
    ...(tombstone.scope === 'doc' ? admission.keysForDocument(tombstone.id, undefined) : []),
    ...(plan.folder === undefined ? [] : [namespaceAdmissionKey(plan.folder)]),
    ...plan.docs.flatMap(({ id, name }) => admission.keysForDocument(id, name)),
  ];
}

function sameRestorePlan(left: DocRestorePlan, right: DocRestorePlan): boolean {
  const entries = (plan: DocRestorePlan) =>
    [plan.folder ?? '', ...plan.docs.map(({ id, name }) => `${id} ${name}`).sort()].join('\n');
  return entries(left) === entries(right);
}

export type BrainApplication = ReturnType<typeof createBrainApplication>;
