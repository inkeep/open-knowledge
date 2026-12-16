import { randomUUID } from 'node:crypto';
import { relative } from 'node:path';
import { isReservedCatalogPath } from '@inkeep/openknowledge-core';
import type { FetchLike } from '@inkeep/openknowledge-core/cloud-auth';
import type {
  FolderSyncOperationRefusalReason,
  FolderSyncReceipt,
} from '@inkeep/openknowledge-core/public-api';
import { servedDigester, servedDigestMatches } from '@inkeep/openknowledge-core/server';
import { validateDestinationPath } from '@inkeep/openknowledge-core/util/doc-name';
import type {
  AssetBaseHttp,
  AssetDeleteOutcome,
  AssetHttp,
  AssetRenameOutcome,
  UploadCallOptions,
  UploadCompleteOutcome,
  UploadCreateInput,
  UploadCreateOutcome,
  UploadGroupMember,
} from '../asset-http.ts';
import {
  type AssetId,
  type AssetRecord,
  type CloudEtag,
  type DaemonUploadChannel,
  etagOf,
  parseAssetId,
  type RelPath,
  settledEtag,
} from '../asset-model.ts';
import {
  isSafetyRefusal,
  type SafetyPermit,
  type SafetyRefusedError,
} from '../binding-safety/safety-model.ts';
import { openContainedFile, readContainedChunks } from '../doc-target.ts';
import {
  FolderSyncNotReadyError,
  FolderSyncOperationFailedError,
  FolderSyncOutcomeUnknownError,
  FolderSyncUnknownRefusalError,
} from '../failure-classes.ts';
import { toPosix } from '../folder-escape.ts';
import type { DaemonLogger } from '../logger.ts';
import { AdmissionCheck } from './admission-check.ts';
import { type FolderSyncSnapshotEntry, type FolderSyncSnapshotSubject, failureOf } from './api.ts';
import { addReferrerRepairs, contentFor } from './document-operations.ts';
import type { ContentResult, PlannedOperation, Readmission } from './executor.ts';
import type { FolderSyncBindingIdentity } from './identity.ts';
import type { JournalBatch, JournalOperation } from './journal.ts';
import {
  type ItemRef,
  ManifestBuilder,
  ManifestProblemError,
  pathSubjects,
  SnapshotIndex,
} from './manifest.ts';
import { type AutomaticResult, effectFor, type FolderSyncSession, targetPath } from './session.ts';
import { stagingStop, type UploadAttempt, type UploadRefusal, uploadAssetBytes } from './upload.ts';

type AssetEntry = Extract<FolderSyncSnapshotEntry, { kind: 'asset' }>;

const TRANSIENT = { kind: 'transient' } as const;
const UNREACHABLE = { kind: 'transient', unreachable: true } as const;
const NOT_ATTEMPTED = { kind: 'not-attempted' } as const;
const CHANGED = { kind: 'changed' } as const;

function etagOfEntry(entry: AssetEntry): CloudEtag {
  return etagOf(entry.content.digest);
}

function matchesRecord(entry: AssetEntry, expected: AssetRecord | undefined): boolean {
  if (expected === undefined) return true;
  if (entry.item.itemId !== expected.assetId) return false;
  if (expected.etag !== undefined) return etagOfEntry(entry) === expected.etag;
  if (expected.sha256 !== null)
    return etagOfEntry(entry) === settledEtag({ sha256: expected.sha256 });
  return true;
}

function plan(builder: ManifestBuilder): PlannedOperation[] {
  return builder.operations().map((operation) => ({ operation, sourcePath: null }));
}

interface Publication extends UploadGroupMember {
  readonly admission: AdmissionCheck;
  readonly localPath: string;
  operationId?: string;
  attempt?: UploadAttempt;
}

export interface FolderSyncAssetsConfig {
  readonly session: FolderSyncSession;
  readonly assertAdmitted: (relPath: string) => void;
  readonly serverUrl: string;
  readonly fetch: FetchLike;
  readonly logger: DaemonLogger;
  readonly channel: DaemonUploadChannel;
  readonly principal?: () => string | null;
}

export class FolderSyncAssets {
  readonly #session: FolderSyncSession;
  readonly #assertAdmitted: (relPath: string) => void;
  readonly #serverUrl: string;
  readonly #fetch: FetchLike;
  readonly #log: DaemonLogger;
  readonly #channel: DaemonUploadChannel;
  readonly #principal: () => string | null;

  constructor(config: FolderSyncAssetsConfig) {
    this.#session = config.session;
    this.#assertAdmitted = config.assertAdmitted;
    this.#serverUrl = config.serverUrl;
    this.#fetch = config.fetch;
    this.#log = config.logger;
    this.#channel = config.channel;
    this.#principal = config.principal ?? (() => null);
  }

  decorate(base: AssetBaseHttp): AssetHttp {
    return {
      ...base,
      createUpload: async () => {
        throw new Error(
          'single attachment upload creation is not used once folder sync operations are negotiated',
        );
      },
      completeUpload: (uploadId, options) => this.#completeUnowned(base, uploadId, options),
      renamePath: (fromPath, toPath, signal, expected, assertAdmitted) =>
        this.rename(fromPath, toPath, expected, signal, assertAdmitted),
      deletePath: (path, signal, expected, assertAdmitted) =>
        this.delete(path, expected, signal, assertAdmitted),
    };
  }

  async publishGroup(uploads: readonly UploadGroupMember[]): Promise<void> {
    const members: Publication[] = [];
    for (const upload of uploads) {
      const { input, options } = upload;
      const principal = this.#principal();
      if (
        input.target.kind === 'mint' &&
        isReservedCatalogPath(
          input.target.folder === '' ? input.name : `${input.target.folder}/${input.name}`,
        )
      )
        upload.resolve({ kind: 'reserved-path' });
      else if (input.localPath === undefined) upload.resolve(TRANSIENT);
      else if (
        options.expectedPrincipal !== undefined &&
        principal !== null &&
        principal !== options.expectedPrincipal
      )
        upload.resolve({ kind: 'principal-mismatch' });
      else
        members.push({
          ...upload,
          localPath: input.localPath,
          admission: new AdmissionCheck(() => options.assertAdmitted?.()),
        });
    }
    if (members.length === 0) return;
    const unfinished = new Set(members);
    let fallback: UploadCreateOutcome = TRANSIENT;
    let refusal: SafetyRefusedError | null = null;
    let stoppedBy: string | null = null;
    try {
      stoppedBy = await this.#session.exclusive((identity) =>
        this.#publishMembers(identity, members, unfinished),
      );
    } catch (error) {
      if (isSafetyRefusal(error)) refusal = error;
      else {
        stoppedBy = stoppingOperation(error);
        if (![...unfinished].some((member) => member.admission.failed))
          fallback = this.#failure(error);
      }
    }
    const siblingStopped =
      stoppedBy !== null || [...unfinished].some((member) => member.admission.failed);
    for (const member of unfinished) {
      try {
        member.admission.throwIfFailed();
        if (refusal !== null) throw refusal;
        const attempt = member.attempt;
        if (attempt?.kind === 'refused') member.resolve(refusedUpload(attempt.refusal));
        else if (attempt?.kind === 'unreachable') member.resolve(UNREACHABLE);
        else if (attempt?.kind === 'changed') member.resolve(CHANGED);
        else if (
          siblingStopped &&
          member.operationId !== undefined &&
          member.operationId !== stoppedBy &&
          (attempt === undefined || attempt.kind === 'uploaded')
        )
          member.resolve(NOT_ATTEMPTED);
        else member.resolve(fallback);
      } catch (error) {
        member.reject(error);
      }
    }
  }

  async #publishMembers(
    identity: FolderSyncBindingIdentity,
    members: readonly Publication[],
    unfinished: Set<Publication>,
  ): Promise<string | null> {
    const paths: string[] = [];
    const items: FolderSyncSnapshotSubject[] = [];
    for (const {
      input: { name, target },
    } of members) {
      if (target.kind === 'mint')
        paths.push(target.folder === '' ? name : `${target.folder}/${name}`);
      else items.push({ kind: 'item', item: { kind: 'asset', itemId: target.assetId } });
    }
    const view = new SnapshotIndex(
      (await this.#session.api.snapshot(identity, [...pathSubjects(paths), ...items])).entries,
    );
    const builder = new ManifestBuilder(view);
    const byId = new Map<string, Publication>();
    for (const member of members) {
      try {
        member.admission.assert();
        const planned = await this.#planPublication(builder, view, member);
        if (typeof planned === 'string') {
          member.operationId = planned;
          byId.set(planned, member);
        } else {
          member.resolve(planned);
          unfinished.delete(member);
        }
      } catch (error) {
        if (!member.admission.failed && !isSafetyRefusal(error)) throw error;
        member.reject(error);
        unfinished.delete(member);
      }
    }
    const memberFor = (id: string) => {
      const member = byId.get(id);
      if (!member) throw new Error('Missing source for a registered attachment operation');
      return member;
    };
    if (byId.size === 0) return null;
    const result = await this.#session.runAutomatic(
      identity,
      builder.operations().map((operation) => ({
        operation,
        sourcePath: toPosix(
          relative(this.#session.gate.rootPath, memberFor(operation.operationId).localPath),
        ),
      })),
      {
        prepareTogether: true,
        admit: (op) =>
          memberFor(op.operationId).admission.run(() =>
            this.#session.gate.require(effectFor(op.kind), { relPath: targetPath(op.operation) }),
          ),
        readmit: async (op, permit, signal) => {
          const member = memberFor(op.operationId);
          const readmitted = await this.#readmitted(member, op, permit, stopping(member, signal));
          if (readmitted.kind === 'changed') member.attempt = CHANGED;
          return readmitted;
        },
        assertAdmitted: (op) => memberFor(op.operationId).admission.assert(),
        content: (op, batch, permit, signal) =>
          this.#stage(memberFor(op.operationId), op, batch, permit, signal),
        settled: async (op, receipt) => {
          const member = memberFor(op.operationId);
          if (!unfinished.has(member)) return;
          member.resolve(publishedUpload(receipt, member.attempt));
          unfinished.delete(member);
        },
      },
    );
    if (result.kind !== 'refused') return null;
    const member = memberFor(result.operationId);
    member.resolve(await this.#refused(identity, result.reason, member.input));
    unfinished.delete(member);
    return result.operationId;
  }

  async #stage(
    member: Publication,
    op: JournalOperation,
    batch: JournalBatch,
    permit: SafetyPermit,
    cancel: AbortSignal,
  ): Promise<ContentResult> {
    const operation = op.operation;
    if (operation.kind !== 'asset_create' && operation.kind !== 'asset_update')
      throw new Error('Expected a registered attachment publication');
    const signal = stopping(member, cancel);
    const sourcePath = toPosix(relative(this.#session.gate.rootPath, member.localPath));
    const attempt = await uploadAssetBytes({
      serverUrl: this.#serverUrl,
      fetch: this.#fetch,
      boundFolder: this.#session.gate.rootPath,
      relPath: sourcePath,
      assertAdmitted: () =>
        member.admission.run(() =>
          permit.cross(() => {
            this.#assertAdmitted(sourcePath);
            this.#assertAdmitted(operation.path);
          }),
        ),
      readmit: () => this.#readmitted(member, op, permit, signal),
      operation,
      channel: this.#channel,
      association: {
        ...batch.identity,
        batchId: batch.batchId ?? '',
        operationId: op.operationId,
      },
      idempotencyKey: `ok-upload-${randomUUID()}`,
      onCreated: (id, parts) =>
        this.#session.journal.attachUpload(batch.batchKey, op.position, id, parts),
      signal,
    });
    if (attempt.kind === 'uploaded')
      this.#session.journal.attachUploadEtag(batch.batchKey, op.position, attempt.etag);
    const cutByBatchStop = attempt.kind === 'transient' && cancel.aborted;
    if (!cutByBatchStop) member.attempt = attempt;
    if (attempt.kind === 'uploaded')
      return { kind: 'content', content: { kind: 'upload', uploadId: attempt.uploadId } };
    if (attempt.kind === 'changed') return { kind: 'changed', path: operation.path };
    if (
      attempt.kind === 'staging-refused' ||
      attempt.kind === 'identity-refused' ||
      attempt.kind === 'client-outdated'
    )
      throw stagingStop(attempt, operation, batch.identity, this.#session);
    throw new FolderSyncNotReadyError(attempt.kind);
  }

  async #readmitted(
    member: Publication,
    op: JournalOperation,
    permit: SafetyPermit,
    signal: AbortSignal,
  ): Promise<Readmission> {
    return this.#session.parked(permit, async () => {
      for (;;) {
        if ((await member.readmit(signal)) === 'changed')
          return { kind: 'changed', path: targetPath(op.operation) };
        if (!(await permit.readmit(signal))) return { kind: 'admitted' };
      }
    });
  }

  async rename(
    fromPath: RelPath,
    toPath: RelPath,
    expected: AssetRecord | undefined,
    _signal?: AbortSignal,
    assertAdmitted?: () => void,
  ): Promise<AssetRenameOutcome> {
    return this.#guard(async (identity, admission): Promise<AssetRenameOutcome> => {
      const api = this.#session.api;
      const subjects: FolderSyncSnapshotSubject[] = [
        ...pathSubjects([fromPath], false),
        ...pathSubjects([toPath]),
      ];
      const view = new SnapshotIndex((await api.snapshot(identity, subjects)).entries);
      const source = view.at(fromPath);
      if (source === undefined || source.kind === 'unavailable') return TRANSIENT;
      if (source.kind !== 'asset') return { kind: 'source-gone' };
      if (source.path !== fromPath || !matchesRecord(source, expected)) return { kind: 'stale' };
      const destination = view.at(toPath);
      if (
        destination?.kind === 'asset' &&
        destination.item.itemId !== source.item.itemId &&
        destination.path !== toPath
      )
        return { kind: 'name-clash', clashesWith: destination.path as RelPath };
      const dependencies = await api.snapshot(identity, [], [{ item: source.item, toPath }]);
      const dependency = dependencies.dependencies[0];
      if (dependency === undefined) return TRANSIENT;
      if (dependency.kind !== 'complete')
        return dependency.reason === 'too_large'
          ? { kind: 'refused', reason: 'too-many-references' }
          : dependency.reason === 'missing'
            ? { kind: 'source-gone' }
            : TRANSIENT;
      const builder = new ManifestBuilder(view);
      let renameId: string;
      try {
        renameId = builder.rename(
          'asset_rename',
          fromPath,
          toPath,
          source.item,
          source.version,
          dependency.references,
        );
      } catch (error) {
        if (error instanceof ManifestProblemError)
          return error.problem.code === 'occupied' || error.problem.code === 'parent-blocked'
            ? { kind: 'name-taken' }
            : TRANSIENT;
        throw error;
      }
      const sources = addReferrerRepairs(builder, dependency, source.item, toPath, renameId);
      const repairRefused = (refusal: {
        readonly operationId: string;
        readonly reason: string;
      }): AssetRenameOutcome => {
        this.#log.warn(
          {
            reason: refusal.reason,
            renamedPath: toPath,
            referrerPath: sources.get(refusal.operationId)?.path,
          },
          'an attachment rename applied but a link repair it needed was refused',
        );
        return {
          kind: 'renamed',
          pendingRepairs: dependency.referrers.map((referrer) => ({
            path: referrer.path,
            documentId: referrer.item.itemId,
          })),
        };
      };
      let result: AutomaticResult;
      try {
        result = await this.#session.runAutomatic(identity, plan(builder), {
          assertAdmitted: () => admission.run(() => assertAdmitted?.()),
          admit: (op) =>
            op.kind === 'asset_rename'
              ? this.#session.gate.require('remote-asset-rename', { relPath: toPath })
              : this.#session.gate.require('derived-write', { relPath: targetPath(op.operation) }),
          content: async (op) => contentFor(sources, op.operationId),
        });
      } catch (error) {
        if (error instanceof FolderSyncUnknownRefusalError && error.operationId !== renameId)
          return repairRefused(error);
        throw error;
      }
      if (result.kind === 'applied') return { kind: 'renamed' };
      if (result.operationId !== renameId) return repairRefused(result);
      return renameRefusal(result.reason);
    });
  }

  async delete(
    path: RelPath,
    expected: AssetRecord | undefined,
    _signal?: AbortSignal,
    assertAdmitted?: () => void,
  ): Promise<AssetDeleteOutcome> {
    return this.#guard(async (identity, admission): Promise<AssetDeleteOutcome> => {
      const subjects: FolderSyncSnapshotSubject[] =
        expected === undefined
          ? pathSubjects([path], false)
          : [{ kind: 'item', item: { kind: 'asset', itemId: expected.assetId } }];
      const view = new SnapshotIndex(
        (await this.#session.api.snapshot(identity, subjects)).entries,
      );
      const entry =
        expected === undefined
          ? view.at(path)
          : view.item({ kind: 'asset', itemId: expected.assetId });
      if (entry === undefined || entry.kind === 'unavailable') return TRANSIENT;
      if (entry.kind !== 'asset') return { kind: 'already-gone' };
      if (entry.path !== path || !matchesRecord(entry, expected)) return { kind: 'stale' };
      const builder = new ManifestBuilder(new SnapshotIndex([]));
      builder.delete('asset_delete', path, entry.item, entry.version);
      const result = await this.#session.runAutomatic(identity, plan(builder), {
        assertAdmitted: () => admission.run(() => assertAdmitted?.()),
        admit: () => this.#session.gate.require('remote-asset-delete', { relPath: path }),
        content: async () => ({ kind: 'none' }),
      });
      if (result.kind === 'applied') return { kind: 'deleted' };
      return result.reason === 'stale_version' || result.reason === 'identity_changed'
        ? { kind: 'stale' }
        : TRANSIENT;
    });
  }

  async #planPublication(
    builder: ManifestBuilder,
    view: SnapshotIndex,
    member: Publication,
  ): Promise<string | UploadCreateOutcome> {
    const { input, localPath, admission } = member;
    const content = {
      digest: `sha256:${input.sha256}`,
      length: input.size,
      contentType: input.contentType,
      ...(input.executable === undefined ? {} : { executable: input.executable }),
    };
    const { target } = input;
    if (target.kind === 'replace') {
      const item: ItemRef = { kind: 'asset', itemId: target.assetId };
      const entry = view.item(item);
      if (entry === undefined || entry.kind === 'unavailable') return TRANSIENT;
      if (entry.kind !== 'asset') return { kind: 'record-gone' };
      const current = etagOfEntry(entry);
      if (current !== target.ifMatch) return { kind: 'stale', currentEtag: current };
      return builder.update('asset_update', entry.path, item, entry.version, content);
    }
    const path = target.folder === '' ? input.name : `${target.folder}/${input.name}`;
    const existing = view.at(path);
    if (existing?.kind === 'asset' && existing.path !== path)
      return { kind: 'name-clash', clashesWith: existing.path as RelPath };
    if (
      existing?.kind === 'asset' &&
      existing.content.length === content.length &&
      (await this.#sameContent(existing, content.digest, localPath, admission))
    ) {
      const assetId = parseAssetId(existing.item.itemId);
      if (assetId === null) return TRANSIENT;
      return {
        kind: 'deduped',
        assetId,
        path: existing.path as RelPath,
        etag: etagOfEntry(existing),
      };
    }
    if (!validateDestinationPath(path).ok) return { kind: 'name-refused' };
    try {
      return input.naming === 'exact'
        ? builder.create('asset_create', path, content)
        : builder.createKeepingName(path, content);
    } catch (error) {
      if (!(error instanceof ManifestProblemError)) throw error;
      return error.problem.code === 'unavailable' ? TRANSIENT : { kind: 'name-refused' };
    }
  }

  async #sameContent(
    existing: AssetEntry,
    digest: string,
    localPath: string,
    admission: AdmissionCheck,
  ): Promise<boolean> {
    const named = existing.content.digest;
    if (named.kind === 'sha256') return digest === `sha256:${named.value}`;
    const digester = servedDigester(named.partSize);
    const relPath = toPosix(relative(this.#session.gate.rootPath, localPath));
    const assertAdmitted = () =>
      admission.run(() => {
        admission.assert();
        this.#assertAdmitted(relPath);
      });
    const opened = await openContainedFile(
      this.#session.gate.rootPath,
      relPath,
      undefined,
      assertAdmitted,
    );
    if (opened.kind !== 'opened') return false;
    try {
      for await (const chunk of readContainedChunks(opened.handle, assertAdmitted))
        digester.update(chunk);
    } finally {
      await opened.handle.close();
    }
    const actual = digester.finish();
    return (
      actual.byteLength === existing.content.length &&
      `sha256:${actual.sha256}` === digest &&
      (await servedDigestMatches(actual, named))
    );
  }

  async #refused(
    identity: FolderSyncBindingIdentity,
    reason: FolderSyncOperationRefusalReason,
    { target, naming }: UploadCreateInput,
  ): Promise<UploadCreateOutcome> {
    switch (reason) {
      case 'stale_version':
      case 'identity_changed':
        return target.kind === 'mint'
          ? { kind: 'name-refused' }
          : this.#currentEtag(identity, target.assetId);
      case 'destination_conflict':
        return target.kind === 'mint' && naming === 'exact'
          ? { kind: 'name-taken' }
          : { kind: 'name-refused' };
      case 'invalid_name':
      case 'parent_changed':
        return { kind: 'name-refused' };
      case 'storage_full':
        return { kind: 'storage-full' };
      case 'storage_limit_reached':
        return { kind: 'storage-limit' };
      case 'permission_changed':
        return { kind: 'lost-access' };
      default:
        return TRANSIENT;
    }
  }

  async #currentEtag(
    identity: FolderSyncBindingIdentity,
    assetId: AssetId,
  ): Promise<UploadCreateOutcome> {
    const item = { kind: 'asset' as const, itemId: assetId };
    const view = new SnapshotIndex(
      (await this.#session.api.snapshot(identity, [{ kind: 'item', item }])).entries,
    );
    const entry = view.item(item);
    if (entry === undefined || entry.kind === 'unavailable') return TRANSIENT;
    if (entry.kind !== 'asset') return { kind: 'record-gone' };
    return { kind: 'stale', currentEtag: etagOfEntry(entry) };
  }

  async #completeUnowned(
    base: AssetBaseHttp,
    uploadId: string,
    options?: UploadCallOptions,
  ): Promise<UploadCompleteOutcome> {
    const ended = await base.endUpload(uploadId, 'discard', options);
    if (ended.kind === 'ended' || ended.kind === 'complete')
      return { kind: 'ended', reason: 'discarded' };
    return TRANSIENT;
  }

  async #guard<T>(
    body: (
      identity: FolderSyncBindingIdentity,
      admission: AdmissionCheck,
    ) => Promise<T | { kind: 'transient' }>,
  ): Promise<T | { kind: 'transient' }> {
    const admission = new AdmissionCheck(() => {});
    try {
      return await admission.preserve(() =>
        this.#session.exclusive((identity) => body(identity, admission)),
      );
    } catch (error) {
      admission.throwIfFailed();
      return this.#failure(error);
    }
  }

  #failure(error: unknown): typeof TRANSIENT | typeof UNREACHABLE {
    if (isSafetyRefusal(error)) throw error;
    if (failureOf(error)?.kind === 'unreachable') return UNREACHABLE;
    if (error instanceof FolderSyncNotReadyError || error instanceof FolderSyncOutcomeUnknownError)
      return TRANSIENT;
    this.#log.warn(
      { err: error instanceof Error ? error : new Error(String(error)) },
      'a folder sync attachment operation failed; it is retried',
    );
    return TRANSIENT;
  }
}

function publishedUpload(
  receipt: FolderSyncReceipt,
  attempt: UploadAttempt | undefined,
): UploadCreateOutcome {
  const assetId = parseAssetId(receipt.item.itemId);
  if (assetId === null || receipt.result.state !== 'present' || attempt?.kind !== 'uploaded')
    return TRANSIENT;
  return {
    kind: 'published',
    uploadId: attempt.uploadId,
    assetId,
    path: receipt.result.path as RelPath,
    etag: attempt.etag,
  };
}

function stopping(member: UploadGroupMember, signal: AbortSignal): AbortSignal {
  const stopped = member.options.signal;
  return stopped === undefined ? signal : AbortSignal.any([signal, stopped]);
}

function stoppingOperation(error: unknown): string | null {
  return error instanceof FolderSyncOperationFailedError && 'operationId' in error.stop
    ? error.stop.operationId
    : null;
}

function refusedUpload(refusal: UploadRefusal): UploadCreateOutcome {
  return refusal.kind === 'path-refused' ? TRANSIENT : refusal;
}

function renameRefusal(reason: FolderSyncOperationRefusalReason): AssetRenameOutcome {
  switch (reason) {
    case 'stale_version':
    case 'identity_changed':
    case 'dependency_changed':
      return { kind: 'stale' };
    case 'invalid_name':
      return { kind: 'refused', reason: 'invalid-path' };
    case 'destination_conflict':
    case 'parent_changed':
      return { kind: 'name-taken' };
    default:
      return TRANSIENT;
  }
}
