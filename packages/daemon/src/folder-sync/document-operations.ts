import { isReservedCatalogPath, textSiblingOfPage } from '@inkeep/openknowledge-core';
import { decomposedPathSegment } from '@inkeep/openknowledge-core/asset-naming';
import {
  FolderSyncDocumentPathSchema,
  type FolderSyncOperationRefusalReason,
} from '@inkeep/openknowledge-core/public-api';
import type { SafetyPermit } from '../binding-safety/safety-model.ts';
import {
  beforeCreateSent,
  FolderSyncCreateRefusedError,
  FolderSyncOperationFailedError,
  FolderSyncSnapshotBusyError,
  FolderSyncUnknownRefusalError,
  failureDetail,
  PageInReservedPathError,
  PageNameNotComposedError,
  PagePathRefusedError,
  TextSiblingSettlingError,
} from '../failure-classes.ts';
import type { DaemonLogger } from '../logger.ts';
import { type FolderSyncRenameDependency, type FolderSyncSnapshotEntry, failureOf } from './api.ts';
import type { ContentResult, PlannedOperation } from './executor.ts';
import type { OperationAttempt } from './journal.ts';
import {
  documentContentOf,
  type ItemRef,
  ManifestBuilder,
  ManifestProblemError,
  pathSubjects,
  SnapshotIndex,
} from './manifest.ts';
import { type AutomaticResult, effectFor, type FolderSyncSession, targetPath } from './session.ts';

export type ConditionalDeleteOutcome =
  | { readonly kind: 'deleted' }
  | { readonly kind: 'absent' }
  | { readonly kind: 'kept'; readonly cloudText: string }
  | {
      readonly kind: 'stale';
      readonly reason: FolderSyncOperationRefusalReason;
      readonly item: ItemRef;
      readonly cloudText: string | null;
    };

export type ConditionalRenameOutcome =
  | { readonly kind: 'renamed'; readonly repairsPending: number }
  | { readonly kind: 'source-gone' }
  | { readonly kind: 'occupied' }
  | { readonly kind: 'stale' };

export type ConditionalCreateOutcome =
  | 'exists'
  | {
      readonly kind: 'created';
      readonly itemId: string | null;
      readonly convertedSibling?: {
        readonly path: string;
        readonly assetId: string;
        readonly sha256: string;
        readonly byteLength: number;
      };
    };

class FolderSyncDependencyError extends Error {
  constructor(path: string, reason: string) {
    super(`the links into '${path}' could not all be found (${reason}); the rename waits`);
    this.name = 'FolderSyncDependencyError';
  }
}

type DocumentEntry = Extract<FolderSyncSnapshotEntry, { kind: 'document' }>;
type CompleteDependency = Extract<FolderSyncRenameDependency, { kind: 'complete' }>;

function decomposedNewName(relPath: string, view: SnapshotIndex): string | undefined {
  const segments = relPath.split('/');
  return segments.find((segment, index) => {
    if (decomposedPathSegment(segment) === undefined) return false;
    if (index === segments.length - 1) return true;
    const folder = segments
      .slice(0, index + 1)
      .join('/')
      .normalize('NFC');
    return view.at(folder)?.kind !== 'folder';
  });
}

export function pagePathRefusal(relPath: string): PagePathRefusedError | null {
  return FolderSyncDocumentPathSchema.safeParse(relPath.normalize('NFC')).success
    ? null
    : new PagePathRefusedError(relPath);
}

function documentAt(view: SnapshotIndex, path: string): DocumentEntry | 'absent' | 'busy' {
  const entry = view.at(path);
  if (entry === undefined || entry.kind === 'unavailable') return 'busy';
  if (entry.kind === 'document') return entry;
  return 'absent';
}

export class FolderSyncDocuments {
  readonly #session: FolderSyncSession;
  readonly #log: DaemonLogger;

  constructor(session: FolderSyncSession, log: DaemonLogger) {
    this.#session = session;
    this.#log = log;
  }

  delete(
    relPath: string,
    accept: (cloudText: string) => boolean,
    permit?: SafetyPermit,
    target?: ItemRef,
    onRefused?: (item: ItemRef) => void,
  ): Promise<ConditionalDeleteOutcome> {
    const cloudPath = relPath.normalize('NFC');
    return this.#session.exclusive(async (identity) => {
      const view = new SnapshotIndex(
        (await this.#session.api.snapshot(identity, pathSubjects([cloudPath], false))).entries,
      );
      const entry = documentAt(view, cloudPath);
      if (entry === 'busy') throw new FolderSyncSnapshotBusyError(relPath);
      if (entry === 'absent') return { kind: 'absent' };
      if (target !== undefined && entry.item.itemId !== target.itemId) {
        this.#log.info(
          {
            event: 'folder-sync.delete-target-replaced',
            path: cloudPath,
            currentDigest: entry.content.digest,
            currentLength: entry.content.length,
          },
          'a page delete was not sent; another cloud page now holds the path',
        );
        return {
          kind: 'stale',
          reason: 'identity_changed',
          item: target,
          cloudText: entry.content.source,
        };
      }
      if (!accept(entry.content.source)) return { kind: 'kept', cloudText: entry.content.source };
      const builder = new ManifestBuilder(view);
      builder.delete('document_delete', cloudPath, entry.item, entry.version);
      const result = await this.#session.runAutomatic(identity, plan(builder), {
        admit: (op) => permit ?? this.#session.gate.require(effectFor(op.kind), { relPath }),
        content: async () => ({ kind: 'none' }),
      });
      if (result.kind === 'applied') return { kind: 'deleted' };
      onRefused?.(entry.item);
      const fresh = new SnapshotIndex(
        (await this.#session.api.snapshot(identity, pathSubjects([cloudPath], false))).entries,
      );
      const now = documentAt(fresh, cloudPath);
      const found = typeof now === 'string' ? null : now.content;
      this.#log.info(
        {
          event: 'folder-sync.delete-refused',
          path: cloudPath,
          reason: result.reason,
          staleVersion: result.reason === 'stale_version',
          decidedDigest: entry.content.digest,
          decidedLength: entry.content.length,
          currentFound: found !== null,
          currentBusy: now === 'busy',
          ...(found === null
            ? {}
            : {
                currentDigest: found.digest,
                currentLength: found.length,
                sameText: found.digest === entry.content.digest,
              }),
        },
        'a conditional page delete was refused; the cloud page was read again',
      );
      if (now === 'busy') throw new FolderSyncSnapshotBusyError(relPath);
      return {
        kind: 'stale',
        reason: result.reason,
        item: entry.item,
        cloudText: found === null ? null : found.source,
      };
    });
  }

  mode(
    path: string,
    executable: boolean,
    permit: SafetyPermit,
    onDispatch?: (attempt: OperationAttempt) => void,
  ): Promise<void> {
    const cloudPath = path.normalize('NFC');
    return this.#session.exclusiveIfFree(async (identity) => {
      const view = new SnapshotIndex(
        (await this.#session.api.snapshot(identity, pathSubjects([cloudPath], false))).entries,
      );
      const builder = new ManifestBuilder(view);
      const entry = builder.present(cloudPath, 'document');
      builder.mode(cloudPath, entry.item, entry.version, executable);
      const result = await this.#session.runAutomatic(identity, plan(builder), {
        admit: () => permit,
        ...(onDispatch === undefined
          ? {}
          : {
              dispatched: (operation, batchKey) =>
                onDispatch({ batchKey, operationId: operation.operationId }),
            }),
        content: async () => ({ kind: 'none' }),
      });
      if (result.kind === 'refused')
        throw new FolderSyncOperationFailedError(
          `the cloud refused the mode change of '${path}' (${result.reason})`,
          { kind: 'refused', operationId: result.operationId, reason: result.reason },
        );
    });
  }

  rename(
    fromPath: string,
    toPath: string,
    permit?: SafetyPermit,
  ): Promise<ConditionalRenameOutcome> {
    const cloudFromPath = fromPath.normalize('NFC');
    return this.#session.exclusive(async (identity) => {
      const api = this.#session.api;
      const view = new SnapshotIndex(
        (
          await api.snapshot(identity, [
            ...pathSubjects([cloudFromPath], false),
            ...pathSubjects([toPath]),
          ])
        ).entries,
      );
      const source = documentAt(view, cloudFromPath);
      if (source === 'busy') throw new FolderSyncSnapshotBusyError(fromPath);
      if (source === 'absent') return { kind: 'source-gone' };
      const dependencies = await api.snapshot(identity, [], [{ item: source.item, toPath }]);
      const dependency = dependencies.dependencies[0];
      if (dependency === undefined || dependency.kind !== 'complete')
        throw new FolderSyncDependencyError(
          fromPath,
          dependency?.kind === 'incomplete' ? dependency.reason : 'unanswered',
        );
      const builder = new ManifestBuilder(view);
      let renameId: string;
      try {
        renameId = builder.rename(
          'document_rename',
          cloudFromPath,
          toPath,
          source.item,
          source.version,
          dependency.references,
        );
      } catch (error) {
        if (error instanceof ManifestProblemError && error.problem.code === 'occupied')
          return { kind: 'occupied' };
        throw error;
      }
      const sources = addReferrerRepairs(builder, dependency, source.item, toPath, renameId);
      const repairRefused = (refusal: {
        readonly operationId: string;
        readonly reason: string;
        readonly receipts: readonly unknown[];
      }): ConditionalRenameOutcome => {
        const repairsPending = sources.size - (refusal.receipts.length - 1);
        this.#log.warn(
          {
            reason: refusal.reason,
            renamedPath: toPath,
            referrerPath: sources.get(refusal.operationId)?.path,
            repairsPending,
          },
          'a page rename applied but a link repair it needed was refused',
        );
        return { kind: 'renamed', repairsPending };
      };
      let result: AutomaticResult;
      try {
        result = await this.#session.runAutomatic(identity, plan(builder), {
          admit: (op) =>
            op.kind === 'document_rename'
              ? (permit ??
                this.#session.gate.require('remote-document-rename', { relPath: toPath }))
              : this.#session.gate.require('derived-write', { relPath: targetPath(op.operation) }),
          content: async (op) => contentFor(sources, op.operationId),
        });
      } catch (error) {
        if (error instanceof FolderSyncUnknownRefusalError && error.operationId !== renameId)
          return repairRefused(error);
        throw error;
      }
      if (result.kind === 'applied') return { kind: 'renamed', repairsPending: 0 };
      if (result.operationId === renameId) return { kind: 'stale' };
      return repairRefused(result);
    });
  }

  create(
    relPath: string,
    seed: string,
    siblingSettledAt: (digest: string) => boolean,
    permit?: SafetyPermit,
  ): Promise<ConditionalCreateOutcome> {
    const cloudPath = relPath.normalize('NFC');
    if (isReservedCatalogPath(cloudPath))
      return Promise.reject(new PageInReservedPathError(relPath));
    const refused = pagePathRefusal(relPath);
    if (refused !== null) return Promise.reject(refused);
    return this.#session.exclusive(async (identity) => {
      const siblingPath = textSiblingOfPage(cloudPath);
      const { entries } = await this.#session.api
        .snapshot(
          identity,
          pathSubjects(siblingPath === undefined ? [cloudPath] : [cloudPath, siblingPath]),
        )
        .catch((error: unknown) => {
          const failure = failureOf(error);
          if (failure?.kind !== 'unavailable') throw beforeCreateSent(error);
          throw new FolderSyncOperationFailedError(failureDetail(error), failure, {
            beforeSend: true,
          });
        });
      const view = new SnapshotIndex(entries);
      const builder = new ManifestBuilder(view);
      const sibling = siblingPath === undefined ? undefined : view.at(siblingPath);
      if (
        siblingPath !== undefined &&
        sibling?.kind === 'document' &&
        !siblingSettledAt(sibling.content.digest)
      )
        throw new TextSiblingSettlingError(relPath, siblingPath, sibling.content.digest);
      try {
        if (siblingPath !== undefined && sibling?.kind === 'document')
          builder.createPageOverTextSibling(
            cloudPath,
            documentContentOf(seed),
            siblingPath,
            sibling,
          );
        else builder.create('document_create', cloudPath, documentContentOf(seed));
      } catch (error) {
        if (!(error instanceof ManifestProblemError)) throw error;
        if (error.problem.code === 'occupied') return 'exists';
        if (error.problem.code === 'unavailable') throw new FolderSyncSnapshotBusyError(relPath);
        throw error;
      }
      const decomposed = decomposedNewName(relPath, view);
      if (decomposed !== undefined) throw new PageNameNotComposedError(relPath, decomposed);
      const result = await this.#session
        .runAutomatic(identity, plan(builder), {
          admit: () => permit ?? this.#session.gate.require('remote-document-create', { relPath }),
          content: async () => ({ kind: 'content', content: { kind: 'document', source: seed } }),
        })
        .catch((error: unknown) => {
          if (
            error instanceof FolderSyncOperationFailedError &&
            error.stop.kind === 'refused' &&
            error.stop.reason === 'storage_full'
          )
            throw new FolderSyncCreateRefusedError(relPath, 'storage_full');
          throw error;
        });
      if (result.kind === 'applied') {
        const receipt = result.receipts[0];
        if (siblingPath === undefined || sibling?.kind !== 'document')
          return {
            kind: 'created',
            itemId: receipt?.item.kind === 'document' ? receipt.item.itemId : null,
          };
        if (receipt?.item.kind !== 'asset')
          throw new Error(`the cloud created '${relPath}' without its converted sibling asset`);
        return {
          kind: 'created',
          itemId: null,
          convertedSibling: {
            path: siblingPath,
            assetId: receipt.item.itemId,
            sha256: sibling.content.digest.replace(/^sha256:/, ''),
            byteLength: sibling.content.length,
          },
        };
      }
      if (result.reason === 'destination_conflict' || result.reason === 'parent_changed')
        return 'exists';
      throw new FolderSyncCreateRefusedError(relPath, result.reason);
    });
  }
}

export function addReferrerRepairs(
  builder: ManifestBuilder,
  dependency: CompleteDependency,
  renamed: ItemRef,
  toPath: string,
  renameId: string,
): Map<string, ReferrerRepair> {
  const sources = new Map<string, ReferrerRepair>();
  for (const referrer of dependency.referrers) {
    const self = referrer.item.kind === renamed.kind && referrer.item.itemId === renamed.itemId;
    const id = builder.update(
      'document_update',
      self ? toPath : referrer.path,
      { kind: 'document', itemId: referrer.item.itemId },
      self ? null : referrer.version,
      { digest: referrer.rewritten.digest, length: referrer.rewritten.length },
      [renameId],
    );
    sources.set(id, { path: self ? toPath : referrer.path, source: referrer.rewritten.source });
  }
  return sources;
}

export interface ReferrerRepair {
  readonly path: string;
  readonly source: string;
}

export function contentFor(
  sources: ReadonlyMap<string, ReferrerRepair>,
  operationId: string,
): ContentResult {
  const source = sources.get(operationId)?.source;
  return source === undefined
    ? { kind: 'none' }
    : { kind: 'content', content: { kind: 'document', source } };
}

function plan(builder: ManifestBuilder): PlannedOperation[] {
  return builder.operations().map((operation) => ({ operation, sourcePath: null }));
}
