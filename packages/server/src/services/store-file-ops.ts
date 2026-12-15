import {
  documentSourceBytes,
  documentSourceLimitDetail,
} from '@inkeep/openknowledge-core/cloud-constants';
import {
  assertBrainMutationAuthority,
  type BrainActionAuthority,
} from '../brain-action-authority.ts';
import { admittedFolderName, admittedName, admittedNewDocName } from '../brain-document-name.ts';
import type { DocExtensions } from '../doc-extensions.ts';
import type { RecentlyRemovedDocs } from '../recently-removed-docs.ts';
import type { RenamedAssetMapping, RenamedFolderMapping } from '../rename-mappings.ts';
import { renamedDestinationNames } from '../resident-retirement.ts';
import type { ContentPathAdmission } from '../server-content-policy.ts';
import { stageFileContent } from '../staged-file-content.ts';
import { foldCatalogName } from '../storage/asset-naming-policy.ts';
import type { DocId } from '../storage/doc-id.ts';
import type {
  AssetDocumentSwapRequest,
  AssetDocumentSwapResult,
  DocCreateResult,
  DocDeleteEntry,
  DocDeleteRequest,
  DocDeleteResult,
  DocFileSuffix,
  DocFolderCreateRequest,
  DocFolderCreateResult,
  DocMutationAttribution,
  DocName,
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
  return { id, name: from, epoch };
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
  | 'idForName'
>;

export type StoreRenameResult = SettledMutation<DocRenameResult> & {
  readonly renamedAssets?: readonly RenamedAssetMapping[];
  readonly links?: LinkRewriteReport;
};

interface StoreFileOpsCleanup {
  readonly docExtensions: DocExtensions;
  readonly admitRename?: (
    request: Pick<DocRenameRequest, 'scope' | 'from' | 'to'>,
  ) => Promise<{ finish(): Promise<void> }>;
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
    keepOwnLinks?: ReadonlySet<DocName>,
    onUncaptured?: StagedWritesCommit['onUncaptured'],
  ) => Promise<LinkRewriteReport>;
  readonly linkRenameWindows?: LinkRenameWindows;
  readonly renamedAssetsForFolder?: (from: string, to: string) => readonly RenamedAssetMapping[];
  readonly recentlyRemovedDocs: RecentlyRemovedDocs | undefined;
  readonly captureAndCloseDocuments: (
    docNames: string[],
    lifecycleStatus: 'deleted-upstream' | 'renamed',
  ) => Promise<unknown>;
  readonly closeRemovedDocuments?: (
    docNames: string[],
    lifecycleStatus: 'deleted-upstream' | 'renamed',
    removed: readonly DocDeleteEntry[],
  ) => Promise<unknown>;
  readonly closeUnboundDestinations: (names: readonly string[]) => Promise<unknown>;
  readonly deleteDerivedDocumentsBestEffort: (
    documentNames: Iterable<string>,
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

type RenameIdentity = Pick<DocRenameRequest, 'scope' | 'from' | 'to' | 'suffix'>;

export interface StoreFileOps {
  readonly createDocumentWithContent?: (
    name: DocName,
    suffix: DocFileSuffix,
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
    keepOwnLinks: ReadonlySet<DocName>,
    authority: BrainActionAuthority | undefined,
    onUncaptured?: StagedWritesCommit['onUncaptured'],
  ) => Promise<LinkRewriteReport>;
  readonly tallyRenameReferences?: (
    mappings: readonly Pick<DocRenameMapping, 'from' | 'to'>[],
    renamedAssets: readonly RenamedAssetMapping[],
    renamedFolders: readonly RenamedFolderMapping[],
  ) => Promise<LinkRewriteStop | undefined>;
  readonly createDocument?: (
    name: DocName,
    suffix: DocFileSuffix,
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
  const { docExtensions, recentlyRemovedDocs, signalFiles } = cleanup;
  const admitCreateName = cleanup.exactCreateNames
    ? (name: string) => admittedNewDocName(name, cleanup.readOnlySkillNames)
    : (name: string) => admittedName(docExtensions, name);
  const storedSuffixOf = (name: string) => {
    const id = registry.idForName(name);
    return (id === undefined ? undefined : registry.pathForId(id)?.slice(name.length)) ?? '.md';
  };
  const registerStoredExtension = (id: DocId | undefined, name: string) =>
    docExtensions.registerStoredDocExtension(
      name,
      id === undefined ? undefined : registry.pathForId(id),
    );

  function admittedRename(request: RenameIdentity): RenameIdentity {
    const admit =
      request.scope === 'subtree'
        ? admittedFolderName
        : (name: string) => admittedName(docExtensions, name);
    return { ...request, from: admit(request.from), to: admit(request.to) };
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
    afterClose: () => void,
    changedEntries: readonly string[],
    unboundDestinations: readonly string[] = [],
  ): Promise<LifecycleCleanupFailure[]> {
    const failures: LifecycleCleanupFailure[] = [];
    const names = removed.map(({ name }) => name);
    const { closeRemovedDocuments, closeUnboundDestinations } = cleanup;
    const closing = await runCleanupStep('close-documents', names, () =>
      closeRemovedDocuments === undefined
        ? cleanup.captureAndCloseDocuments([...names], status)
        : closeRemovedDocuments([...names], status, removed),
    );
    if (closing) failures.push(closing);
    afterClose();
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
          docExtensions,
          recentlyRemovedDocs,
          registerStoredExtension: (name) =>
            registerStoredExtension(registry.idForName(name), name),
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
      (async (name, suffix, attribution, source, authority) => {
        assertBrainMutationAuthority(authority);
        name = admitCreateName(name);
        refuseSymlinkedPaths(cleanup.findSymlink, 'destination', [`${name}${suffix}`]);
        cleanup.admitContentPath?.(`${name}${suffix}`, 'entry');
        const bytes = documentSourceBytes(source);
        if (cleanup.maxDocBytes !== undefined && bytes > cleanup.maxDocBytes)
          throw new AgentWriteRefusedError(
            'document-too-large',
            documentSourceLimitDetail(bytes, cleanup.maxDocBytes),
            { bytes, limit: cleanup.maxDocBytes },
          );
        const result = await createSeeded.call(
          registry,
          name,
          suffix,
          attribution,
          suffix === ''
            ? stageTextOnlyContent(undefined, source)
            : stageFileContent(undefined, source),
          authority,
        );
        if (result.ok) {
          registerStoredExtension(result.id, name);
          recentlyRemovedDocs?.delete(name);
          signalFiles([name]);
        }
        return result;
      }),

    createDocument:
      create &&
      (async (name, suffix, attribution, authority) => {
        assertBrainMutationAuthority(authority);
        name = admitCreateName(name);
        refuseSymlinkedPaths(cleanup.findSymlink, 'destination', [`${name}${suffix}`]);
        cleanup.admitContentPath?.(`${name}${suffix}`, 'entry');
        const result = await create.call(registry, name, suffix, attribution, authority);
        if (result.ok) {
          registerStoredExtension(result.id, name);
          recentlyRemovedDocs?.delete(name);
          signalFiles([name]);
        }
        return result;
      }),

    createFolder:
      createFolder &&
      (async (request) => {
        assertBrainMutationAuthority(request.authority);
        refuseSymlinkedPaths(cleanup.findSymlink, 'destination', [
          admittedFolderName(request.name),
        ]);
        cleanup.admitContentPath?.(admittedFolderName(request.name), 'entry');
        const result = await createFolder.call(registry, {
          ...request,
          name: admittedFolderName(request.name),
        });
        if (result.ok) signalFiles([admittedFolderName(request.name)]);
        return result;
      }),

    rename:
      rename &&
      (async (request) => {
        assertBrainMutationAuthority(request.authority);
        const commitRename = async (
          from: DocName,
          to: DocName,
          renamedAssets: readonly RenamedAssetMapping[],
        ) => {
          const owner = await cleanup.admitRename?.({ scope: request.scope, from, to });
          try {
            const result = await rename.call(registry, { ...request, from, to });
            if (!result.ok) return result;
            const renamed = [...result.renamed].sort((a, b) => a.from.localeCompare(b.from));
            for (const { from, to } of renamed) {
              if (from !== to) recentlyRemovedDocs?.setRenamed(from, to);
              recentlyRemovedDocs?.delete(to);
            }
            const cleanupFailures = await closeAndDropDerived(
              renamed.map(renamedSource),
              'renamed',
              () => {
                for (const { from } of renamed) docExtensions.forgetDocExtension(from);
                for (const { id, to } of renamed) registerStoredExtension(id, to);
              },
              [from, to],
              renamedDestinationNames(renamed),
            );
            return { ok: true as const, renamed, renamedAssets, cleanupFailures };
          } finally {
            await owner?.finish();
          }
        };
        return serializeRename(async () => {
          const { from, to } = admittedRename(request);
          refuseSymlinkedPaths(cleanup.findSymlink, 'destination', () => [
            request.scope === 'subtree' ? to : `${to}${request.suffix ?? storedSuffixOf(from)}`,
          ]);
          if (request.scope === 'subtree') {
            cleanup.admitContentPath?.(from, 'subtree-source');
            cleanup.admitContentPath?.(to, 'entry');
          } else {
            cleanup.admitContentPath?.(`${from}${storedSuffixOf(from)}`, 'source');
            cleanup.admitContentPath?.(`${to}${request.suffix ?? storedSuffixOf(from)}`, 'entry');
          }
          const renamedAssets =
            request.scope === 'subtree' && foldCatalogName(from) !== foldCatalogName(to)
              ? (cleanup.renamedAssetsForFolder?.(from, to) ?? [])
              : [];
          const renamedFolders =
            request.scope === 'subtree' && from !== to ? [{ fromFolder: from, toFolder: to }] : [];
          const notRewritten = await cleanup.tallyReferences?.(
            { requests: [{ ...request, from, to }] },
            renamedAssets,
            renamedFolders,
          );
          const { rewriteReferences } = cleanup;
          const rewriting = rewriteReferences !== undefined && notRewritten === undefined;
          return withLinkRenameWindow(
            rewriting ? cleanup.linkRenameWindows : undefined,
            async (): Promise<StoreRenameResult> => {
              const committed = await commitRename(from, to, renamedAssets);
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
        const name =
          request.scope === 'subtree'
            ? admittedFolderName(request.name)
            : admittedName(docExtensions, request.name);
        cleanup.admitContentPath?.(
          request.scope === 'subtree' ? name : `${name}${storedSuffixOf(name)}`,
          request.scope === 'subtree' ? 'subtree-source' : 'source',
        );
        const result = await remove.call(registry, { ...request, name });
        if (!result.ok) return result;
        const deleted = [...result.deleted].sort((a, b) => a.name.localeCompare(b.name));
        const names = deleted.map(({ name }) => name);
        for (const name of names) recentlyRemovedDocs?.setDeleted(name);
        const cleanupFailures = await closeAndDropDerived(
          deleted,
          'deleted-upstream',
          () => {
            for (const name of names) docExtensions.forgetDocExtension(name);
          },
          [name],
        );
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
        const names = result.restored.map(({ name }) => name);
        for (const { id, name } of result.restored) {
          registerStoredExtension(id, name);
          recentlyRemovedDocs?.delete(name);
        }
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
        registerStoredExtension(result.id, result.name);
        recentlyRemovedDocs?.delete(result.name);
        signalFiles([result.name]);
        if (result.state === 'restored') cleanup.signalComments();
        cleanup.signalContent([result.name]);
        return result;
      }),
  };
}
