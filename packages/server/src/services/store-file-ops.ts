import {
  documentSourceBytes,
  documentSourceLimitDetail,
} from '@inkeep/openknowledge-core/cloud-constants';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  assertBrainMutationAuthority,
  type BrainActionAuthority,
} from '../brain-action-authority.ts';
import { admittedFolderName, admittedNewPath, admittedPath } from '../brain-document-name.ts';
import { isSupportedDocFile } from '../doc-extensions.ts';
import type { RecentlyRemovedDocs } from '../recently-removed-docs.ts';
import type { RenamedAssetMapping, RenamedFolderMapping } from '../rename-mappings.ts';
import { renamedDestinationNames } from '../resident-retirement.ts';
import type { ContentPathAdmission } from '../server-content-policy.ts';
import { stageFileContent } from '../staged-file-content.ts';
import { foldCatalogName } from '../storage/asset-naming-policy.ts';
import type {
  AssetDocumentSwapRequest,
  AssetDocumentSwapResult,
  DocCreateResult,
  DocDeleteEntry,
  DocDeleteRequest,
  DocDeleteResult,
  DocFolderCreateRequest,
  DocFolderCreateResult,
  DocMutationAttribution,
  DocRegistry,
  DocRenameMapping,
  DocRenameRequest,
  DocRenameResult,
  DocRestoreRequest,
  DocRestoreResult,
  LinkRenameWindows,
  StagedWritesCommit,
} from '../storage/providers.ts';
import { AgentWriteRefusedError } from '../storage/providers.ts';
import { refuseSymlinkedPaths, type SymlinkFinder } from '../symlinked-path-refusal.ts';
import { stageTextOnlyContent } from '../text-only-write.ts';
import { type ExecCommitSettlement, settleExecCommit } from './exec-settlement.ts';
import {
  type LifecycleCleanupFailure,
  runCleanupStep,
  type SettledMutation,
} from './lifecycle-cleanup.ts';
import { withLinkRenameWindow } from './link-rename-window.ts';
import type { StoreDuplicate } from './store-duplicate.ts';
import {
  type LinkRewriteReport,
  type LinkRewriteStop,
  linksNotRewritten,
  type RenameReferenceTally,
} from './store-rename-references.ts';

function renamedSource({ id, from, epoch }: DocRenameMapping): DocDeleteEntry {
  return { id, path: from, epoch };
}

export type StoreRegistry = Pick<
  DocRegistry,
  | 'create'
  | 'createSeeded'
  | 'createFolder'
  | 'rename'
  | 'delete'
  | 'restoreDeleted'
  | 'swapAssetForDocument'
  | 'pathForId'
  | 'idForPath'
>;

export type StoreRenameResult = SettledMutation<DocRenameResult> & {
  readonly renamedAssets?: readonly RenamedAssetMapping[];
  readonly links?: LinkRewriteReport;
};

interface StoreFileOpsCleanup {
  readonly admitRename?: (request: DocRenameRequest) => Promise<{ finish(): Promise<void> }>;
  readonly tallyReferences?: (
    input: RenameReferenceTally,
    renamedAssets: readonly RenamedAssetMapping[],
    renamedFolders: readonly RenamedFolderMapping[],
  ) => Promise<LinkRewriteStop | undefined>;
  readonly rewriteReferences?: (
    mappings: readonly Pick<DocRenameMapping, 'from' | 'to'>[],
    renamedAssets: readonly RenamedAssetMapping[],
    renamedFolders: readonly RenamedFolderMapping[],
    attribution: DocMutationAttribution,
    authority: BrainActionAuthority | undefined,
    keepOwnLinks?: ReadonlySet<DocumentPath>,
    onUncaptured?: StagedWritesCommit['onUncaptured'],
  ) => Promise<LinkRewriteReport>;
  readonly linkRenameWindows?: LinkRenameWindows;
  readonly renamedAssetsForFolder?: (from: string, to: string) => readonly RenamedAssetMapping[];
  readonly recentlyRemovedDocs: RecentlyRemovedDocs | undefined;
  readonly captureAndCloseDocuments: (
    docNames: DocumentPath[],
    lifecycleStatus: 'deleted-upstream' | 'renamed',
  ) => Promise<unknown>;
  readonly closeRemovedDocuments?: (
    docNames: DocumentPath[],
    lifecycleStatus: 'deleted-upstream' | 'renamed',
    removed: readonly DocDeleteEntry[],
  ) => Promise<unknown>;
  readonly closeUnboundDestinations: (names: readonly DocumentPath[]) => Promise<unknown>;
  readonly deleteDerivedDocumentsBestEffort: (
    documentNames: Iterable<DocumentPath>,
    reason: string,
  ) => Promise<void>;
  readonly signalFiles: (entryPaths?: readonly string[]) => void;
  readonly signalComments: () => void;
  readonly signalContent: (documentNames: readonly string[]) => void;
  readonly onDocumentsDeleted?: (deleted: readonly DocDeleteEntry[]) => Promise<void>;
  readonly findSymlink?: SymlinkFinder;
  readonly admitContentPath?: ContentPathAdmission;
  readonly exactCreateNames?: boolean;
  readonly readOnlySkillNames?: ReadonlySet<string>;
  readonly maxDocBytes?: number;
}

export interface StoreFileOps {
  readonly createDocumentWithContent?: (
    path: DocumentPath,
    attribution: DocMutationAttribution,
    source: string,
    authority?: BrainActionAuthority,
  ) => Promise<DocCreateResult>;
  readonly settleExecCommit?: (
    settlement: ExecCommitSettlement,
  ) => Promise<readonly LifecycleCleanupFailure[]>;
  readonly rewriteRenameReferences?: (
    mappings: readonly Pick<DocRenameMapping, 'from' | 'to'>[],
    renamedAssets: readonly RenamedAssetMapping[],
    renamedFolders: readonly RenamedFolderMapping[],
    attribution: DocMutationAttribution,
    keepOwnLinks: ReadonlySet<DocumentPath>,
    authority: BrainActionAuthority | undefined,
    onUncaptured?: StagedWritesCommit['onUncaptured'],
  ) => Promise<LinkRewriteReport>;
  readonly tallyRenameReferences?: (
    mappings: readonly Pick<DocRenameMapping, 'from' | 'to'>[],
    renamedAssets: readonly RenamedAssetMapping[],
    renamedFolders: readonly RenamedFolderMapping[],
  ) => Promise<LinkRewriteStop | undefined>;
  readonly createDocument?: (
    path: DocumentPath,
    attribution: DocMutationAttribution,
    authority?: BrainActionAuthority,
  ) => Promise<DocCreateResult>;
  readonly createFolder?: (request: DocFolderCreateRequest) => Promise<DocFolderCreateResult>;
  readonly rename?: (request: DocRenameRequest) => Promise<StoreRenameResult>;
  readonly delete?: (request: DocDeleteRequest) => Promise<SettledMutation<DocDeleteResult>>;
  readonly restore?: (request: DocRestoreRequest) => Promise<DocRestoreResult>;
  readonly swapAssetForDocument?: (
    request: AssetDocumentSwapRequest,
  ) => Promise<AssetDocumentSwapResult>;
  readonly duplicate?: StoreDuplicate;
  readonly findSymlink?: SymlinkFinder;
  readonly admitContentPath?: ContentPathAdmission;
}

export function createStoreFileOps(
  registry: StoreRegistry | undefined,
  cleanup: StoreFileOpsCleanup,
): StoreFileOps {
  if (!registry) return {};
  const {
    create,
    createSeeded,
    createFolder,
    rename,
    delete: remove,
    restoreDeleted,
    swapAssetForDocument,
  } = registry;
  const { recentlyRemovedDocs, signalFiles } = cleanup;
  const admitCreatePath = cleanup.exactCreateNames
    ? (path: DocumentPath) => admittedNewPath(path, cleanup.readOnlySkillNames)
    : admittedPath;

  function admittedRename(request: DocRenameRequest): DocRenameRequest {
    return request.scope === 'subtree'
      ? { ...request, from: admittedFolderName(request.from), to: admittedFolderName(request.to) }
      : { ...request, from: admittedPath(request.from), to: admittedPath(request.to) };
  }

  let renameTail: Promise<unknown> = Promise.resolve();
  function serializeRename<T>(run: () => Promise<T>): Promise<T> {
    const result = renameTail.then(run, run);
    renameTail = result.catch(() => undefined);
    return result;
  }

  async function closeAndDropDerived(
    removed: readonly DocDeleteEntry[],
    status: 'deleted-upstream' | 'renamed',
    changedEntries: readonly string[],
    unboundDestinations: readonly DocumentPath[] = [],
  ): Promise<LifecycleCleanupFailure[]> {
    const failures: LifecycleCleanupFailure[] = [];
    const names = removed.map(({ path }) => path);
    const { closeRemovedDocuments, closeUnboundDestinations } = cleanup;
    const closing = await runCleanupStep('close-documents', names, () =>
      closeRemovedDocuments === undefined
        ? cleanup.captureAndCloseDocuments([...names], status)
        : closeRemovedDocuments([...names], status, removed),
    );
    if (closing) failures.push(closing);
    if (unboundDestinations.length > 0) {
      const closingDestinations = await runCleanupStep(
        'close-documents',
        [...unboundDestinations],
        () => closeUnboundDestinations(unboundDestinations),
      );
      if (closingDestinations) failures.push(closingDestinations);
    }
    const derived = await runCleanupStep('derived-index', names, () =>
      cleanup.deleteDerivedDocumentsBestEffort(names, status === 'renamed' ? 'rename' : 'delete'),
    );
    if (derived) failures.push(derived);
    signalFiles(changedEntries);
    cleanup.signalComments();
    return failures;
  }

  return {
    ...(cleanup.findSymlink === undefined ? {} : { findSymlink: cleanup.findSymlink }),
    ...(cleanup.admitContentPath === undefined
      ? {}
      : { admitContentPath: cleanup.admitContentPath }),
    settleExecCommit: (settlement) =>
      settleExecCommit(
        {
          recentlyRemovedDocs,
          closeDocuments: cleanup.captureAndCloseDocuments,
          closeRemovedDocuments: cleanup.closeRemovedDocuments,
          closeUnboundDestinations: cleanup.closeUnboundDestinations,
          deleteDerivedDocuments: cleanup.deleteDerivedDocumentsBestEffort,
          signalFiles,
          signalComments: cleanup.signalComments,
          signalContent: cleanup.signalContent,
          onDocumentsDeleted: cleanup.onDocumentsDeleted,
        },
        settlement,
      ),

    tallyRenameReferences:
      cleanup.tallyReferences &&
      (async (mappings, renamedAssets, renamedFolders) =>
        cleanup.tallyReferences?.(
          { requests: mappings.map(({ from, to }) => ({ scope: 'doc', from, to })) },
          renamedAssets,
          renamedFolders,
        )),

    rewriteRenameReferences:
      cleanup.rewriteReferences &&
      ((
        mappings,
        renamedAssets,
        renamedFolders,
        attribution,
        keepOwnLinks,
        authority,
        onUncaptured,
      ) =>
        serializeRename(
          async () =>
            (await cleanup.rewriteReferences?.(
              mappings,
              renamedAssets,
              renamedFolders,
              attribution,
              authority,
              keepOwnLinks,
              onUncaptured,
            )) ?? { rewritten: [], skipped: [] },
        )),

    createDocumentWithContent:
      createSeeded &&
      (async (requested, attribution, source, authority) => {
        assertBrainMutationAuthority(authority);
        const path = admitCreatePath(requested);
        refuseSymlinkedPaths(cleanup.findSymlink, 'destination', [path]);
        cleanup.admitContentPath?.(path, 'entry');
        const bytes = documentSourceBytes(source);
        if (cleanup.maxDocBytes !== undefined && bytes > cleanup.maxDocBytes)
          throw new AgentWriteRefusedError(
            'document-too-large',
            documentSourceLimitDetail(bytes, cleanup.maxDocBytes),
            { bytes, limit: cleanup.maxDocBytes },
          );
        const result = await createSeeded.call(
          registry,
          path,
          attribution,
          isSupportedDocFile(path)
            ? stageFileContent(undefined, source)
            : stageTextOnlyContent(undefined, source),
          authority,
        );
        if (result.ok) {
          recentlyRemovedDocs?.delete(result.path);
          signalFiles([result.path]);
        }
        return result;
      }),

    createDocument:
      create &&
      (async (requested, attribution, authority) => {
        assertBrainMutationAuthority(authority);
        const path = admitCreatePath(requested);
        refuseSymlinkedPaths(cleanup.findSymlink, 'destination', [path]);
        cleanup.admitContentPath?.(path, 'entry');
        const result = await create.call(registry, path, attribution, authority);
        if (result.ok) {
          recentlyRemovedDocs?.delete(result.path);
          signalFiles([result.path]);
        }
        return result;
      }),

    createFolder:
      createFolder &&
      (async (request) => {
        assertBrainMutationAuthority(request.authority);
        const path = admittedFolderName(request.path);
        refuseSymlinkedPaths(cleanup.findSymlink, 'destination', [path]);
        cleanup.admitContentPath?.(path, 'entry');
        const result = await createFolder.call(registry, { ...request, path });
        if (result.ok) signalFiles([path]);
        return result;
      }),

    rename:
      rename &&
      (async (request) => {
        assertBrainMutationAuthority(request.authority);
        const commitRename = async (
          admitted: DocRenameRequest,
          renamedAssets: readonly RenamedAssetMapping[],
        ) => {
          const owner = await cleanup.admitRename?.(admitted);
          try {
            const result = await rename.call(registry, admitted);
            if (!result.ok) return result;
            const renamed = [...result.renamed].sort((a, b) => a.from.localeCompare(b.from));
            for (const { from, to } of renamed) {
              if (from !== to) recentlyRemovedDocs?.setRenamed(from, to);
              recentlyRemovedDocs?.delete(to);
            }
            const cleanupFailures = await closeAndDropDerived(
              renamed.map(renamedSource),
              'renamed',
              [admitted.from, admitted.to],
              renamedDestinationNames(renamed),
            );
            return { ok: true as const, renamed, renamedAssets, cleanupFailures };
          } finally {
            await owner?.finish();
          }
        };
        return serializeRename(async () => {
          const admitted = admittedRename(request);
          const { scope, from, to } = admitted;
          refuseSymlinkedPaths(cleanup.findSymlink, 'destination', () => [to]);
          cleanup.admitContentPath?.(from, scope === 'subtree' ? 'subtree-source' : 'source');
          cleanup.admitContentPath?.(to, 'entry');
          const renamedAssets =
            scope === 'subtree' && foldCatalogName(from) !== foldCatalogName(to)
              ? (cleanup.renamedAssetsForFolder?.(from, to) ?? [])
              : [];
          const renamedFolders =
            scope === 'subtree' && from !== to ? [{ fromFolder: from, toFolder: to }] : [];
          const notRewritten = await cleanup.tallyReferences?.(
            { requests: [admitted] },
            renamedAssets,
            renamedFolders,
          );
          const { rewriteReferences } = cleanup;
          const rewriting = rewriteReferences !== undefined && notRewritten === undefined;
          return withLinkRenameWindow(
            rewriting ? cleanup.linkRenameWindows : undefined,
            async (): Promise<StoreRenameResult> => {
              const committed = await commitRename(admitted, renamedAssets);
              if (!committed.ok || rewriteReferences === undefined) return committed;
              const links =
                notRewritten === undefined
                  ? await rewriteReferences(
                      committed.renamed,
                      renamedAssets,
                      renamedFolders,
                      request.attribution,
                      request.authority,
                    )
                  : linksNotRewritten(notRewritten);
              return { ...committed, links };
            },
          );
        });
      }),

    delete:
      remove &&
      (async (request) => {
        assertBrainMutationAuthority(request.authority);
        const admitted: DocDeleteRequest =
          request.scope === 'subtree'
            ? { ...request, path: admittedFolderName(request.path) }
            : { ...request, path: admittedPath(request.path) };
        cleanup.admitContentPath?.(
          admitted.path,
          admitted.scope === 'subtree' ? 'subtree-source' : 'source',
        );
        const result = await remove.call(registry, admitted);
        if (!result.ok) return result;
        const deleted = [...result.deleted].sort((a, b) => a.path.localeCompare(b.path));
        for (const { path } of deleted) recentlyRemovedDocs?.setDeleted(path);
        const cleanupFailures = await closeAndDropDerived(deleted, 'deleted-upstream', [
          admitted.path,
        ]);
        await cleanup.onDocumentsDeleted?.(deleted);
        return {
          ok: true,
          deleted,
          cleanupFailures,
          ...(result.tombstone ? { tombstone: result.tombstone } : {}),
          ...(result.trashEntryId === undefined ? {} : { trashEntryId: result.trashEntryId }),
          ...(result.trashEntryExpiresAt === undefined
            ? {}
            : { trashEntryExpiresAt: result.trashEntryExpiresAt }),
        };
      }),

    restore:
      restoreDeleted &&
      (async (request) => {
        assertBrainMutationAuthority(request.authority);
        const result = await restoreDeleted.call(registry, request);
        if (!result.ok || result.state === 'already-live') return result;
        const names = result.restored.map(({ path }) => path);
        for (const path of names) recentlyRemovedDocs?.delete(path);
        signalFiles(names);
        cleanup.signalComments();
        cleanup.signalContent(names);
        return result;
      }),

    swapAssetForDocument:
      swapAssetForDocument &&
      (async (request) => {
        assertBrainMutationAuthority(request.authority);
        const result = await swapAssetForDocument.call(registry, request);
        if (!result.ok) return result;
        recentlyRemovedDocs?.delete(result.path);
        signalFiles([result.path]);
        if (result.state === 'restored') cleanup.signalComments();
        cleanup.signalContent([result.path]);
        return result;
      }),
  };
}
