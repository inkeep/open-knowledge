import type { DocExtensions } from '../doc-extensions.ts';
import type { RecentlyRemovedDocs } from '../recently-removed-docs.ts';
import { renamedDestinationNames } from '../resident-retirement.ts';
import type { DocId } from '../storage/doc-id.ts';
import type { DocDeleteEntry } from '../storage/providers.ts';
import { type LifecycleCleanupFailure, runCleanupStep } from './lifecycle-cleanup.ts';

export interface ExecCommitSettlement {
  readonly deleted: readonly DocDeleteEntry[];
  readonly ownedRetirements?: readonly DocDeleteEntry[];
  readonly renamed: readonly {
    readonly from: string;
    readonly to: string;
    readonly id?: DocId;
    readonly epoch?: string;
  }[];
  readonly created: readonly string[];
  readonly changedFolders?: readonly string[];
  readonly changedAssets?: readonly string[];
  readonly changedSymlinks?: readonly string[];
  readonly changedModes?: readonly string[];
  readonly written?: readonly string[];
}

export interface ExecSettlementDeps {
  readonly docExtensions: Pick<DocExtensions, 'forgetDocExtension'>;
  readonly recentlyRemovedDocs: RecentlyRemovedDocs | undefined;
  readonly registerStoredExtension: (name: string) => void;
  readonly closeDocuments: (
    names: string[],
    status: 'deleted-upstream' | 'renamed',
  ) => Promise<unknown>;
  readonly closeRemovedDocuments?: (
    names: string[],
    status: 'deleted-upstream' | 'renamed',
    removed: readonly DocDeleteEntry[],
  ) => Promise<unknown>;
  readonly closeUnboundDestinations: (names: readonly string[]) => Promise<unknown>;
  readonly deleteDerivedDocuments?: (names: Iterable<string>, reason: string) => Promise<void>;
  readonly signalFiles: (entryPaths?: readonly string[]) => void;
  readonly signalComments: () => void;
  readonly signalContent: (documentNames: readonly string[]) => void;
  readonly onDocumentsDeleted?: (deleted: readonly DocDeleteEntry[]) => Promise<void>;
}

export async function settleExecCommit(
  deps: ExecSettlementDeps,
  settlement: ExecCommitSettlement,
): Promise<readonly LifecycleCleanupFailure[]> {
  const { docExtensions, recentlyRemovedDocs, signalFiles } = deps;
  const deleted = settlement.deleted.map((entry) => entry.name).sort();
  const ownedRetirementIds = new Set((settlement.ownedRetirements ?? []).map((entry) => entry.id));
  const removedToClose = settlement.deleted.filter((entry) => !ownedRetirementIds.has(entry.id));
  const deletedToClose = removedToClose.map((entry) => entry.name).sort();
  const renamed = [...settlement.renamed].sort((a, b) => a.from.localeCompare(b.from));
  const renamedSources = renamed.flatMap(({ from, id, epoch }) =>
    id === undefined ? [] : [{ id, name: from, epoch }],
  );
  const closeDocuments = (
    names: string[],
    status: 'deleted-upstream' | 'renamed',
    removed: readonly DocDeleteEntry[],
  ) =>
    deps.closeRemovedDocuments === undefined
      ? deps.closeDocuments(names, status)
      : deps.closeRemovedDocuments(names, status, removed);

  for (const name of deleted) {
    recentlyRemovedDocs?.setDeleted(name);
    docExtensions.forgetDocExtension(name);
  }
  for (const { from, to } of renamed) {
    if (from !== to) recentlyRemovedDocs?.setRenamed(from, to);
    docExtensions.forgetDocExtension(from);
    deps.registerStoredExtension(to);
    recentlyRemovedDocs?.delete(to);
  }
  for (const name of settlement.created) {
    deps.registerStoredExtension(name);
    recentlyRemovedDocs?.delete(name);
  }

  const changedEntries = [
    ...deleted,
    ...renamed.flatMap(({ from, to }) => [from, to]),
    ...settlement.created,
    ...(settlement.changedFolders ?? []),
    ...(settlement.changedAssets ?? []),
    ...(settlement.changedSymlinks ?? []),
    ...(settlement.changedModes ?? []),
  ];
  if (changedEntries.length > 0) signalFiles(changedEntries);
  if (deleted.length > 0 || renamed.length > 0 || (settlement.changedFolders?.length ?? 0) > 0)
    deps.signalComments();
  const written = settlement.written ?? [];
  if (written.length > 0) deps.signalContent(written);
  const failures: LifecycleCleanupFailure[] = [];
  const collect = (failure: LifecycleCleanupFailure | undefined) => {
    if (failure) failures.push(failure);
  };
  if (deletedToClose.length > 0)
    collect(
      await runCleanupStep('close-documents', deletedToClose, () =>
        closeDocuments(deletedToClose, 'deleted-upstream', removedToClose),
      ),
    );
  const renamedFrom = renamed.map((entry) => entry.from);
  if (renamedFrom.length > 0)
    collect(
      await runCleanupStep('close-documents', renamedFrom, () =>
        closeDocuments(renamedFrom, 'renamed', renamedSources),
      ),
    );
  const renamedDestinations = renamedDestinationNames(renamed);
  if (renamedDestinations.length > 0)
    collect(
      await runCleanupStep('close-documents', [...renamedDestinations], () =>
        deps.closeUnboundDestinations(renamedDestinations),
      ),
    );
  const closed = [...deleted, ...renamedFrom];
  if (closed.length > 0)
    collect(
      await runCleanupStep('derived-index', closed, async () => {
        await deps.deleteDerivedDocuments?.(closed, 'exec-commit');
      }),
    );
  if (settlement.deleted.length > 0) await deps.onDocumentsDeleted?.(settlement.deleted);
  return failures;
}
