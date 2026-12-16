import type { Document, Hocuspocus } from '@hocuspocus/server';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { AgentSessionManager } from '../agent-sessions.ts';
import type { StagedStoredFile } from '../bash/crdt-fs.ts';
import { previewAssetReferenceRewrites } from '../brain-asset-reference-rewrite.ts';
import { withConditionalDocuments } from '../conditional-documents.ts';
import type { DocumentAdmission } from '../document-admission.ts';
import { forceUnloadCurrentDocument } from '../forced-unload.ts';
import type { SettleReceivedEdits } from '../received-edits.ts';
import { documentPathOfRoom } from '../room-name.ts';
import type { ExecCommitSettlement } from '../services/exec-settlement.ts';
import type { LifecycleCleanupFailure } from '../services/lifecycle-cleanup.ts';
import {
  previewStoreRenameReferences,
  type RenameCandidateBudget,
} from '../services/store-rename-references.ts';
import type { DocId } from '../storage/doc-id.ts';
import type { DocumentCorpusReadService } from '../storage/document-corpus-read-service.ts';
import type { FolderSyncStore } from '../storage/folder-sync-store.ts';
import type {
  CollaborationPersistence,
  DocRegistry,
  ExecCatalogPlan,
  RenameCandidateReader,
} from '../storage/providers.ts';
import { catalogTextDocumentNames, storeFolderGraphTargets } from '../write-advisory-links.ts';
import type { FolderSyncExecution } from './execution.ts';
import type { FolderSyncAssetUploads } from './operations.ts';
import { createFolderSyncService, type FolderSyncService } from './service.ts';

export interface RuntimeFolderSyncOptions {
  readonly projectId: string;
  readonly store: FolderSyncStore;
  readonly execution: FolderSyncExecution;
  readonly registry: DocRegistry;
  readonly persistence: CollaborationPersistence;
  readonly admission: DocumentAdmission;
  readonly hocuspocus: Hocuspocus;
  readonly sessionManager: Pick<AgentSessionManager, 'closeAllForDoc'>;
  readonly settleReceivedEdits: SettleReceivedEdits;
  readonly unloadExactResident?: (name: DocumentPath) => Promise<void>;
  readonly settle?: (
    settlement: ExecCommitSettlement,
  ) => Promise<readonly LifecycleCleanupFailure[]>;
  readonly corpus: Pick<
    DocumentCorpusReadService,
    'readStoredHeadsCapped' | 'readStoredHeadsMentioning'
  >;
  readonly renameCandidateBudget: RenameCandidateBudget;
  readonly renameCandidateReader?: RenameCandidateReader;
  readonly maxDocBytes?: number;
  readonly assets?: FolderSyncAssetUploads;
  readonly storeFile?: (file: StagedStoredFile) => Promise<void>;
}

export function createRuntimeFolderSyncService(
  options: RuntimeFolderSyncOptions,
): FolderSyncService | undefined {
  const { registry, persistence, admission, hocuspocus } = options;
  if (options.execution.executable.size === 0) return undefined;
  const { runExecCommit, checkSymlinkTarget, clashingSibling } = registry;
  const { commitStagedWrites, replayStoredState } = persistence;
  if (!runExecCommit || !commitStagedWrites || !replayStoredState)
    throw new Error('This brain storage cannot execute folder sync operations.');
  return createFolderSyncService(
    {
      projectId: options.projectId,
      store: options.store,
      registry: {
        idForPath: (name) => registry.idForPath(name),
        pathForId: (id) => registry.pathForId(id),
        resolvePath: (path) => registry.resolvePath(path),
        ...(checkSymlinkTarget === undefined
          ? {}
          : {
              checkSymlinkTarget: (path: string, target: string) =>
                checkSymlinkTarget.call(registry, path, target),
            }),
        ...(clashingSibling === undefined
          ? {}
          : { clashingSibling: (path: string) => clashingSibling.call(registry, path) }),
        runExecCommit: <T>(
          commit: (plan: ExecCatalogPlan) => Promise<T>,
          request: Parameters<typeof runExecCommit>[1],
        ) => runExecCommit.call(registry, commit, request) as Promise<T>,
      },
      persistence: {
        readStoredHead: (name) => persistence.readStoredHead(name),
        commitStagedWrites: (commit) => commitStagedWrites.call(persistence, commit),
        replayStoredState: (name, into, at) => replayStoredState.call(persistence, name, into, at),
        unwrittenEmptyPageSeed: (name) => persistence.unwrittenEmptyPageSeed?.(name),
        ...(persistence.pageGrowthLimit === undefined
          ? {}
          : { pageGrowthLimit: persistence.pageGrowthLimit }),
      },
      conditional: (request, work) =>
        withConditionalDocuments(
          {
            admission,
            hocuspocus,
            closeSessions: (name) => options.sessionManager.closeAllForDoc(name),
          },
          request,
          work,
        ),
      settle: options.settle ?? (async () => []),
      settleReceivedEdits: options.settleReceivedEdits,
      residentName: (docId) => {
        const document = admission.residentRecord(docId as DocId)?.document as Document | undefined;
        return document !== undefined && hocuspocus.documents.get(document.name) === document
          ? documentPathOfRoom(document.name)
          : undefined;
      },
      unloadResident: async (name) => {
        if (options.unloadExactResident !== undefined) return options.unloadExactResident(name);
        const document = hocuspocus.documents.get(name);
        if (!document) return;
        await options.sessionManager.closeAllForDoc(name);
        hocuspocus.closeConnections(name);
        await forceUnloadCurrentDocument(hocuspocus, document);
      },
      renameReferences: (mapping) =>
        previewStoreRenameReferences(
          {
            documents: hocuspocus.documents,
            documentNames: () => registry.list(),
            filePaths: () => storeFolderGraphTargets(registry.folderGraph()).files,
            textDocumentNames: () => catalogTextDocumentNames(registry),
            readStoredHeads: () => persistence.readStoredHeads(),
            readStoredHeadsCapped: (cap) => options.corpus.readStoredHeadsCapped(cap),
            linkCandidateCap: options.renameCandidateBudget.pages,
            renameBudget: options.renameCandidateBudget,
            ...(options.renameCandidateReader === undefined
              ? {}
              : { fencedCandidates: options.renameCandidateReader }),
          },
          mapping,
        ),
      assetRenameReferences: (mapping) =>
        previewAssetReferenceRewrites(
          {
            documentCorpusReadService: options.corpus,
            hocuspocus,
            docRegistry: registry,
          },
          mapping,
          options.renameCandidateBudget.pages,
        ),
      ...(options.maxDocBytes === undefined ? {} : { maxDocBytes: options.maxDocBytes }),
      ...(options.assets === undefined ? {} : { assets: options.assets }),
      ...(options.storeFile === undefined ? {} : { storeFile: options.storeFile }),
    },
    options.execution,
  );
}
