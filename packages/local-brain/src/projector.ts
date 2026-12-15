import { createHash, randomUUID } from 'node:crypto';
import { type BigIntStats, lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import {
  type HostNameRules,
  localDiskNameHold,
  localDiskSegmentHazard,
} from '@inkeep/openknowledge-core/asset-naming';
import { atomicTempPath } from '@inkeep/openknowledge-core/server';
import {
  CustodyStore,
  createLinkReplace,
  createNativeExchange,
  type DiskLinkFs,
  type DocKey,
  type DocMapping,
  encodePublication,
  equalPublicationBytes,
  equalPublishedFiles,
  type HeldPublication,
  type ManagedCopyPaths,
  type MaterializationCustody,
  type MaterializeResult,
  Materializer,
  type OwnedPublicationLink,
  PUBLICATION_OP_ID,
  PublicationFileError,
  type PublicationFsAdapter,
  type PublicationRecord,
  type PublishedFile,
  publicationArtifactPath,
  readPublicationFile,
  SymlinkCycleError,
  Trash,
  WriteEscapeError,
} from '@inkeep/openknowledge-daemon';
import { publishFile, syncFileAndParents } from '@inkeep/openknowledge-native-config';
import {
  getLogger,
  serializeError,
  tracedExchange,
  tracedFlush,
  tracedLink,
  tracedMkdir,
  tracedRename,
  tracedRm,
  tracedSymlinkSync,
  tracedWriteFile,
} from '@inkeep/openknowledge-server';
import type { BrainStorageBundle as ProjectStorageBundle } from '@inkeep/openknowledge-sqlite-storage/brain-storage';
import type {
  BrainDb as ProjectDb,
  BrainTransaction as ProjectTransaction,
} from '@inkeep/openknowledge-sqlite-storage/db/contract';
import {
  LocalProjectionJournal,
  type ProjectionObligation,
} from '@inkeep/openknowledge-sqlite-storage/local-projection/journal';
import { portablePathKey } from '@inkeep/openknowledge-sqlite-storage/registry/catalog/portable-name';
import type { AssetReconcileScope, LocalAssetLane } from './asset-lane.ts';
import {
  destinationConflictPaths,
  destinationHoldPath,
  latestObligation,
} from './destination-holds.ts';
import { recordDisplacedVersion } from './displaced-versions.ts';
import { yieldIfEventLoopStarved } from './event-loop-turn.ts';
import type { BaselinePredicate } from './file-intake.ts';
import {
  belongsToAnotherFolder,
  type FolderHold,
  type FolderHolds,
  LIVE_FOLDER_PATHS,
  LocalFolderProjector,
  leavesOldFolder,
  pathCovers,
  recordedContentUnder,
  replacedFolder,
} from './folder-projector.ts';
import { GitTransitionDuringPass } from './git-fence.ts';
import {
  BrainFolderGoneError,
  fileSignature,
  type HeldEntryKind,
  type HeldEntryReason,
  type ImportedFile,
  LOCAL_DISK_NAME_RULES,
  landedFileIdentity,
  type RootIdentity,
  rootIdentityOf,
  sameRootFolder,
  spelledOnDisk,
} from './inventory.ts';
import { type LocalLinkProjection, projectLocalLinks, retireLocalLinks } from './local-links.ts';
import { isMissingPathError } from './locator.ts';
import {
  type NameClash,
  ProjectionNamespace,
  pendingProjectionDocs,
  wholeNamespaceClashes,
} from './projection-namespace.ts';
import {
  classifyFileFailure,
  FailureMemory,
  type PublicationFailure,
} from './publication-failure.ts';

export interface LocalProjectorOptions {
  readonly db: ProjectDb;
  readonly bindingId: string;
  readonly folder: string;
  readonly fsAdapter?: PublicationFsAdapter;
  readonly holdPublication?: (relPath: string) => boolean;
  readonly transactCanonical?: ProjectStorageBundle['transactCanonical'];
  readonly onPublished?: (ticket: ProjectionObligation, replicaUpdate: Uint8Array) => Promise<void>;
  readonly logger?: Pick<ReturnType<typeof getLogger>, 'warn'>;
  readonly assets?: Pick<LocalAssetLane, 'reconcile'>;
  readonly gitFence?: { unchanged(): boolean };
  readonly keepsBaseline?: BaselinePredicate;
  readonly rendersAsBaseline?: BaselinePredicate;
  readonly nameRules?: HostNameRules;
  readonly verifyNameClashes?: boolean;
  readonly syncTrashDir?: string;
  readonly diskLinkFs?: DiskLinkFs;
  readonly managedCopies?: ManagedCopyPaths;
}

export type HeldName = {
  readonly relPath: string;
  readonly kind: HeldEntryKind;
} & (
  | {
      readonly hazard: 'hard-link' | 'symlink';
      readonly kind: 'document';
      readonly atNewPath?: true;
      readonly clashesWith?: undefined;
    }
  | {
      readonly hazard: Exclude<HeldEntryReason, 'name-clash'>;
      readonly atNewPath?: undefined;
      readonly clashesWith?: undefined;
    }
  | {
      readonly hazard: 'file-type';
      readonly kind: 'document' | 'folder';
      readonly atNewPath?: undefined;
      readonly clashesWith?: undefined;
    }
  | { readonly hazard: 'name-clash'; readonly atNewPath?: undefined; readonly clashesWith: string }
);

export interface OutsideFileHold {
  readonly relPath: string;
  readonly hazard: 'outside-file';
  readonly page: 'new' | 'renamed';
}

export interface RecoveryHold {
  readonly docId: string;
  readonly hold: ProjectionPathHold | OutsideFileHold;
}

type FailedPublication = PublicationFailure & {
  readonly docId: string;
  readonly relPath: string;
};

export interface ProjectionPass {
  readonly settled: number;
  readonly conflicts: readonly string[];
  readonly heldFolders?: readonly FolderHold[];
  readonly heldNames?: readonly HeldName[];
  readonly outsideFileHolds?: readonly OutsideFileHold[];
  readonly recoveryHolds?: readonly RecoveryHold[];
  readonly failedPublications?: readonly FailedPublication[];
  readonly fenced?: boolean;
  readonly stopped?: boolean;
}

function withHeldFolders(pass: ProjectionPass, holds: FolderHolds): ProjectionPass {
  const heldFolders = holds.reported();
  return heldFolders.length > 0 ? { ...pass, heldFolders } : pass;
}

type PublicationAdmission =
  | { readonly kind: 'unrelated' }
  | { readonly kind: 'accounted' | 'conflict'; readonly docId: string };

type ProjectorQueue =
  | { readonly kind: 'drain' | 'recover'; readonly operation: Promise<ProjectionPass> }
  | { readonly kind: 'admit'; readonly operation: Promise<PublicationAdmission> };

class RecordedProjectionConflict extends Error {}

class PublicationTargetChanged extends Error {
  readonly bytes: Uint8Array | null;
  readonly reason: string;

  constructor(
    bytes: Uint8Array | null,
    reason = bytes === null ? 'external-deletion' : 'external-edit',
  ) {
    super('File changed during publication');
    this.bytes = bytes;
    this.reason = reason;
  }
}

class ProjectionPathRefusal extends Error {}

export type ProjectionPathHold = HeldName & {
  readonly hazard: 'hard-link' | 'symlink' | 'file-type';
};

function onNewPath(hold: ProjectionPathHold, pageFile: string | undefined): ProjectionPathHold {
  if (hold.kind !== 'document' || hold.hazard === 'file-type' || pageFile === hold.relPath)
    return hold;
  return { relPath: hold.relPath, kind: 'document', hazard: hold.hazard, atNewPath: true };
}

export class ProjectionPathHeld extends ProjectionPathRefusal {
  readonly hold: ProjectionPathHold;

  constructor(hold: ProjectionPathHold) {
    super(
      hold.hazard === 'file-type'
        ? 'Projection path has an incompatible file type'
        : 'Projection refuses symlinks and hardlink aliases',
    );
    this.hold = hold;
  }
}

class PublicationFenced extends Error {
  readonly retained: { readonly bytes: Uint8Array | null } | undefined;

  constructor(retained?: { readonly bytes: Uint8Array | null }) {
    super('Git changed the worktree before the publication settled');
    this.retained = retained;
  }
}

function isFenceStop(error: unknown): boolean {
  return error instanceof PublicationFenced || error instanceof GitTransitionDuringPass;
}

type RecoveryFailureKind =
  | PublicationFileError['kind']
  | 'path-refusal'
  | 'symlink-cycle'
  | 'write-escape'
  | 'access-denied'
  | 'not-permitted'
  | 'not-found'
  | 'not-directory'
  | 'is-directory';

const RECOVERY_REFUSED = 'publication-recovery-refused:';

type HeldDestinationRelease =
  | 'released'
  | 'stayed'
  | { readonly declined: HeldPublication['reason'] };
const DESTINATION_CHANGED = 'publication-destination-changed';
const NON_UTF8_SIDE = '[Non-UTF-8 bytes retained in recovery storage]';

const RETRYABLE_RECOVERY_FAILURES = {
  'changed-during-read': true,
  'not-regular-file': false,
  'path-refusal': false,
  'symlink-cycle': false,
  'write-escape': false,
  'access-denied': true,
  'not-permitted': true,
  'not-found': true,
  'not-directory': false,
  'is-directory': false,
} as const satisfies Record<RecoveryFailureKind, boolean>;

const FILE_ERROR_RECOVERY_FAILURES = new Map<string, RecoveryFailureKind>([
  ['EACCES', 'access-denied'],
  ['EPERM', 'not-permitted'],
  ['ENOENT', 'not-found'],
  ['ELOOP', 'symlink-cycle'],
  ['ENOTDIR', 'not-directory'],
  ['EISDIR', 'is-directory'],
]);

function recoveryFailureKind(error: unknown): RecoveryFailureKind | undefined {
  if (error instanceof PublicationFileError) return error.kind;
  if (error instanceof ProjectionPathRefusal) return 'path-refusal';
  if (error instanceof SymlinkCycleError) return 'symlink-cycle';
  if (error instanceof WriteEscapeError && error.refusal !== 'path-traversal')
    return 'write-escape';
  if (error instanceof Error && 'code' in error && typeof error.code === 'string')
    return FILE_ERROR_RECOVERY_FAILURES.get(error.code);
  return undefined;
}

function stoppedPublicationVersions(publication: PublicationRecord): (Uint8Array | null)[] {
  return [
    publication.accountedBytes,
    publication.incomingBytes,
    publication.displacedBytes,
    publication.localBytes,
  ];
}

interface RecoveredProjection {
  readonly workspaceId: string;
  readonly relPath: string;
  readonly file: PublishedFile;
}

function text(bytes: Uint8Array | null): string {
  return bytes === null
    ? ''
    : new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
}

function strictText(bytes: Uint8Array): string | undefined {
  try {
    return text(bytes);
  } catch {
    return undefined;
  }
}

function conflictSideText(bytes: Uint8Array | null): string {
  return bytes === null ? '' : (strictText(bytes) ?? NON_UTF8_SIDE);
}

function acceptsBytes(
  predicate: BaselinePredicate | undefined,
  relPath: string,
  baseline: Uint8Array,
  source: Uint8Array,
): boolean {
  if (predicate === undefined) return false;
  const baselineText = strictText(baseline);
  const sourceText = strictText(source);
  return (
    baselineText !== undefined &&
    sourceText !== undefined &&
    predicate(relPath, baselineText, sourceText)
  );
}

function entrySignature(path: string): string {
  let entry: BigIntStats | undefined;
  try {
    entry = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  } catch (error) {
    return `unreadable:${error instanceof Error && 'code' in error ? String(error.code) : ''}`;
  }
  if (entry === undefined) return 'absent';
  return `${entry.isFile() ? 'file' : 'other'}:${fileSignature(entry)}:${entry.nlink}`;
}

function publishNatively(from: string, to: string): Promise<void> {
  return tracedRename(from, to, async () => {
    publishFile(from, to, false);
  });
}

function replaceNatively(from: string, to: string): Promise<void> {
  return tracedRename(from, to, async () => {
    publishFile(from, to, true);
  });
}

function syncNatively(path: string): Promise<void> {
  return tracedFlush(path, async () => syncFileAndParents(path));
}

type SourceRemoval = NonNullable<PublicationRecord['sourceRemoval']>;

type PublishOutcome =
  | 'settled'
  | 'conflict'
  | 'stale'
  | 'deferred'
  | 'fenced'
  | { readonly occupied: NameClash };

function sameFileMovedAside(moved: PublishedFile, expected: PublishedFile): boolean {
  return equalPublishedFiles(moved, { ...expected, ctimeNs: moved.ctimeNs });
}

function holdsSameBytes(current: PublishedFile, expected: PublishedFile): boolean {
  return (
    current.fileIdentity === expected.fileIdentity &&
    equalPublicationBytes(current.bytes, expected.bytes)
  );
}

function stoppedPublicationAside(publication: PublicationRecord): string {
  return publicationArtifactPath(publication.relPath, publication, 'aside');
}

function mappedSeq(tx: ProjectTransaction, key: DocKey): number | undefined {
  return tx.query<{ seq: number }>(
    'SELECT seq FROM doc_mapping WHERE workspace_id = ? AND doc_id = ?',
    [key.workspaceId, key.docId],
  ).rows[0]?.seq;
}

export function localCustodyKey(ticket: ProjectionObligation): DocKey {
  return {
    workspaceId: `${ticket.bindingId}:${ticket.generation}:${ticket.bindingEpoch}`,
    docId: ticket.docId,
  };
}

export class LocalProjector {
  readonly #db: ProjectDb;
  readonly #bindingId: string;
  readonly #folder: string;
  readonly #root: RootIdentity;
  readonly #fs: PublicationFsAdapter;
  readonly #transact: ProjectStorageBundle['transactCanonical'];
  readonly #onPublished: LocalProjectorOptions['onPublished'];
  readonly #log: Pick<ReturnType<typeof getLogger>, 'warn'>;
  #queue: ProjectorQueue | undefined;
  #closed = false;
  readonly #recovered = new Map<string, RecoveredProjection>();
  readonly #unchangedHolds = new Map<string, string>();
  readonly #reportedStuckPutBacks = new Set<string>();
  readonly #reportedRecoveryFailures = new Map<
    string,
    {
      readonly publicationId?: string;
      readonly kind: RecoveryFailureKind;
      readonly release?: string;
    }
  >();
  readonly #pageFailures = new FailureMemory((docId, { relPath, failure }, error) =>
    this.#warnFailure({ docId, relPath, code: failure.code }, error),
  );
  readonly #folderFailures = new FailureMemory((folderId, { relPath, failure }, error) =>
    this.#warnFailure({ folderId, relPath, code: failure.code }, error),
  );
  readonly #assets: LocalProjectorOptions['assets'];
  readonly #holdPublication: LocalProjectorOptions['holdPublication'];
  readonly #gitFence: LocalProjectorOptions['gitFence'];
  readonly #keepsBaseline: LocalProjectorOptions['keepsBaseline'];
  readonly #rendersAsBaseline: LocalProjectorOptions['rendersAsBaseline'];
  readonly #nameRules: HostNameRules;
  readonly #namespace: ProjectionNamespace;
  readonly #verifyNameClashes: boolean;
  readonly #linkTrash: Trash | undefined;
  readonly #diskLinkFs: DiskLinkFs | undefined;
  readonly #managedCopies: ManagedCopyPaths | undefined;
  #reportedLinks = new Map<string, string>();

  constructor(options: LocalProjectorOptions) {
    this.#db = options.db;
    this.#nameRules = options.nameRules ?? LOCAL_DISK_NAME_RULES;
    this.#gitFence = options.gitFence;
    this.#keepsBaseline = options.keepsBaseline;
    this.#rendersAsBaseline = options.rendersAsBaseline;
    this.#onPublished = options.onPublished;
    this.#log = options.logger ?? getLogger('local-projector');
    this.#assets = options.assets;
    this.#holdPublication = options.holdPublication;
    this.#transact = options.transactCanonical ?? ((body) => options.db.transaction(body));
    this.#bindingId = options.bindingId;
    this.#namespace = new ProjectionNamespace(options.bindingId);
    this.#verifyNameClashes = options.verifyNameClashes === true;
    this.#folder = realpathSync(options.folder);
    this.#root = rootIdentityOf(this.#folder, lstatSync(this.#folder, { bigint: true }));
    this.#fs = options.fsAdapter ?? this.#nativeFs();
    this.#diskLinkFs = options.diskLinkFs;
    this.#managedCopies = options.managedCopies;
    this.#linkTrash =
      options.syncTrashDir === undefined
        ? undefined
        : new Trash({ boundFolder: this.#folder, trashDir: options.syncTrashDir });
    this.#assertRoot();
  }

  #linkProjection(
    skip: (relPath: string) => boolean,
    reported: Map<string, string>,
  ): LocalLinkProjection {
    const report = (relPath: string, reason: string, warn: () => void): void => {
      if (reported.get(relPath) !== reason && this.#reportedLinks.get(relPath) !== reason) warn();
      reported.set(relPath, reason);
    };
    return {
      transact: this.#transact,
      bindingId: this.#bindingId,
      folder: this.#folder,
      trash: this.#linkTrash,
      ...(this.#diskLinkFs !== undefined && { fs: this.#diskLinkFs }),
      ...(this.#managedCopies !== undefined && { managedCopies: this.#managedCopies }),
      skip,
      assertLanding: () => {
        this.#assertRoot();
        this.#assertFence();
      },
      failed: (relPath, error) => {
        if (isFenceStop(error)) throw error;
        report(relPath, error instanceof Error ? error.message : String(error), () =>
          this.#log.warn({ err: error, relPath }, 'A link was not written to the folder'),
        );
      },
      held: (relPath, unbacked) =>
        report(relPath, JSON.stringify(unbacked), () =>
          this.#log.warn(
            { relPath, unbacked },
            'A link was not written over a folder holding files the project does not have',
          ),
        ),
    };
  }

  #nativeFs(): PublicationFsAdapter {
    const exchange = createNativeExchange({ logger: getLogger('publication-exchange') });
    const linkReplace = createLinkReplace({
      link: tracedLink,
      unlink: (path) => tracedRm(path),
      rename: replaceNatively,
      sync: syncNatively,
      logger: getLogger('publication-link-replace'),
    });
    return {
      writeFile: async (path, content, opts) => {
        await tracedWriteFile(path, content, { ...opts, flag: 'wx', flush: true });
      },
      rename: tracedRename,
      publish: publishNatively,
      unlink: (path) => tracedRm(path),
      exchange: {
        supports: (target, purpose) => exchange.supports(target, purpose),
        swap: (from, to, purpose) =>
          tracedExchange(from, to, () => exchange.swap(from, to, purpose)),
      },
      linkReplace,
    };
  }

  drain(
    options: {
      readonly skip?: (relPath: string) => boolean;
      readonly scope?: AssetReconcileScope;
    } = {},
  ): Promise<ProjectionPass> {
    return this.#enqueueProjection('drain', options);
  }

  close(): void {
    this.#closed = true;
  }

  async heldMove(revision: ProjectionObligation): Promise<ProjectionPathHold | undefined> {
    const mapping = await this.#transact((tx) =>
      CustodyStore.fromTransaction(tx).readMapping(localCustodyKey(revision)),
    );
    if (mapping === null || mapping.relPath === revision.relPath) return undefined;
    const held =
      this.#holdAt(revision.relPath) ??
      (this.#moveLeavesUntouched(mapping.relPath) ? undefined : this.#holdAt(mapping.relPath));
    return held === undefined ? undefined : onNewPath(held, mapping.relPath);
  }

  recoverOwnedPublications(
    options: { readonly skip?: (relPath: string) => boolean } = {},
  ): Promise<ProjectionPass> {
    return this.#enqueueProjection('recover', options);
  }

  #enqueueProjection(
    kind: 'drain' | 'recover',
    options: { readonly skip?: (relPath: string) => boolean; readonly scope?: AssetReconcileScope },
  ): Promise<ProjectionPass> {
    const queued = this.#queue;
    if (queued === undefined && this.#closed)
      return Promise.resolve({ settled: 0, conflicts: [], stopped: true });
    if (queued !== undefined) {
      if (queued.kind === kind) return queued.operation;
      return queued.operation.then(() =>
        kind === 'drain' ? this.drain(options) : this.recoverOwnedPublications(options),
      );
    }
    const heldNames = new Map<string, HeldName>();
    const heldByName = (relPath: string, kind: HeldEntryKind): boolean => {
      const held = localDiskNameHold(relPath, this.#nameRules);
      if (held === null) return false;
      heldNames.set(held.relPath, {
        ...held,
        kind: held.relPath === relPath ? kind : 'folder',
      });
      return true;
    };
    const skip = (relPath: string) =>
      options.skip?.(relPath) === true || this.#holdPublication?.(relPath) === true;
    const hold = (held: HeldName): void => {
      heldNames.set(held.relPath, held);
    };
    const operation = (
      kind === 'drain'
        ? this.#run(skip, heldByName, hold, options.scope ?? 'folder')
        : this.#recoverOwned(skip)
    )
      .then(
        (pass): ProjectionPass =>
          heldNames.size === 0
            ? pass
            : {
                ...pass,
                heldNames: [...heldNames.values()].sort((a, b) =>
                  a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0,
                ),
              },
      )
      .catch((error: unknown): ProjectionPass => {
        if (isFenceStop(error)) return { settled: 0, conflicts: [], fenced: true };
        throw error;
      })
      .finally(() => {
        this.#queue = undefined;
      });
    this.#queue = { kind, operation };
    return operation;
  }

  admitPublicationDestination(
    file: ImportedFile,
    ownerDocId: string | undefined,
  ): Promise<PublicationAdmission> {
    const queued = this.#queue;
    if (queued !== undefined)
      return queued.operation.then(() => this.admitPublicationDestination(file, ownerDocId));
    const operation = this.#admitPublication(file, ownerDocId).finally(() => {
      this.#queue = undefined;
    });
    this.#queue = { kind: 'admit', operation };
    return operation;
  }

  async #admitPublication(
    file: ImportedFile,
    ownerDocId: string | undefined,
  ): Promise<PublicationAdmission> {
    this.#assertRoot();
    const candidate = await this.#transact((tx) => {
      const custody = CustodyStore.fromTransaction(tx);
      const candidates = custody
        .listPublications(this.#activeWorkspaceId(tx))
        .filter(
          ({ key, record }) =>
            record.relPath === file.relPath &&
            record.sourceRemoval !== null &&
            !record.sourceRemoval.completed &&
            record.sourceRemoval.relPath !== record.relPath &&
            custody.readMapping(key)?.relPath === record.sourceRemoval.relPath,
        );
      return candidates.length === 1 ? candidates[0] : undefined;
    });
    if (candidate === undefined) return this.#admitPendingRename(file, ownerDocId);
    if (ownerDocId !== undefined && ownerDocId !== candidate.key.docId)
      return { kind: 'unrelated' };
    const observed = await readPublicationFile(this.#target(file.relPath));
    const captured: PublishedFile = {
      bytes: file.bytes,
      fileIdentity: `${file.device}:${file.inode}`,
      size: file.bytes.byteLength,
      mtimeNs: file.modifiedNs,
      ctimeNs: file.changedNs,
    };
    const base = await this.#transact((tx) =>
      CustodyStore.fromTransaction(tx).readBase(candidate.key),
    );
    const acknowledgment = candidate.record.acknowledgedDestination;
    const accounted = (observation: PublishedFile | null) =>
      (base !== null && equalPublicationBytes(observation?.bytes ?? null, base.baseBytes)) ||
      (acknowledgment !== null && equalPublishedFiles(observation, acknowledgment.file));
    const unaccounted = [captured, observed].filter((observation) => !accounted(observation));
    if (unaccounted.length === 0) return { kind: 'accounted', docId: candidate.key.docId };
    const baseText = text(base?.baseBytes ?? null);
    const recorded = await this.#transact((tx) =>
      CustodyStore.fromTransaction(tx)
        .readConflicts(candidate.key)
        .filter((open) => open.reason === DESTINATION_CHANGED && open.base === baseText)
        .map((open) => open.ours),
    );
    const unrecorded = unaccounted.filter(
      (observation) => !recorded.includes(conflictSideText(observation?.bytes ?? null)),
    );
    if (unrecorded.length === 0) return { kind: 'conflict', docId: candidate.key.docId };
    const status = await LocalProjectionJournal.status(
      this.#db,
      this.#bindingId,
      candidate.key.docId,
    );
    const incoming =
      status.revision === null
        ? candidate.record.incomingBytes
        : await LocalProjectionJournal.readBytes(this.#db, status.revision);
    for (const observation of unrecorded) {
      await this.#recordConflict(candidate.key, {
        seq: status.revision?.operationId ?? candidate.record.seq,
        relPath: file.relPath,
        reason: DESTINATION_CHANGED,
        base: base?.baseBytes ?? null,
        local: observation?.bytes ?? null,
        incoming,
      });
    }
    return { kind: 'conflict', docId: candidate.key.docId };
  }

  async #admitPendingRename(
    file: ImportedFile,
    ownerDocId: string | undefined,
  ): Promise<PublicationAdmission> {
    if (ownerDocId === undefined) return { kind: 'unrelated' };
    const observed = await readPublicationFile(this.#target(file.relPath));
    if (
      !(await this.#pendingRenameAccounts(ownerDocId, file.relPath, [
        file.bytes,
        observed?.bytes ?? null,
      ]))
    )
      return { kind: 'unrelated' };
    await this.#transact((tx) => {
      const hold = this.#outsideFileHoldIn(tx, ownerDocId);
      if (hold?.relPath === file.relPath) CustodyStore.fromTransaction(tx).clearConflicts(hold.key);
    });
    return { kind: 'accounted', docId: ownerDocId };
  }

  async #pendingRenameAccounts(
    docId: string,
    relPath: string,
    observations: readonly (Uint8Array | null)[],
  ): Promise<boolean> {
    const { state, revision } = await LocalProjectionJournal.status(
      this.#db,
      this.#bindingId,
      docId,
    );
    if (
      revision === null ||
      revision.deleted ||
      revision.relPath !== relPath ||
      (state !== 'pending' && state !== 'conflict')
    )
      return false;
    const mapping = await this.#transact((tx) =>
      CustodyStore.fromTransaction(tx).readMapping(localCustodyKey(revision)),
    );
    if (mapping === null || mapping.relPath === relPath) return false;
    const incoming = await LocalProjectionJournal.readBytes(this.#db, revision);
    return observations.every((bytes) => equalPublicationBytes(bytes, incoming));
  }

  #activeWorkspaceId(tx: ProjectTransaction): string {
    const binding = tx.query<{ generation: string; binding_epoch: number }>(
      "SELECT generation, binding_epoch FROM local_projection_bindings WHERE binding_id = ? AND state = 'active'",
      [this.#bindingId],
    ).rows[0];
    if (!binding) throw new Error('Local project binding is not active');
    return `${this.#bindingId}:${binding.generation}:${binding.binding_epoch}`;
  }

  #outsideFileHoldIn(
    tx: ProjectTransaction,
    docId: string,
  ): (OutsideFileHold & { readonly key: DocKey }) | undefined {
    const custody = CustodyStore.fromTransaction(tx);
    const key = { workspaceId: this.#activeWorkspaceId(tx), docId };
    if (custody.readPublication(key) !== null) return undefined;
    const relPath = destinationHoldPath(tx, this.#bindingId, key);
    if (relPath === undefined) return undefined;
    const mapping = custody.readMapping(key);
    if (mapping?.relPath === relPath) return undefined;
    return { key, relPath, hazard: 'outside-file', page: mapping === null ? 'new' : 'renamed' };
  }

  async #releaseOutsideFileHolds(skip: (relPath: string) => boolean): Promise<OutsideFileHold[]> {
    const holds = await this.#transact((tx) =>
      CustodyStore.fromTransaction(tx)
        .docIdsWithConflicts(this.#activeWorkspaceId(tx))
        .flatMap((docId) => {
          const hold = this.#outsideFileHoldIn(tx, docId);
          return hold === undefined || skip(hold.relPath) ? [] : [hold];
        }),
    );
    const standing: OutsideFileHold[] = [];
    for (const { key, relPath, hazard, page } of holds) {
      if (!this.#outsideFileGone(key.docId, relPath)) {
        standing.push({ relPath, hazard, page });
        continue;
      }
      await this.#transact((tx) => {
        if (this.#outsideFileHoldIn(tx, key.docId)?.relPath === relPath)
          CustodyStore.fromTransaction(tx).clearConflicts(key);
      });
    }
    return standing;
  }

  #outsideFileGone(docId: string, relPath: string): boolean {
    try {
      const gone = lstatSync(this.#target(relPath), { throwIfNoEntry: false }) === undefined;
      this.#reportedRecoveryFailures.delete(docId);
      return gone;
    } catch (error) {
      const kind = recoveryFailureKind(error);
      if (kind === undefined) throw error;
      const reported = this.#reportedRecoveryFailures.get(docId);
      if (
        reported === undefined ||
        reported.publicationId !== undefined ||
        reported.kind !== kind
      ) {
        this.#reportedRecoveryFailures.set(docId, { kind });
        this.#log.warn(
          { docId, relPath, kind, err: error },
          'the path of a page held by an outside file could not be checked, so the hold stays until a later pass',
        );
      }
      return false;
    }
  }

  #releaseConflictsOfDeletedPages(tx: ProjectTransaction): void {
    const custody = CustodyStore.fromTransaction(tx);
    const workspaceId = this.#activeWorkspaceId(tx);
    for (const docId of custody.docIdsWithConflicts(workspaceId)) {
      const latest = latestObligation(tx, this.#bindingId, docId);
      if (latest === undefined || latest.deleted === 0) continue;
      const key = { workspaceId, docId };
      if (custody.readPublication(key) === null)
        this.#releaseToLatest(tx, key, latest.operation_id);
    }
  }

  #releaseToLatest(tx: ProjectTransaction, key: DocKey, latestOperationId: number): void {
    CustodyStore.fromTransaction(tx).clearConflicts(key);
    tx.query(
      `UPDATE local_projection_obligations SET superseded_by = ?
        WHERE binding_id = ? AND doc_id = ? AND operation_id < ?
          AND settled_at IS NULL AND superseded_by IS NULL`,
      [latestOperationId, this.#bindingId, key.docId, latestOperationId],
    );
  }

  #releaseConflictsAtOldPaths(tx: ProjectTransaction): void {
    const custody = CustodyStore.fromTransaction(tx);
    const workspaceId = this.#activeWorkspaceId(tx);
    for (const docId of custody.docIdsWithConflicts(workspaceId)) {
      const latest = latestObligation(tx, this.#bindingId, docId);
      if (latest === undefined || latest.deleted !== 0) continue;
      const key = { workspaceId, docId };
      if (custody.readPublication(key) !== null) continue;
      const leftBehind =
        destinationConflictPaths(tx, this.#bindingId, key)?.every(
          (raisedAt) => raisedAt !== latest.rel_path,
        ) === true;
      if (!leftBehind) continue;
      this.#releaseToLatest(tx, key, latest.operation_id);
    }
  }

  #assertRoot(): void {
    let current: BigIntStats;
    try {
      current = lstatSync(this.#folder, { bigint: true });
    } catch (error) {
      if (isMissingPathError(error)) throw new BrainFolderGoneError(this.#folder, 'missing');
      throw error;
    }
    if (
      !current.isDirectory() ||
      !sameRootFolder(this.#root, rootIdentityOf(this.#folder, current))
    )
      throw new BrainFolderGoneError(this.#folder, 'replaced');
  }

  #assertFence(): void {
    if (this.#gitFence?.unchanged() === false) throw new GitTransitionDuringPass();
  }

  async #isolatedFailure(error: unknown): Promise<PublicationFailure> {
    const classified = classifyFileFailure(error);
    if (classified?.stops !== 'page') throw error;
    this.#assertFence();
    await this.#transact((tx) => this.#activeWorkspaceId(tx));
    return classified.failure;
  }

  async #recoveryFault(
    error: unknown,
  ): Promise<{ readonly kind: RecoveryFailureKind } | { readonly failure: PublicationFailure }> {
    const kind = recoveryFailureKind(error);
    return kind === undefined ? { failure: await this.#isolatedFailure(error) } : { kind };
  }

  #warnFailure(fields: object, error: unknown): void {
    this.#log.warn(
      { ...fields, err: error },
      'a change could not be written to disk; it waits for the next pass while other pages keep saving',
    );
  }

  #target(
    relPath: string,
    ownedPair?: { readonly paths: readonly string[]; readonly fileIdentity: string },
  ): string {
    this.#assertRoot();
    portablePathKey(relPath);
    const parts = relPath.split('/');
    if (
      parts.some(
        (part) =>
          !part || part === '.' || part === '..' || part.includes('\\') || part.includes('\0'),
      )
    ) {
      throw new Error('Invalid projection path');
    }
    const target = resolve(this.#folder, relPath);
    if (!target.startsWith(`${this.#folder}${sep}`))
      throw new Error('Projection path escapes the folder');
    let path = this.#folder;
    for (const [index, part] of parts.entries()) {
      path = join(path, part);
      try {
        const entry = lstatSync(path, { bigint: true });
        const ownedLink =
          ownedPair?.paths.includes(path) &&
          entry.nlink === 2n &&
          `${entry.dev}:${entry.ino}` === ownedPair.fileIdentity;
        const heldPath = parts.slice(0, index + 1).join('/');
        const kind = index < parts.length - 1 ? 'folder' : 'document';
        if (entry.isSymbolicLink() || (entry.isFile() && entry.nlink > 1n && !ownedLink)) {
          throw new ProjectionPathHeld({
            relPath: heldPath,
            hazard: entry.isSymbolicLink() ? 'symlink' : 'hard-link',
            kind,
          });
        }
        if (kind === 'folder' ? !entry.isDirectory() : !entry.isFile()) {
          throw new ProjectionPathHeld({ relPath: heldPath, hazard: 'file-type', kind });
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
        throw error;
      }
    }
    return target;
  }

  async #capture(
    key: DocKey,
    relPath: string,
    bytes: Uint8Array | null,
    reason: string,
  ): Promise<void> {
    if (bytes !== null) {
      await this.#transact((tx) =>
        CustodyStore.fromTransaction(tx).captureFile(key, relPath, bytes, reason),
      );
    }
  }

  async #conflict(
    ticket: ProjectionObligation,
    base: Uint8Array | null,
    disk: Uint8Array | null,
    canonical: Uint8Array,
    reason: string,
  ): Promise<'conflict'> {
    return this.#recordConflict(localCustodyKey(ticket), {
      relPath: ticket.relPath,
      seq: ticket.operationId,
      base,
      local: disk,
      incoming: canonical,
      reason,
    });
  }

  async #recordConflict(
    key: DocKey,
    record: {
      readonly relPath: string;
      readonly seq: number;
      readonly base: Uint8Array | null;
      readonly local: Uint8Array | null;
      readonly incoming: Uint8Array;
      readonly reason: string;
    },
  ): Promise<'conflict'> {
    await this.#capture(key, record.relPath, record.local, record.reason);
    const observed = conflictSideText(record.local);
    const changed = await this.#transact((tx) => {
      this.#assertFence();
      const custody = CustodyStore.fromTransaction(tx);
      const conflict = {
        reason: record.reason,
        base: text(record.base),
        ours: observed,
        theirs: text(record.incoming),
      };
      if (
        !custody
          .readConflicts(key)
          .some(
            (open) =>
              open.reason === conflict.reason &&
              open.base === conflict.base &&
              open.ours === conflict.ours &&
              open.theirs === conflict.theirs,
          )
      ) {
        custody.recordConflict(key, conflict, record.seq);
        return true;
      }
      return false;
    });
    if (changed)
      this.#log.warn(
        { docId: key.docId, relPath: record.relPath, reason: record.reason },
        'document publication retained a local conflict',
      );
    return 'conflict';
  }

  #materializer(
    key: DocKey,
    current?: {
      readonly ticket: ProjectionObligation;
      readonly commitBase: MaterializationCustody['commitBase'];
      readonly beforeCapture?: () => Promise<void>;
    },
  ): Materializer {
    let publication: PublicationRecord | null = null;
    const exchange = this.#fs.exchange;
    const linkReplace = this.#fs.linkReplace;
    const publishedPath = () =>
      publication === null ? null : resolve(this.#folder, publication.relPath);
    const assertOwner = (custody: CustodyStore): void => {
      if (custody.readPublication(key)?.id !== publication?.id)
        throw new Error('Projection publication ownership changed');
    };
    const assertMutation = async (
      paths: readonly string[],
      requireCurrent: boolean,
      ownedLink?: OwnedPublicationLink,
    ) => {
      this.#assertRoot();
      await this.#transact((tx) => assertOwner(CustodyStore.fromTransaction(tx)));
      let ownedPair:
        | { readonly paths: readonly string[]; readonly fileIdentity: string }
        | undefined;
      if (ownedLink !== undefined) {
        if (publication === null || publication.id !== ownedLink.publicationId)
          throw new Error('Projection publication link ownership changed');
        const destination = resolve(this.#folder, publication.relPath);
        const source = publicationArtifactPath(destination, publication, ownedLink.source);
        const identity =
          ownedLink.source === 'stage' ? publication.stagedIdentity : publication.displacedIdentity;
        if (
          ownedLink.destinationPath !== destination ||
          paths.length !== 1 ||
          paths[0] !== source ||
          identity !== ownedLink.fileIdentity
        )
          throw new Error('Projection publication link ownership changed');
        ownedPair = { paths: [source, destination], fileIdentity: ownedLink.fileIdentity };
        for (const path of ownedPair.paths) {
          this.#target(relative(this.#folder, path).split(sep).join('/'), ownedPair);
          const entry = lstatSync(path, { bigint: true });
          if (!entry.isFile() || entry.nlink !== 2n || `${entry.dev}:${entry.ino}` !== identity)
            throw new Error('Projection publication link ownership changed');
        }
      }
      for (const path of paths)
        this.#target(relative(this.#folder, path).split(sep).join('/'), ownedPair);
      if (
        requireCurrent &&
        current !== undefined &&
        !(await LocalProjectionJournal.canPublish(this.#db, current.ticket))
      )
        throw new Error('Stale publication revision');
    };
    return new Materializer({
      boundFolder: this.#folder,
      logger: this.#log,
      ensureDirectory: async (path) => {
        await assertMutation(
          publication === null ? [] : [join(this.#folder, publication.relPath)],
          true,
        );
        await tracedMkdir(path, { recursive: true });
      },
      fsAdapter: {
        writeFile: async (path, content, options) => {
          await assertMutation([path], true);
          await this.#fs.writeFile(path, content, options);
        },
        rename: async (from, to) => {
          await assertMutation([from, to], true);
          if (from === publishedPath()) await current?.beforeCapture?.();
          await this.#fs.rename(from, to);
        },
        publish: async (from, to) => {
          await assertMutation([from, to], true);
          if (to === publishedPath()) this.#assertFence();
          if (this.#fs.publish) await this.#fs.publish(from, to);
          else await publishNatively(from, to);
        },
        unlink: async (path, ownedPair) => {
          await assertMutation([path], false, ownedPair);
          if (this.#fs.unlink) await this.#fs.unlink(path, ownedPair);
          else await tracedRm(path);
        },
        sync: async (path) => {
          await assertMutation([path], false);
          if (this.#fs.sync) await this.#fs.sync(path);
          else await syncNatively(path);
        },
        ...(exchange === undefined
          ? {}
          : {
              exchange: {
                supports: (target, purpose) => exchange.supports(target, purpose),
                swap: async (from, to, purpose) => {
                  await assertMutation([from, to], true);
                  if (purpose === 'publish') {
                    await current?.beforeCapture?.();
                    if (to === publishedPath()) this.#assertFence();
                  }
                  return exchange.swap(from, to, purpose);
                },
              },
            }),
        ...(linkReplace === undefined
          ? {}
          : {
              linkReplace: {
                supports: (target, purpose) => linkReplace.supports(target, purpose),
                link: async (target, aside, owned) => {
                  await assertMutation([target, aside], true);
                  const capturing = owned.source === 'capture';
                  if (
                    publication?.id !== owned.publicationId ||
                    (capturing ? publication.displacedIdentity : publication.stagedIdentity) !==
                      owned.fileIdentity ||
                    owned.destinationPath !== target ||
                    target !== publishedPath()
                  )
                    throw new Error('Projection publication link ownership changed');
                  if (capturing) {
                    await current?.beforeCapture?.();
                    this.#assertFence();
                  }
                  return linkReplace.link(target, aside, owned);
                },
                replace: async (from, to, owned) => {
                  await assertMutation([from], true);
                  await assertMutation(
                    [
                      publicationArtifactPath(
                        owned.destinationPath,
                        {
                          id: owned.publicationId,
                          shortArtifactNames: publication?.shortArtifactNames,
                        },
                        owned.source,
                      ),
                    ],
                    true,
                    owned,
                  );
                  if (to !== publishedPath())
                    throw new Error('Projection publication link ownership changed');
                  return linkReplace.replace(
                    from,
                    to,
                    owned,
                    owned.source === 'capture' ? () => this.#assertFence() : undefined,
                  );
                },
              },
            }),
      },
      custody: {
        readPublication: async () => {
          this.#assertRoot();
          publication = await this.#transact((tx) =>
            CustodyStore.fromTransaction(tx).readPublication(key),
          );
          return publication;
        },
        writePublication: async (_key, record) => {
          this.#assertRoot();
          await this.#transact((tx) => {
            const custody = CustodyStore.fromTransaction(tx);
            assertOwner(custody);
            custody.writePublication(key, record);
          });
          publication = record;
        },
        clearPublication: async (_key, publicationId) => {
          this.#assertRoot();
          return this.#transact((tx) => {
            const custody = CustodyStore.fromTransaction(tx);
            assertOwner(custody);
            return custody.clearPublication(key, publicationId);
          });
        },
        captureFile: async (_key, relPath, bytes, reason) => {
          this.#assertRoot();
          await this.#transact((tx) => {
            const custody = CustodyStore.fromTransaction(tx);
            assertOwner(custody);
            custody.captureFile(key, relPath, bytes, reason);
          });
        },
        commitReplicaPhase: async (settlement) => {
          await assertMutation(
            current === undefined ? [] : [join(this.#folder, current.ticket.relPath)],
            true,
          );
          await this.#transact((tx) =>
            CustodyStore.fromTransaction(tx).commitReplicaPhase(settlement),
          );
        },
        commitBase:
          current?.commitBase ??
          (async (_key, seq, bytes, file) =>
            this.#transact((tx) => {
              const custody = CustodyStore.fromTransaction(tx);
              const displaced = custody.readBase(key)?.baseBytes;
              const committed = custody.commitBase(key, seq, bytes, file);
              if (committed) recordDisplacedVersion(tx, key, displaced, bytes);
              this.#assertFence();
              return committed;
            })),
      },
    });
  }

  async #retireRefusedPublication(
    key: DocKey,
    materializer: Materializer,
    retained: Uint8Array | null,
  ): Promise<'conflict' | 'deferred'> {
    const publication = await this.#transact((tx) =>
      CustodyStore.fromTransaction(tx).readPublication(key),
    );
    if (publication === null || publication.publicationSucceeded)
      throw new Error('Refused projection publication ownership changed');
    const destination = await readPublicationFile(this.#target(publication.relPath));
    const edited =
      !equalPublicationBytes(destination?.bytes ?? null, retained) && destination !== null;
    if (edited)
      await this.#recordConflict(key, {
        relPath: publication.relPath,
        seq: publication.seq,
        reason: 'external-edit',
        base: publication.accountedBytes,
        local: destination.bytes,
        incoming: publication.incomingBytes,
      });
    await this.#finishSourceRemoval(key, publication, 'withdrawn');
    const held = await materializer.retirePublication(key, {
      publicationId: publication.id,
      versions: [
        publication.accountedBytes,
        publication.incomingBytes,
        retained,
        destination?.bytes ?? null,
      ],
      destination,
    });
    if (held !== null) return this.#recordConflict(key, held);
    return edited ? 'conflict' : 'deferred';
  }

  async #holdingIncoming(
    relPath: string,
    incoming: Uint8Array,
  ): Promise<PublishedFile | undefined> {
    const file = await readPublicationFile(this.#target(relPath));
    return file !== null && equalPublicationBytes(file.bytes, incoming) ? file : undefined;
  }

  async #retireReleasedHold(
    key: DocKey,
    materializer: Materializer,
    held: HeldPublication,
  ): Promise<'conflict' | 'retired' | undefined> {
    const publication = await this.#transact((tx) =>
      CustodyStore.fromTransaction(tx).readPublication(key),
    );
    if (publication === null || publication.id !== held.publicationId)
      throw new Error('Projection publication ownership changed');
    const destination = await readPublicationFile(this.#target(publication.relPath));
    const pageLeft = await this.#pageLeft(key.docId, publication.relPath);
    const backToAccounted =
      destination !== null &&
      equalPublicationBytes(destination.bytes, publication.accountedBytes) &&
      (held.retainedPath === null || equalPublicationBytes(held.local, publication.accountedBytes));
    if (
      destination !== null &&
      !pageLeft &&
      !backToAccounted &&
      !(await this.#pendingRenameAccounts(key.docId, publication.relPath, [destination.bytes]))
    )
      return undefined;
    return this.#retireStoppedPublication(key, materializer, publication, destination, pageLeft);
  }

  async #retireStoppedPublication(
    key: DocKey,
    materializer: Materializer,
    publication: PublicationRecord,
    destination: PublishedFile | null,
    pageLeft: boolean,
  ): Promise<'conflict' | 'retired'> {
    const ownWrite =
      pageLeft &&
      destination !== null &&
      equalPublicationBytes(destination.bytes, publication.incomingBytes) &&
      !(await this.#ownedByAnotherPage(key, publication.relPath)) &&
      (await this.#anotherPagesFileAt(key, publication.relPath)) === undefined
        ? destination
        : null;
    if (ownWrite !== null) {
      await this.#capture(key, publication.relPath, ownWrite.bytes, 'publication-retirement');
      this.#assertFence();
      await this.#removeStoppedPublicationFile(key, publication);
    }
    await this.#finishSourceRemoval(key, publication, 'withdrawn');
    const again = await materializer.retirePublication(key, {
      publicationId: publication.id,
      versions: stoppedPublicationVersions(publication),
      destination:
        ownWrite === null
          ? destination
          : await readPublicationFile(this.#target(publication.relPath)),
    });
    if (again !== null) return this.#recordConflict(key, again);
    await this.#releaseToLatestObligation(key);
    return 'retired';
  }

  async #releaseHeldDestination(
    key: DocKey,
    publicationId: string,
  ): Promise<HeldDestinationRelease> {
    const publication = await this.#transact((tx) =>
      CustodyStore.fromTransaction(tx).readPublication(key),
    );
    if (publication === null || publication.id !== publicationId)
      throw new Error('Projection publication ownership changed');
    if (!(await this.#pageLeft(key.docId, publication.relPath))) return 'stayed';
    this.#assertRoot();
    const unaccounted = await this.#materializer(key).retirePublicationLeavingTarget(key, {
      publicationId: publication.id,
      versions: stoppedPublicationVersions(publication),
    });
    if (unaccounted !== null) return { declined: unaccounted.reason };
    await this.#releaseToLatestObligation(key);
    return 'released';
  }

  async #releaseToLatestObligation(key: DocKey): Promise<void> {
    await this.#transact((tx) => {
      const latest = latestObligation(tx, this.#bindingId, key.docId);
      if (latest === undefined) CustodyStore.fromTransaction(tx).clearConflicts(key);
      else this.#releaseToLatest(tx, key, latest.operation_id);
    });
  }

  #retireSavesBehindMapping(tx: ProjectTransaction, key: DocKey): readonly number[] {
    const mapped = mappedSeq(tx, key);
    if (mapped === undefined) return [];
    return tx
      .query<{ operation_id: number }>(
        `UPDATE local_projection_obligations SET superseded_by = ?
        WHERE binding_id = ? AND doc_id = ? AND operation_id < ? AND deleted = 0
          AND settled_at IS NULL AND superseded_by IS NULL
          AND binding_id || ':' || generation || ':' || binding_epoch = ?
          AND EXISTS (SELECT 1 FROM local_projection_bindings b
            WHERE b.binding_id = local_projection_obligations.binding_id
              AND b.generation = local_projection_obligations.generation
              AND b.binding_epoch = local_projection_obligations.binding_epoch
              AND b.state = 'active')
        RETURNING operation_id`,
        [mapped, this.#bindingId, key.docId, mapped, key.workspaceId],
      )
      .rows.map((row) => row.operation_id);
  }

  async #pageLeft(docId: string, relPath: string): Promise<boolean> {
    const latest = await this.#transact((tx) => latestObligation(tx, this.#bindingId, docId));
    return latest !== undefined && (latest.deleted !== 0 || latest.rel_path !== relPath);
  }

  async #editedSince(ticket: ProjectionObligation, base: Uint8Array): Promise<boolean> {
    const { revision } = await LocalProjectionJournal.status(
      this.#db,
      this.#bindingId,
      ticket.docId,
    );
    if (revision === null || revision.deleted) return false;
    const current = await LocalProjectionJournal.readBytes(this.#db, revision);
    return (
      !equalPublicationBytes(current, base) &&
      !acceptsBytes(this.#rendersAsBaseline, ticket.relPath, base, current)
    );
  }

  #holdAt(relPath: string): ProjectionPathHold | undefined {
    try {
      this.#target(relPath);
      return undefined;
    } catch (error) {
      return error instanceof ProjectionPathHeld ? error.hold : undefined;
    }
  }

  #pathHeld(relPath: string): boolean {
    return this.#holdAt(relPath) !== undefined;
  }

  #linkAt(relPath: string): boolean {
    const hold = this.#holdAt(relPath);
    return hold?.relPath === relPath && hold.hazard === 'symlink';
  }

  #underFile(relPath: string): boolean {
    const hold = this.#holdAt(relPath);
    return hold?.hazard === 'file-type' && hold.kind === 'folder';
  }

  #moveLeavesUntouched(relPath: string): boolean {
    return this.#linkAt(relPath) || this.#underFile(relPath);
  }

  #ownedByAnotherPage(key: DocKey, relPath: string): Promise<boolean> {
    return this.#transact((tx) =>
      CustodyStore.fromTransaction(tx)
        .findMappingsByPath(key.workspaceId, relPath)
        .some(
          (mapping) =>
            mapping.docId !== key.docId &&
            tx.query('SELECT 1 FROM docs WHERE doc_id = ? AND deleted_at IS NULL', [mapping.docId])
              .rows.length > 0,
        ),
    );
  }

  async #anotherPagesFileAt(key: DocKey, relPath: string): Promise<NameClash | undefined> {
    let real: string;
    try {
      real = realpathSync.native(this.#target(relPath));
    } catch (error) {
      if (isMissingPathError(error)) return undefined;
      throw error;
    }
    const spelling = real.split(sep).slice(-relPath.split('/').length).join('/');
    if (spelling.normalize('NFC') === relPath.normalize('NFC')) return undefined;
    const mapped = await this.#transact((tx) =>
      CustodyStore.fromTransaction(tx)
        .findMappingsByPath(key.workspaceId, spelling)
        .some((mapping) => mapping.docId !== key.docId),
    );
    return mapped ? { relPath, clashesWith: spelling } : undefined;
  }

  async #removeStoppedPublicationFile(key: DocKey, publication: PublicationRecord): Promise<void> {
    const target = this.#target(publication.relPath);
    const aside = this.#movableAside(stoppedPublicationAside(publication));
    if (aside === null) {
      await this.#removeWithoutMovingAside(key.docId, publication.relPath, target);
      return;
    }
    try {
      await this.#fs.rename(target, aside);
    } catch (error) {
      if (isMissingPathError(error)) return;
      throw error;
    }
    await this.#settleStoppedPublicationFile(key, publication);
  }

  async #settleStoppedPublicationFile(key: DocKey, publication: PublicationRecord): Promise<void> {
    await this.#settleAside(
      publication.relPath,
      stoppedPublicationAside(publication),
      async (moved) => {
        if (equalPublicationBytes(moved.bytes, publication.incomingBytes)) return 'remove';
        await this.#capture(
          key,
          publication.relPath,
          moved.bytes,
          'stopped-publication-file-changed',
        );
        return 'keep';
      },
    );
  }

  async #removeDeletedPageFile(
    ticket: ProjectionObligation,
    relPath: string,
    accepted: Uint8Array,
  ): Promise<void> {
    const key = localCustodyKey(ticket);
    const removal: PublicationRecord = {
      version: 2,
      id: randomUUID(),
      seq: ticket.operationId,
      relPath,
      accountedBytes: accepted,
      incomingBytes: new Uint8Array(),
      displacedBytes: null,
      localBytes: null,
      stagedIdentity: null,
      publicationSucceeded: false,
      acknowledgedDestination: null,
      displacedIdentity: null,
      sourceRemoval: null,
      shortArtifactNames: true,
      phase: 'prepared',
      holdReason: null,
    };
    const target = this.#target(relPath);
    const aside = this.#movableAside(publicationArtifactPath(relPath, removal, 'capture'));
    if (aside === null) {
      await this.#removeWithoutMovingAside(key.docId, relPath, target);
      return;
    }
    await this.#transact((tx) => {
      const custody = CustodyStore.fromTransaction(tx);
      if (custody.readPublication(key) !== null)
        throw new Error('Projection publication ownership changed');
      custody.writePublication(key, removal);
      this.#assertFence();
    });
    try {
      await this.#fs.rename(target, aside);
    } catch (error) {
      await this.#clearRemoval(key, removal);
      if (isMissingPathError(error)) return;
      throw error;
    }
    await this.#finishRemoval(key, removal);
  }

  async #finishRemoval(key: DocKey, removal: PublicationRecord): Promise<void> {
    await this.#settleAside(
      removal.relPath,
      publicationArtifactPath(removal.relPath, removal, 'capture'),
      async (moved) => {
        if (equalPublicationBytes(moved.bytes, removal.accountedBytes)) return 'remove';
        await this.#capture(key, removal.relPath, moved.bytes, 'deleted-page-file-changed');
        return 'keep';
      },
    );
    await this.#clearRemoval(key, removal);
  }

  async #removeWithoutMovingAside(docId: string, relPath: string, target: string): Promise<void> {
    this.#log.warn(
      { docId, relPath },
      'a file was removed without being moved aside first, because its name leaves no room for the moved-aside name; an outside edit made just before the removal is not kept',
    );
    await this.#unlinkIfPresent(target);
  }

  async #settleAside(
    relPath: string,
    asidePath: string,
    decide: (moved: PublishedFile) => Promise<'remove' | 'keep'>,
  ): Promise<boolean> {
    const pair = this.#asidePair(relPath, asidePath);
    if (pair === undefined) return false;
    let aside: string;
    try {
      aside = this.#target(asidePath, pair);
    } catch (error) {
      if (!(error instanceof ProjectionPathHeld) || error.hold.relPath !== asidePath) throw error;
      await this.#putBackUnread(relPath, asidePath);
      return true;
    }
    const moved = await readPublicationFile(aside);
    if (moved === null) return false;
    if ((await decide(moved)) === 'keep') {
      const target = this.#unheldTarget(relPath, pair);
      if (target !== null) await this.#putBack(aside, target);
    }
    await this.#unlinkIfPresent(aside);
    return true;
  }

  async #putBackUnread(relPath: string, asidePath: string): Promise<void> {
    const aside = resolve(this.#folder, asidePath);
    const target = this.#target(relPath);
    const moved = lstatSync(aside);
    const taken = () =>
      Object.assign(
        new Error(
          `EEXIST: ${relPath} is taken, so the ${moved.isSymbolicLink() ? 'symbolic link' : moved.isDirectory() ? 'folder' : 'file'} another program put there stays under its moved-aside name until the name is free`,
        ),
        { code: 'EEXIST' },
      );
    try {
      if (moved.isDirectory()) {
        if (lstatSync(target, { throwIfNoEntry: false }) !== undefined) throw taken();
        await this.#fs.rename(aside, target);
        return;
      }
      if (moved.isSymbolicLink()) tracedSymlinkSync(readlinkSync(aside), target);
      else await tracedLink(aside, target);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw taken();
      throw error;
    }
    await this.#unlinkIfPresent(aside);
  }

  #unheldTarget(
    relPath: string,
    pair: { readonly paths: readonly string[]; readonly fileIdentity: string } | undefined,
  ): string | null {
    try {
      return this.#target(relPath, pair);
    } catch (error) {
      if (error instanceof ProjectionPathHeld && error.hold.relPath === relPath) return null;
      throw error;
    }
  }

  #movableAside(asidePath: string): string | null {
    const asideName = asidePath.slice(asidePath.lastIndexOf('/') + 1);
    if (localDiskSegmentHazard(asideName, this.#nameRules) === 'too-long') return null;
    try {
      return this.#target(asidePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENAMETOOLONG') return null;
      throw error;
    }
  }

  #asidePair(
    relPath: string,
    asidePath: string,
  ): { readonly paths: readonly string[]; readonly fileIdentity: string } | undefined {
    const aside = resolve(this.#folder, asidePath);
    let entry: BigIntStats | undefined;
    try {
      entry = lstatSync(aside, { bigint: true, throwIfNoEntry: false });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENAMETOOLONG') return undefined;
      throw error;
    }
    if (entry === undefined) return undefined;
    return {
      paths: [resolve(this.#folder, relPath), aside],
      fileIdentity: `${entry.dev}:${entry.ino}`,
    };
  }

  async #putBack(aside: string, target: string): Promise<void> {
    try {
      await (this.#fs.publish ?? publishNatively)(aside, target);
    } catch (error) {
      await tracedLink(aside, target).catch((refused: unknown) => {
        if ((refused as NodeJS.ErrnoException).code === 'EEXIST') return;
        if (!this.#reportedStuckPutBacks.has(aside)) {
          this.#reportedStuckPutBacks.add(aside);
          this.#log.warn(
            {
              relPath: relative(this.#folder, target),
              movedAside: relative(this.#folder, aside),
              err: refused,
            },
            'a changed file could not be put back at its name and stays under its moved-aside name; it is retried on every pass',
          );
        }
        throw error;
      });
    }
  }

  async #unlinkIfPresent(path: string): Promise<void> {
    try {
      await (this.#fs.unlink ?? tracedRm)(path);
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
    }
  }

  async #clearRemoval(key: DocKey, removal: PublicationRecord): Promise<void> {
    await this.#transact((tx) => {
      if (!CustodyStore.fromTransaction(tx).clearPublication(key, removal.id))
        throw new Error('Projection publication ownership changed');
    });
  }

  #pendingRemoval(tx: ProjectTransaction, key: DocKey): PublicationRecord | null {
    const publication = CustodyStore.fromTransaction(tx).readPublication(key);
    return publication !== null && this.#isRemoval(tx, key, publication) ? publication : null;
  }

  #isRemoval(tx: ProjectTransaction, key: DocKey, publication: PublicationRecord): boolean {
    const obligation = tx.query<{ deleted: number }>(
      'SELECT deleted FROM local_projection_obligations WHERE operation_id = ? AND binding_id = ? AND doc_id = ?',
      [publication.seq, this.#bindingId, key.docId],
    ).rows[0];
    return obligation?.deleted === 1;
  }

  async #settleDeletionKeepingFile(
    ticket: ProjectionObligation,
    base: Uint8Array | null,
    snapshot: Uint8Array,
    relPath: string,
  ): Promise<'settled' | 'stale'> {
    if (!(await LocalProjectionJournal.canPublish(this.#db, ticket))) return 'stale';
    const key = localCustodyKey(ticket);
    await this.#transact((tx) => {
      if (!LocalProjectionJournal.settle(tx, ticket, Date.now()))
        throw new Error('Stale deletion settlement');
      const custody = CustodyStore.fromTransaction(tx);
      custody.commitDeletion(
        key,
        {
          relPath,
          contentHash: createHash('sha256')
            .update(base ?? snapshot)
            .digest('hex'),
        },
        ticket.operationId,
      );
      custody.clearConflicts(key);
      this.#assertFence();
    });
    return 'settled';
  }

  async #settlePublishedAbsence(
    key: DocKey,
    publication: PublicationRecord,
    materializer: Materializer,
    ticket?: ProjectionObligation,
  ): Promise<'settled' | 'conflict' | undefined> {
    if (
      !publication.publicationSucceeded ||
      publication.stagedIdentity === null ||
      publication.phase !== 'held' ||
      publication.holdReason !== 'destination-recreated' ||
      publication.localBytes !== null ||
      publication.sourceRemoval !== null ||
      !equalPublicationBytes(publication.displacedBytes, publication.accountedBytes)
    )
      return undefined;
    const recreated = await readPublicationFile(this.#target(publication.relPath));
    if (recreated !== null) {
      await this.#capture(
        key,
        publication.relPath,
        recreated.bytes,
        'publication-absence-recreated',
      );
      return undefined;
    }
    const accounted = await this.#transact((tx) => {
      const custody = CustodyStore.fromTransaction(tx);
      if (custody.readPublication(key)?.id !== publication.id)
        throw new Error('Projection publication ownership changed');
      if (custody.readConflicts(key).length > 0) return false;
      const base = custody.readBase(key);
      if (ticket === undefined)
        return (
          base?.seq === publication.seq &&
          equalPublicationBytes(base.baseBytes, publication.incomingBytes) &&
          custody.readMapping(key)?.relPath === publication.relPath
        );
      if (
        ticket.operationId !== publication.seq ||
        ticket.relPath !== publication.relPath ||
        !custody.commitBase(key, publication.seq, publication.incomingBytes) ||
        !custody.commitMapping(key, publication.seq, {
          relPath: publication.relPath,
          fileIdentity: null,
          contentHash: createHash('sha256').update(publication.incomingBytes).digest('hex'),
        }) ||
        !LocalProjectionJournal.settle(tx, ticket, Date.now())
      )
        throw new Error('Stale publication settlement');
      this.#assertFence();
      return true;
    });
    if (!accounted) return undefined;
    const held = await materializer.retirePublication(key, {
      publicationId: publication.id,
      versions: [publication.accountedBytes, publication.incomingBytes, null],
      destination: null,
    });
    return held === null ? 'settled' : this.#recordConflict(key, held);
  }

  async #acknowledgeDestination(
    key: DocKey,
    publicationId: string,
    file: PublishedFile,
  ): Promise<PublicationRecord> {
    return this.#transact((tx) => {
      const custody = CustodyStore.fromTransaction(tx);
      const publication = custody.readPublication(key);
      if (publication === null || publication.id !== publicationId)
        throw new Error('Projection publication ownership changed');
      if (publication.acknowledgedDestination !== null) return publication;
      const base = custody.readBase(key);
      if (
        base === null ||
        base.seq > publication.seq ||
        file.fileIdentity !== publication.stagedIdentity ||
        !equalPublicationBytes(file.bytes, base.baseBytes) ||
        !equalPublicationBytes(file.bytes, publication.incomingBytes)
      )
        return publication;
      const acknowledged = { ...publication, acknowledgedDestination: { baseSeq: base.seq, file } };
      custody.writePublication(key, acknowledged);
      return acknowledged;
    });
  }

  async #finishSourceRemoval(
    key: DocKey,
    publication: PublicationRecord,
    outcome: 'published' | 'withdrawn',
    ticket?: ProjectionObligation,
  ): Promise<'completed' | 'conflict'> {
    const duty = publication.sourceRemoval;
    if (duty === null || duty.completed) return 'completed';
    const recovered = await this.#settleMovedSource(key, publication, duty, outcome);
    if (recovered === 'conflict') return 'conflict';
    if (
      recovered === 'nothing-aside' &&
      outcome === 'published' &&
      (await this.#anotherPagesFileAt(key, duty.relPath)) === undefined
    ) {
      const observed = await readPublicationFile(this.#target(duty.relPath));
      if (observed !== null) {
        const alreadyAccounted = await this.#transact((tx) => {
          const custody = CustodyStore.fromTransaction(tx);
          const base = custody.readBase(key);
          return (
            base !== null &&
            base.seq > publication.seq &&
            custody.readMapping(key)?.relPath === duty.relPath &&
            equalPublicationBytes(base.baseBytes, observed.bytes)
          );
        });
        if (!alreadyAccounted) {
          const removable =
            duty.expected !== null &&
            (publication.publicationSucceeded
              ? equalPublishedFiles(observed, duty.expected)
              : equalPublicationBytes(observed.bytes, duty.expected.bytes));
          if (!removable && !publication.publicationSucceeded)
            return this.#sourceConflict(key, publication, duty, observed.bytes);
          await this.#capture(key, duty.relPath, observed.bytes, 'before-rename-removal');
          if (removable) {
            await this.#transact((tx) => {
              if (CustodyStore.fromTransaction(tx).readPublication(key)?.id !== publication.id)
                throw new Error('Projection publication ownership changed');
            });
            if (
              ticket !== undefined &&
              !(await LocalProjectionJournal.canPublish(this.#db, ticket))
            )
              throw new Error('Stale publication revision');
            this.#assertFence();
            if ((await this.#removeSource(key, publication, duty)) === 'conflict')
              return 'conflict';
          }
        }
      }
    }
    this.#assertRoot();
    await this.#transact((tx) => {
      const custody = CustodyStore.fromTransaction(tx);
      const current = custody.readPublication(key);
      if (current === null || current.id !== publication.id || current.sourceRemoval === null)
        throw new Error('Projection publication ownership changed');
      custody.writePublication(key, {
        ...current,
        sourceRemoval: { ...current.sourceRemoval, completed: true },
      });
    });
    return 'completed';
  }

  #sourceConflict(
    key: DocKey,
    publication: PublicationRecord,
    duty: SourceRemoval,
    local: Uint8Array,
  ): Promise<'conflict'> {
    return this.#recordConflict(key, {
      relPath: duty.relPath,
      seq: publication.seq,
      reason: 'rename-versus-external-edit',
      base: duty.expected?.bytes ?? null,
      local,
      incoming: publication.incomingBytes,
    });
  }

  async #removeSource(
    key: DocKey,
    publication: PublicationRecord,
    duty: SourceRemoval,
  ): Promise<'done' | 'conflict'> {
    const source = this.#target(duty.relPath);
    const aside = this.#movableAside(publicationArtifactPath(duty.relPath, publication, 'capture'));
    if (aside === null) {
      await this.#removeWithoutMovingAside(key.docId, duty.relPath, source);
      return 'done';
    }
    try {
      await this.#fs.rename(source, aside);
    } catch (error) {
      if (isMissingPathError(error)) return 'done';
      throw error;
    }
    return (await this.#settleMovedSource(key, publication, duty, 'published')) === 'conflict'
      ? 'conflict'
      : 'done';
  }

  async #settleMovedSource(
    key: DocKey,
    publication: PublicationRecord,
    duty: SourceRemoval,
    outcome: 'published' | 'withdrawn',
  ): Promise<'nothing-aside' | 'done' | 'conflict'> {
    let conflict = false;
    const found = await this.#settleAside(
      duty.relPath,
      publicationArtifactPath(duty.relPath, publication, 'capture'),
      async (moved) => {
        const removable =
          outcome === 'published' &&
          duty.expected !== null &&
          (publication.publicationSucceeded
            ? sameFileMovedAside(moved, duty.expected)
            : equalPublicationBytes(moved.bytes, duty.expected.bytes));
        if (removable) return 'remove';
        if (outcome === 'published' && !publication.publicationSucceeded) {
          await this.#sourceConflict(key, publication, duty, moved.bytes);
          conflict = true;
        } else await this.#capture(key, duty.relPath, moved.bytes, 'renamed-page-old-file-changed');
        return 'keep';
      },
    );
    if (!found) return 'nothing-aside';
    return conflict ? 'conflict' : 'done';
  }

  async #recoverPublication(key: DocKey): Promise<RecoveredProjection | 'conflict' | undefined> {
    const removal = await this.#transact((tx) => this.#pendingRemoval(tx, key));
    if (removal !== null) {
      await this.#finishRemoval(key, removal);
      return undefined;
    }
    const stopped = await this.#transact((tx) =>
      CustodyStore.fromTransaction(tx).readPublication(key),
    );
    if (stopped !== null) await this.#settleStoppedPublicationFile(key, stopped);
    const materializer = this.#materializer(key);
    const result = await materializer.recover(key);
    if (result === null) return undefined;
    const {
      publication: pendingPublication,
      base,
      passedBy,
    } = await this.#transact((tx) => {
      const custody = CustodyStore.fromTransaction(tx);
      const publication = custody.readPublication(key);
      if (publication === null || publication.id !== result.publicationId)
        throw new Error('Projection publication ownership changed');
      const mapped = mappedSeq(tx, key);
      return {
        publication,
        base: custody.readBase(key),
        passedBy:
          mapped !== undefined &&
          mapped > publication.seq &&
          tx.query(
            `SELECT 1 FROM local_projection_obligations
            WHERE binding_id = ? AND doc_id = ? AND operation_id > ? AND settled_at IS NOT NULL`,
            [this.#bindingId, key.docId, publication.seq],
          ).rows.length > 0
            ? custody.readMapping(key)
            : null,
      };
    });
    if (passedBy !== null) {
      const destination = await readPublicationFile(this.#target(pendingPublication.relPath));
      return (await this.#retireStoppedPublication(
        key,
        materializer,
        pendingPublication,
        destination,
        passedBy.relPath !== pendingPublication.relPath,
      )) === 'retired'
        ? undefined
        : 'conflict';
    }
    if (result.kind === 'held' && result.local === null) {
      const pending = await LocalProjectionJournal.pending(this.#db, this.#bindingId, {
        after: result.seq - 1,
        through: result.seq,
      });
      const ticket = pending.find(
        (candidate) =>
          candidate.docId === key.docId &&
          localCustodyKey(candidate).workspaceId === key.workspaceId,
      );
      const settled = await this.#settlePublishedAbsence(
        key,
        pendingPublication,
        materializer,
        ticket,
      );
      if (settled !== undefined) return settled === 'conflict' ? 'conflict' : undefined;
    }
    const landedUnrecorded =
      result.kind === 'held' &&
      result.reason === 'recovery-required' &&
      !pendingPublication.publicationSucceeded
        ? await this.#holdingIncoming(result.relPath, result.incoming)
        : undefined;
    if (
      result.kind === 'held' &&
      landedUnrecorded === undefined &&
      (base === null ||
        base.seq < result.seq ||
        !equalPublicationBytes(base.baseBytes, result.local))
    ) {
      const retired = await this.#retireReleasedHold(key, materializer, result);
      if (retired === 'retired') return undefined;
      return retired ?? this.#recordConflict(key, result);
    }
    const recovered =
      landedUnrecorded !== undefined
        ? { workspaceId: key.workspaceId, relPath: result.relPath, file: landedUnrecorded }
        : result.kind === 'recovered' && result.state === 'published'
          ? { workspaceId: key.workspaceId, relPath: result.relPath, file: result.file }
          : undefined;
    if (recovered !== undefined) this.#target(result.relPath);
    const publication =
      recovered === undefined
        ? pendingPublication
        : await this.#acknowledgeDestination(key, result.publicationId, recovered.file);
    const wasPublished =
      recovered !== undefined || (result.kind === 'held' && result.publishedFile !== null);
    if (
      (await this.#finishSourceRemoval(
        key,
        publication,
        wasPublished ? 'published' : 'withdrawn',
      )) === 'conflict'
    ) {
      if (!(await this.#pageLeft(key.docId, result.relPath))) return 'conflict';
      const destination = await readPublicationFile(this.#target(result.relPath));
      return (await this.#retireStoppedPublication(
        key,
        materializer,
        publication,
        destination,
        true,
      )) === 'retired'
        ? undefined
        : 'conflict';
    }
    if (recovered !== undefined) {
      this.#assertRoot();
      const landed = await landedFileIdentity(
        this.#target(result.relPath),
        recovered.file.fileIdentity,
      );
      await this.#transact((tx) => {
        const custody = CustodyStore.fromTransaction(tx);
        if (custody.readPublication(key)?.id !== result.publicationId)
          throw new Error('Projection publication ownership changed');
        const currentBase = custody.readBase(key);
        if (currentBase === null || currentBase.seq <= result.seq) {
          if (!custody.commitBase(key, result.seq, result.incoming, recovered.file))
            throw new Error('Recovered publication has no matching replica custody');
          recordDisplacedVersion(tx, key, currentBase?.baseBytes, result.incoming);
        }
        custody.commitMapping(key, result.seq, {
          relPath: result.relPath,
          ...landed,
          contentHash: createHash('sha256').update(result.incoming).digest('hex'),
        });
        this.#assertFence();
      });
    }
    const destination = await readPublicationFile(this.#target(result.relPath));
    await this.#capture(key, result.relPath, destination?.bytes ?? null, 'publication-retirement');
    const held = await materializer.retirePublication(key, {
      publicationId: result.publicationId,
      versions: [
        result.incoming,
        ...(base === null ? [] : [base.baseBytes]),
        ...(destination === null ? [] : [destination.bytes]),
      ],
      destination,
    });
    if (held !== null) return this.#recordConflict(key, held);
    if (
      base !== null &&
      base.seq > result.seq &&
      !equalPublicationBytes(base.baseBytes, result.incoming) &&
      (publication.acknowledgedDestination === null ||
        !equalPublishedFiles(recovered?.file ?? null, publication.acknowledgedDestination.file))
    )
      return undefined;
    return recovered;
  }

  async #folderHolds(skip: (relPath: string) => boolean): Promise<FolderHolds> {
    const state = await this.#transact((tx) => {
      const binding = tx.query<{ generation: string; binding_epoch: number; brain_id: string }>(
        "SELECT generation, binding_epoch, brain_id FROM local_projection_bindings WHERE binding_id = ? AND state = 'active'",
        [this.#bindingId],
      ).rows[0];
      if (!binding) throw new Error('Local project binding is not active');
      const mappings = tx.query<{
        folder_id: string;
        rel_path: string;
        device: string;
        inode: string;
        birth: string | null;
      }>(
        'SELECT folder_id, rel_path, device, inode, birth FROM local_projected_folders WHERE binding_id = ? AND generation = ? AND binding_epoch = ?',
        [this.#bindingId, binding.generation, binding.binding_epoch],
      ).rows;
      const live = tx.query<{ folder_id: string; path: string }>(
        `${LIVE_FOLDER_PATHS} SELECT folder_id, path FROM paths`,
        [binding.brain_id],
      ).rows;
      return { projectId: binding.brain_id, mappings, live };
    });
    const recordsContentOfOtherFolders = async (relPath: string): Promise<boolean> =>
      (
        await this.#transact((tx) =>
          recordedContentUnder(tx, state.projectId, this.#bindingId, relPath),
        )
      ).some(({ ownerAt }) => ownerAt === null || !pathCovers(relPath, ownerAt));
    const canonical = new Map(state.live.map((row) => [row.folder_id, row.path]));
    const found: FolderHold[] = [];
    const reported = new Set<FolderHold>();
    const covered = new Set<string>();
    const heldAt = (relPath: string, reason: FolderHold['reason']): FolderHold[] =>
      found.filter((entry) => entry.reason === reason && pathCovers(entry.relPath, relPath));
    const markReported = (entries: readonly FolderHold[]): boolean => {
      for (const entry of entries) reported.add(entry);
      return entries.length > 0;
    };
    const hold = (
      folderId: string,
      relPath: string,
      report: boolean,
      failure?: PublicationFailure,
    ): void => {
      covered.add(folderId);
      let entry = found.find((held) => held.folderId === folderId && held.relPath === relPath);
      if (entry === undefined) {
        entry =
          failure === undefined
            ? { folderId, relPath, reason: 'folder-replaced' }
            : { folderId, relPath, reason: 'publication-failed', failure };
        found.push(entry);
      }
      if (report) reported.add(entry);
    };
    const ordered = [...state.mappings].sort(
      (left, right) => left.rel_path.split('/').length - right.rel_path.split('/').length,
    );
    for (const mapping of ordered) {
      const current = canonical.get(mapping.folder_id);
      if (current === undefined) continue;
      if (
        heldAt(mapping.rel_path, 'folder-replaced').length > 0 ||
        heldAt(current, 'folder-replaced').length > 0
      ) {
        covered.add(mapping.folder_id);
        continue;
      }
      if (!replacedFolder(this.#folder, mapping.rel_path, mapping)) continue;
      if (
        belongsToAnotherFolder(mapping.rel_path, mapping.folder_id, state.live, state.mappings) &&
        !(await recordsContentOfOtherFolders(mapping.rel_path))
      )
        continue;
      const report = !skip(mapping.rel_path) || !skip(current);
      hold(mapping.folder_id, mapping.rel_path, report);
      if (current !== mapping.rel_path) hold(mapping.folder_id, current, report);
    }
    return {
      covered,
      covers: (relPath) => heldAt(relPath, 'folder-replaced').length > 0,
      withhold: (relPath) => markReported(heldAt(relPath, 'folder-replaced')),
      withholdFailed: (relPath, leaving) =>
        markReported(
          heldAt(relPath, 'publication-failed').filter(
            (entry) =>
              leaving === undefined ||
              !leavesOldFolder(entry, leaving, canonical.get(entry.folderId)),
          ),
        ),
      hold: (folderId, relPath) => hold(folderId, relPath, true),
      fail: (folderId, relPath, failure, report) => hold(folderId, relPath, report, failure),
      reported: () => found.filter((entry) => reported.has(entry)),
    };
  }

  async #holdInputs(key: DocKey): Promise<string | undefined> {
    const store = await this.#transact((tx) => {
      const custody = CustodyStore.fromTransaction(tx);
      const publication = custody.readPublication(key);
      if (publication?.phase !== 'held') return undefined;
      const base = custody.readBase(key);
      return {
        publication,
        base,
        rows: JSON.stringify([
          custody.readMapping(key),
          custody.readConflicts(key),
          tx.query(
            `SELECT operation_id, settled_at, superseded_by FROM local_projection_obligations
            WHERE binding_id = ? AND doc_id = ? AND (settled_at IS NULL OR superseded_by IS NULL)
            ORDER BY operation_id`,
            [this.#bindingId, key.docId],
          ).rows,
        ]),
      };
    });
    if (store === undefined) return undefined;
    const { publication, base, rows } = store;
    const target = resolve(this.#folder, publication.relPath);
    const disk = [
      target,
      ...(['capture', 'stage', 'draft'] as const).map((source) =>
        publicationArtifactPath(target, publication, source),
      ),
      ...(publication.sourceRemoval === null
        ? []
        : [resolve(this.#folder, publication.sourceRemoval.relPath)]),
    ].map(entrySignature);
    return createHash('sha256')
      .update(encodePublication(publication))
      .update(`\0${base?.seq ?? ''}\0`)
      .update(base?.baseBytes ?? new Uint8Array())
      .update(`\0${rows}\0${disk.join('\0')}`)
      .digest('hex');
  }

  async #recoverOwned(
    skip: (relPath: string) => boolean,
    holds?: FolderHolds,
  ): Promise<ProjectionPass> {
    this.#assertRoot();
    const currentHolds = holds ?? (await this.#folderHolds(skip));
    const publications = await this.#transact((tx) => {
      const custody = CustodyStore.fromTransaction(tx);
      return custody
        .listPublications(this.#activeWorkspaceId(tx))
        .map(({ key, record }) => ({ key, record, mapping: custody.readMapping(key) }));
    });
    const listed = new Set(publications.map(({ key }) => key.docId));
    for (const docId of this.#unchangedHolds.keys())
      if (!listed.has(docId)) this.#unchangedHolds.delete(docId);
    const conflicts = new Set<string>();
    const recoveryHolds: RecoveryHold[] = [];
    const failedPublications: FailedPublication[] = [];
    const holdAtDestination = async (key: DocKey, relPath: string) => {
      const hold = await this.#destinationHold(key, relPath, undefined);
      if (hold !== undefined) recoveryHolds.push({ docId: key.docId, hold });
    };
    for (const { key, record, mapping } of publications) {
      await yieldIfEventLoopStarved();
      if (this.#closed)
        return withHeldFolders(
          { settled: 0, conflicts: [...conflicts], stopped: true },
          currentHolds,
        );
      if (skip(record.relPath)) continue;
      const withheld = [record.relPath, record.sourceRemoval?.relPath, mapping?.relPath]
        .filter((path): path is string => path !== undefined)
        .map((path) => currentHolds.withhold(path));
      if (withheld.includes(true)) continue;
      if (this.#gitFence?.unchanged() === false)
        return withHeldFolders(
          { settled: 0, conflicts: [...conflicts], fenced: true },
          currentHolds,
        );
      const inputs = record.phase === 'held' ? await this.#holdInputs(key) : undefined;
      if (inputs !== undefined && this.#unchangedHolds.get(key.docId) === inputs) {
        conflicts.add(key.docId);
        await holdAtDestination(key, record.relPath);
        continue;
      }
      this.#unchangedHolds.delete(key.docId);
      let result: RecoveredProjection | 'conflict' | undefined;
      try {
        result = await this.#recoverPublication(key);
      } catch (error) {
        const fault = await this.#recoveryFault(error);
        if ('failure' in fault) {
          const { failure } = fault;
          this.#pageFailures.record(key.docId, { relPath: record.relPath, failure }, error);
          failedPublications.push({ docId: key.docId, relPath: record.relPath, ...failure });
          continue;
        }
        const { kind } = fault;
        const retryable = RETRYABLE_RECOVERY_FAILURES[kind];
        const heldDestination = retryable
          ? undefined
          : await this.#destinationHold(key, record.relPath, error);
        let releaseFailure: { readonly code: string; readonly error?: unknown } | undefined;
        if (
          heldDestination !== undefined &&
          heldDestination.hazard !== 'outside-file' &&
          (heldDestination.relPath === record.relPath || heldDestination.hazard === 'file-type')
        ) {
          try {
            const release = await this.#releaseHeldDestination(key, record.id);
            if (release === 'released') {
              this.#reportedRecoveryFailures.delete(key.docId);
              continue;
            }
            if (release !== 'stayed') releaseFailure = { code: release.declined };
          } catch (failure) {
            const releaseFault = await this.#recoveryFault(failure);
            releaseFailure = {
              error: failure,
              code:
                'kind' in releaseFault
                  ? releaseFault.kind
                  : (releaseFault.failure.code ?? releaseFault.failure.message),
            };
          }
        }
        const reported = this.#reportedRecoveryFailures.get(key.docId);
        if (
          reported?.publicationId !== record.id ||
          reported.kind !== kind ||
          reported.release !== releaseFailure?.code
        ) {
          this.#reportedRecoveryFailures.set(key.docId, {
            publicationId: record.id,
            kind,
            ...(releaseFailure === undefined ? {} : { release: releaseFailure.code }),
          });
          this.#log.warn(
            {
              docId: key.docId,
              relPath: record.relPath,
              kind,
              err: error,
              ...(releaseFailure === undefined ? {} : { release: releaseFailure.code }),
              ...(releaseFailure?.error === undefined
                ? {}
                : { releaseErr: serializeError(releaseFailure.error) }),
            },
            retryable
              ? 'document publication recovery failed and will be retried'
              : 'document publication recovery was refused',
          );
        }
        if (retryable) {
          conflicts.add(key.docId);
          const classified = classifyFileFailure(error);
          if (classified?.stops === 'page')
            failedPublications.push({
              docId: key.docId,
              relPath: record.relPath,
              ...classified.failure,
            });
          continue;
        }
        this.#assertRoot();
        const { pending, removal } = await this.#transact((tx) => {
          if (this.#activeWorkspaceId(tx) !== key.workspaceId)
            throw new Error('Local project binding is not active');
          const publication = CustodyStore.fromTransaction(tx).readPublication(key);
          if (publication === null || publication.id !== record.id)
            throw new Error('Projection publication ownership changed');
          return { pending: publication, removal: this.#isRemoval(tx, key, publication) };
        });
        if (removal) {
          const failure = { message: (error as Error).message };
          this.#pageFailures.record(key.docId, { relPath: record.relPath, failure }, error);
          failedPublications.push({ docId: key.docId, relPath: record.relPath, ...failure });
          continue;
        }
        conflicts.add(key.docId);
        await this.#recordConflict(key, {
          seq: pending.seq,
          relPath: pending.relPath,
          base: pending.accountedBytes,
          local:
            pending.phase === 'held'
              ? pending.localBytes
              : pending.phase === 'prepared'
                ? pending.accountedBytes
                : pending.displacedBytes,
          incoming: pending.incomingBytes,
          reason: `${RECOVERY_REFUSED}${kind}`,
        });
        if (heldDestination !== undefined)
          recoveryHolds.push({ docId: key.docId, hold: heldDestination });
        continue;
      }
      this.#reportedRecoveryFailures.delete(key.docId);
      if (result === 'conflict') {
        conflicts.add(key.docId);
        await holdAtDestination(key, record.relPath);
      } else if (result !== undefined) this.#recovered.set(key.docId, result);
      await this.#transact((tx) =>
        CustodyStore.fromTransaction(tx).clearConflicts(key, RECOVERY_REFUSED),
      );
      if (inputs !== undefined && result === 'conflict' && (await this.#holdInputs(key)) === inputs)
        this.#unchangedHolds.set(key.docId, inputs);
    }
    return withHeldFolders(
      {
        settled: 0,
        conflicts: [...conflicts],
        ...(recoveryHolds.length === 0 ? {} : { recoveryHolds }),
        ...(failedPublications.length === 0 ? {} : { failedPublications }),
      },
      currentHolds,
    );
  }

  async #destinationHold(
    key: DocKey,
    relPath: string,
    error: unknown,
  ): Promise<RecoveryHold['hold'] | undefined> {
    const onDestination = (hold: ProjectionPathHold) =>
      hold.relPath === relPath || relPath.startsWith(`${hold.relPath}/`);
    if (error instanceof ProjectionPathHeld && onDestination(error.hold)) return error.hold;
    this.#assertRoot();
    let entry: ReturnType<typeof lstatSync>;
    try {
      entry = lstatSync(this.#target(relPath), { throwIfNoEntry: false });
    } catch (probe) {
      if (probe instanceof ProjectionPathHeld) return probe.hold;
      if (recoveryFailureKind(probe) === undefined)
        this.#log.warn(
          { docId: key.docId, relPath, err: probe },
          'the new path of a held publication could not be checked, so its write answers name no hold',
        );
      return undefined;
    }
    if (entry?.isFile() !== true) return undefined;
    const changedOutside = await this.#transact((tx) =>
      CustodyStore.fromTransaction(tx)
        .readConflicts(key)
        .some(({ reason }) => reason === DESTINATION_CHANGED),
    );
    return changedOutside ? { relPath, hazard: 'outside-file', page: 'renamed' } : undefined;
  }

  async #run(
    skip: (relPath: string) => boolean,
    heldByName: (relPath: string, kind: HeldEntryKind) => boolean,
    hold: (held: HeldName) => void,
    scope: AssetReconcileScope,
  ): Promise<ProjectionPass> {
    this.#assertRoot();
    await this.#transact(() => undefined);
    const holds = await this.#folderHolds(skip);
    const heldIds = holds.covered;
    const heldSkip = (relPath: string) => skip(relPath) || holds.withhold(relPath);
    const snapshot = await this.#transact((tx) =>
      this.#nameClashes(tx, pendingProjectionDocs(tx, this.#bindingId)),
    );
    const clashing = new Map<
      string,
      { readonly clash: NameClash | undefined; readonly through: number }
    >();
    for (const [docId, clash] of snapshot)
      clashing.set(docId, { clash, through: this.#namespace.watermark });
    const recovery = await this.#recoverOwned(skip, holds);
    if (recovery.fenced === true || recovery.stopped === true) return recovery;
    const conflicts = new Set(recovery.conflicts);
    const failed = new Map(
      (recovery.failedPublications ?? []).map((failure) => [failure.docId, failure]),
    );
    const folderPaths = `WITH RECURSIVE folder_paths(folder_id, path) AS (
          SELECT folder_id, name FROM folders
          WHERE brain_id = (SELECT brain_id FROM local_projection_bindings WHERE binding_id = ?)
            AND parent_folder_id IS NULL AND deleted_at IS NULL
          UNION ALL
          SELECT f.folder_id, folder_paths.path || '/' || f.name FROM folders f
          JOIN folder_paths ON f.parent_folder_id = folder_paths.folder_id
          WHERE f.deleted_at IS NULL
        )`;
    const { movingFolders, renamingFolders } = await this.#transact((tx) => {
      const renaming = tx.query<{ rel_path: string; folder_id: string }>(
        `${folderPaths} SELECT f.rel_path, f.folder_id FROM local_projected_folders f
          JOIN folder_paths current ON current.folder_id = f.folder_id
          JOIN local_projection_bindings b ON b.binding_id = f.binding_id
            AND b.generation = f.generation AND b.binding_epoch = f.binding_epoch
          WHERE f.binding_id = ? AND b.state = 'active' AND f.rel_path <> current.path`,
        [this.#bindingId, this.#bindingId],
      ).rows;
      const moving = renaming
        .filter((row) => !heldIds.has(row.folder_id))
        .map((row) => row.rel_path);
      const notHeld =
        heldIds.size === 0
          ? ''
          : ` AND f.folder_id NOT IN (${[...heldIds].map(() => '?').join(', ')})`;
      tx.query(
        `${folderPaths} UPDATE local_projection_obligations AS o
        SET superseded_by = (SELECT MAX(n.operation_id) FROM local_projection_obligations n
          WHERE n.binding_id = o.binding_id AND n.generation = o.generation
            AND n.binding_epoch = o.binding_epoch AND n.doc_id = o.doc_id)
        WHERE o.binding_id = ? AND o.settled_at IS NULL AND o.superseded_by IS NULL
          AND EXISTS (SELECT 1 FROM local_projection_bindings b
            WHERE b.binding_id = o.binding_id AND b.generation = o.generation
              AND b.binding_epoch = o.binding_epoch AND b.state = 'active')
          AND EXISTS (SELECT 1 FROM local_projected_folders f
            JOIN folder_paths current ON current.folder_id = f.folder_id
            JOIN doc_mapping m
              ON m.workspace_id = o.binding_id || ':' || o.generation || ':' || o.binding_epoch
              AND m.doc_id = o.doc_id
            WHERE f.binding_id = o.binding_id AND f.generation = o.generation
              AND f.binding_epoch = o.binding_epoch AND f.rel_path <> current.path${notHeld}
              AND substr(m.rel_path, 1, length(f.rel_path) + 1) = f.rel_path || '/')
          AND NOT EXISTS (SELECT 1 FROM doc_mapping m
            WHERE m.workspace_id = o.binding_id || ':' || o.generation || ':' || o.binding_epoch
              AND m.doc_id = o.doc_id AND m.rel_path = o.rel_path)
          AND NOT EXISTS (SELECT 1 FROM pending_op p
            WHERE p.workspace_id = o.binding_id || ':' || o.generation || ':' || o.binding_epoch
              AND p.doc_id = o.doc_id AND p.op_id = ?)
          AND EXISTS (SELECT 1 FROM local_projection_obligations n
            WHERE n.binding_id = o.binding_id AND n.generation = o.generation
              AND n.binding_epoch = o.binding_epoch AND n.doc_id = o.doc_id
              AND n.deleted = 0 AND n.rel_path <> o.rel_path
              AND n.operation_id = (SELECT MAX(m.operation_id) FROM local_projection_obligations m
                WHERE m.binding_id = o.binding_id AND m.generation = o.generation
                  AND m.binding_epoch = o.binding_epoch AND m.doc_id = o.doc_id))`,
        [this.#bindingId, this.#bindingId, ...heldIds, PUBLICATION_OP_ID],
      );
      this.#releaseConflictsAtOldPaths(tx);
      this.#releaseConflictsOfDeletedPages(tx);
      return { movingFolders: moving, renamingFolders: renaming.map((row) => row.rel_path) };
    });
    const outsideFileHolds = await this.#releaseOutsideFileHolds(heldSkip);
    const through =
      (
        await this.#db.query<{ seq: number | null }>(
          'SELECT MAX(operation_id) AS seq FROM local_projection_obligations WHERE binding_id = ? AND settled_at IS NULL AND superseded_by IS NULL',
          [this.#bindingId],
        )
      ).rows[0]?.seq ?? 0;
    let settled = 0;
    let fenced = false;
    const heldPaths = new Set<string>();
    const attempted = new Set<number>();
    const superseded = new Set<number>();
    const retiredByNewest = async (
      ticket: ProjectionObligation,
      mapping: DocMapping | null,
    ): Promise<boolean> => {
      const acrossPaths =
        !ticket.deleted &&
        mapping?.relPath !== ticket.relPath &&
        renamingFolders.some((path) => ticket.relPath.startsWith(`${path}/`));
      for (const operationId of await this.#supersedeByNewest(ticket, through, acrossPaths))
        superseded.add(operationId);
      return superseded.has(ticket.operationId);
    };
    const publishPending = async (phase: 'mapped' | 'remaining'): Promise<void> => {
      let after = 0;
      const deferred = new Set<string>();
      while (!fenced) {
        const tickets = await LocalProjectionJournal.pending(this.#db, this.#bindingId, {
          after,
          through,
        });
        if (tickets.length === 0) break;
        for (const ticket of tickets) {
          await yieldIfEventLoopStarved();
          if (this.#closed) return;
          after = ticket.operationId;
          if (superseded.has(ticket.operationId)) continue;
          const state = await this.#transact((tx) => {
            const custody = CustodyStore.fromTransaction(tx);
            const key = localCustodyKey(ticket);
            if (custody.readPublication(key) === null)
              custody.clearConflicts(key, RECOVERY_REFUSED);
            const mapped = mappedSeq(tx, key);
            return {
              mapping: custody.readMapping(key),
              conflicted: custody.readConflicts(key).length > 0,
              behindMapping: !ticket.deleted && mapped !== undefined && mapped > ticket.operationId,
            };
          });
          if (state.conflicted) conflicts.add(ticket.docId);
          if (conflicts.has(ticket.docId) || failed.has(ticket.docId)) {
            heldPaths.add(ticket.relPath);
            if (state.mapping) heldPaths.add(state.mapping.relPath);
            continue;
          }
          if (skip(ticket.relPath)) continue;
          if (state.behindMapping) {
            for (const operationId of await this.#transact((tx) =>
              this.#retireSavesBehindMapping(tx, localCustodyKey(ticket)),
            ))
              superseded.add(operationId);
            if (superseded.has(ticket.operationId)) continue;
          }
          const underFailedFolder =
            state.mapping?.relPath !== ticket.relPath &&
            holds.withholdFailed(
              ticket.relPath,
              state.mapping
                ? { recordedAt: state.mapping.relPath, liveAt: ticket.relPath }
                : undefined,
            );
          if (
            heldSkip(ticket.relPath) ||
            (state.mapping && heldSkip(state.mapping.relPath)) ||
            underFailedFolder
          ) {
            const underFile = this.#underFile(ticket.relPath);
            const leftUnderFile =
              underFile &&
              state.mapping !== null &&
              state.mapping.relPath !== ticket.relPath &&
              !heldSkip(state.mapping.relPath);
            const leavingFromUnderFile =
              !underFailedFolder &&
              state.mapping !== null &&
              state.mapping.relPath !== ticket.relPath &&
              !heldSkip(ticket.relPath) &&
              this.#underFile(state.mapping.relPath);
            if (!ticket.deleted && (await retiredByNewest(ticket, state.mapping))) continue;
            if (underFile && !ticket.deleted && (await this.#supersedeHeldTicket(ticket, through)))
              continue;
            if (!leavingFromUnderFile && (!leftUnderFile || !ticket.deleted)) {
              heldPaths.add(ticket.relPath);
              if (state.mapping) heldPaths.add(state.mapping.relPath);
              continue;
            }
          }
          if (
            phase === 'mapped' &&
            (deferred.has(ticket.docId) ||
              state.mapping?.relPath !== ticket.relPath ||
              !movingFolders.some((path) => ticket.relPath.startsWith(`${path}/`)))
          ) {
            deferred.add(ticket.docId);
            continue;
          }
          if (attempted.has(ticket.operationId)) continue;
          if (this.#gitFence?.unchanged() === false) {
            fenced = true;
            return;
          }
          if (await retiredByNewest(ticket, state.mapping)) continue;
          let answer = clashing.get(ticket.docId);
          if (answer === undefined || answer.through < ticket.operationId) {
            const fresh = await this.#transact((tx) => this.#nameClashes(tx, [ticket.docId]));
            answer = { clash: fresh.get(ticket.docId), through: this.#namespace.watermark };
            clashing.set(ticket.docId, answer);
          }
          const clash = answer.clash;
          if (clash !== undefined && clash.clashesWith !== clash.relPath) {
            hold({ ...clash, hazard: 'name-clash', kind: 'document' });
            heldPaths.add(ticket.relPath);
            continue;
          }
          const claimed = ticket.deleted ? undefined : await this.#claimedElsewhere(ticket);
          if (claimed !== undefined) {
            if (!(await this.#supersedeHeldTicket(ticket, through))) {
              hold({ ...claimed, hazard: 'name-clash', kind: 'document' });
              heldPaths.add(ticket.relPath);
            }
            continue;
          }
          if (!ticket.deleted && localDiskNameHold(ticket.relPath, this.#nameRules) !== null) {
            if (!(await this.#supersedeHeldTicket(ticket, through)))
              heldByName(ticket.relPath, 'document');
            continue;
          }
          if (
            !ticket.deleted &&
            this.#pathHeld(ticket.relPath) &&
            (await this.#supersedeHeldTicket(ticket, through))
          )
            continue;
          attempted.add(ticket.operationId);
          const recovered = this.#recovered.get(ticket.docId);
          const result = await this.#publish(
            ticket,
            recovered?.workspaceId === localCustodyKey(ticket).workspaceId ? recovered : undefined,
          ).catch(async (error: unknown) => {
            if (error instanceof ProjectionPathHeld) {
              hold(onNewPath(error.hold, state.mapping?.relPath));
              return 'held' as const;
            }
            const failure = await this.#isolatedFailure(error);
            this.#pageFailures.record(ticket.docId, { relPath: ticket.relPath, failure }, error);
            failed.set(ticket.docId, { docId: ticket.docId, relPath: ticket.relPath, ...failure });
            return 'failed' as const;
          });
          if (result === 'fenced') {
            fenced = true;
            return;
          }
          if (typeof result === 'object') {
            if (!(await this.#supersedeHeldTicket(ticket, through))) {
              hold({ ...result.occupied, hazard: 'name-clash', kind: 'document' });
              heldPaths.add(ticket.relPath);
            }
            continue;
          }
          if (result === 'failed' || result === 'held') {
            this.#recovered.delete(ticket.docId);
            heldPaths.add(ticket.relPath);
            if (state.mapping) heldPaths.add(state.mapping.relPath);
            continue;
          }
          if (result !== 'stale') this.#recovered.delete(ticket.docId);
          if (result === 'settled') settled++;
          if (result === 'conflict') {
            conflicts.add(ticket.docId);
            heldPaths.add(ticket.relPath);
            if (state.mapping) heldPaths.add(state.mapping.relPath);
          }
        }
      }
    };
    const settledPass = (): ProjectionPass =>
      withHeldFolders(
        {
          settled,
          conflicts: [...conflicts],
          ...(outsideFileHolds.length > 0 ? { outsideFileHolds } : {}),
          ...(failed.size > 0 ? { failedPublications: [...failed.values()] } : {}),
        },
        holds,
      );
    await publishPending('mapped');
    if (fenced) return { ...settledPass(), fenced };
    if (this.#closed) return { ...settledPass(), stopped: true };
    const reportedLinks = new Map<string, string>();
    await retireLocalLinks(this.#linkProjection(skip, reportedLinks));
    const finishFolders = await new LocalFolderProjector(
      this.#bindingId,
      this.#folder,
      () => {
        this.#assertRoot();
        this.#assertFence();
      },
      this.#transact,
      (relPath) =>
        skip(relPath) ||
        heldByName(relPath, 'folder') ||
        [...heldPaths].some((held) => held === relPath || held.startsWith(`${relPath}/`)),
      (relPath, clashesWith) =>
        hold({ relPath, hazard: 'name-clash', kind: 'folder', clashesWith }),
      {
        recall: (folderId) => this.#folderFailures.recall(folderId)?.failure,
        record: async (folderId, relPath, error) => {
          const failure = await this.#isolatedFailure(error);
          this.#folderFailures.record(folderId, { relPath, failure }, error);
          return failure;
        },
        forget: (folderId) => this.#folderFailures.forget(folderId),
        forgetUnless: (keep) => this.#folderFailures.forgetUnless(keep),
        pageFailureUnder: (relPaths) =>
          [...failed.values()].find((page) =>
            relPaths.some((relPath) => pathCovers(relPath, page.relPath)),
          ),
      },
    ).project(holds);
    await publishPending('remaining');
    if (fenced) return { ...settledPass(), fenced };
    if (this.#closed) return { ...settledPass(), stopped: true };
    await this.#assets?.reconcile(
      (relPath) => heldSkip(relPath) || heldByName(relPath, 'file'),
      scope,
    );
    if (conflicts.size === 0 && failed.size === 0 && heldIds.size === 0) await finishFolders();
    await projectLocalLinks(this.#linkProjection(skip, reportedLinks));
    this.#reportedLinks = reportedLinks;
    this.#pageFailures.forgetUnless((docId, { relPath }) => failed.has(docId) || skip(relPath));
    return settledPass();
  }

  #nameClashes(
    tx: ProjectTransaction,
    docIds: readonly string[],
  ): Map<string, NameClash | undefined> {
    const answers = this.#namespace.clashes(tx, docIds);
    if (!this.#verifyNameClashes) return answers;
    const whole = wholeNamespaceClashes(tx, this.#bindingId);
    for (const docId of docIds) {
      const expected = whole.get(docId);
      const actual = answers.get(docId);
      if (expected?.relPath !== actual?.relPath || expected?.clashesWith !== actual?.clashesWith)
        throw new Error(
          `Name clash answer for ${docId} differs from the whole namespace: ${JSON.stringify({ expected, actual })}`,
        );
    }
    return answers;
  }

  #claimedElsewhere(ticket: ProjectionObligation): Promise<NameClash | undefined> {
    return this.#transact((tx) =>
      this.#namespace.claimedUnderAnotherSpelling(tx, ticket.docId, ticket.relPath),
    );
  }

  #supersedeHeldTicket(ticket: ProjectionObligation, through: number): Promise<boolean> {
    return this.#transact((tx) => {
      const custody = CustodyStore.fromTransaction(tx);
      const key = localCustodyKey(ticket);
      if (custody.readPublication(key) !== null || custody.readConflicts(key).length > 0)
        return false;
      const newest =
        tx.query<{ operation_id: number | null }>(
          `SELECT MAX(operation_id) AS operation_id FROM local_projection_obligations
          WHERE binding_id = ? AND generation = ? AND binding_epoch = ? AND doc_id = ?
            AND operation_id > ? AND operation_id <= ?
            AND settled_at IS NULL AND superseded_by IS NULL`,
          [
            ticket.bindingId,
            ticket.generation,
            ticket.bindingEpoch,
            ticket.docId,
            ticket.operationId,
            through,
          ],
        ).rows[0]?.operation_id ?? null;
      if (newest === null) return false;
      return (
        tx.query<{ operation_id: number }>(
          `UPDATE local_projection_obligations SET superseded_by = ?
          WHERE binding_id = ? AND operation_id = ? AND settled_at IS NULL AND superseded_by IS NULL
            AND EXISTS (SELECT 1 FROM local_projection_bindings b
              WHERE b.binding_id = local_projection_obligations.binding_id
                AND b.generation = local_projection_obligations.generation
                AND b.binding_epoch = local_projection_obligations.binding_epoch
                AND b.state = 'active')
          RETURNING operation_id`,
          [newest, ticket.bindingId, ticket.operationId],
        ).rows.length > 0
      );
    });
  }

  #supersedeByNewest(
    ticket: ProjectionObligation,
    through: number,
    acrossPaths: boolean,
  ): Promise<readonly number[]> {
    return this.#transact((tx) => {
      const custody = CustodyStore.fromTransaction(tx);
      const key = localCustodyKey(ticket);
      if (custody.readPublication(key) !== null || custody.readConflicts(key).length > 0) return [];
      const runEnd =
        tx.query<{ operation_id: number }>(
          `SELECT operation_id FROM local_projection_obligations
          WHERE binding_id = ? AND doc_id = ? AND operation_id > ?
            AND (generation <> ? OR binding_epoch <> ? OR epoch <> ?
              OR (? AND path_revision <> ?))
          ORDER BY operation_id LIMIT 1`,
          [
            ticket.bindingId,
            ticket.docId,
            ticket.operationId,
            ticket.generation,
            ticket.bindingEpoch,
            ticket.epoch,
            acrossPaths ? 0 : 1,
            ticket.pathRevision,
          ],
        ).rows[0]?.operation_id ?? Number.MAX_SAFE_INTEGER;
      const deletion = ticket.deleted
        ? null
        : (tx.query<{ operation_id: number | null }>(
            `SELECT MIN(operation_id) AS operation_id FROM local_projection_obligations
            WHERE binding_id = ? AND doc_id = ? AND operation_id > ? AND deleted = 1
              AND superseded_by IS NULL`,
            [ticket.bindingId, ticket.docId, ticket.operationId],
          ).rows[0]?.operation_id ?? null);
      const newest =
        deletion ??
        tx.query<{ operation_id: number | null }>(
          `SELECT MAX(operation_id) AS operation_id FROM local_projection_obligations
          WHERE binding_id = ? AND doc_id = ? AND operation_id > ? AND operation_id < ?
            AND operation_id <= ? AND settled_at IS NULL AND superseded_by IS NULL`,
          [ticket.bindingId, ticket.docId, ticket.operationId, runEnd, through],
        ).rows[0]?.operation_id ??
        null;
      if (newest === null) return [];
      return tx
        .query<{ operation_id: number }>(
          `UPDATE local_projection_obligations SET superseded_by = ?
          WHERE binding_id = ? AND doc_id = ? AND operation_id >= ? AND operation_id < ?
            AND settled_at IS NULL AND superseded_by IS NULL
            AND EXISTS (SELECT 1 FROM local_projection_bindings b
              WHERE b.binding_id = local_projection_obligations.binding_id
                AND b.generation = local_projection_obligations.generation
                AND b.binding_epoch = local_projection_obligations.binding_epoch
                AND b.state = 'active')
          RETURNING operation_id`,
          [newest, ticket.bindingId, ticket.docId, ticket.operationId, newest],
        )
        .rows.map((row) => row.operation_id);
    });
  }

  async #respell(
    ticket: ProjectionObligation,
    mapping: DocMapping,
    file: PublishedFile,
    recovered: RecoveredProjection | undefined,
  ): Promise<PublishOutcome> {
    if (!(await LocalProjectionJournal.canPublish(this.#db, ticket))) return 'stale';
    const key = localCustodyKey(ticket);
    await this.#transact((tx) => {
      if (CustodyStore.fromTransaction(tx).readPublication(key) !== null)
        throw new Error('Projection publication ownership changed');
    });
    this.#assertFence();
    await this.#renameToSpelling(this.#target(mapping.relPath), this.#target(ticket.relPath));
    const landed = await landedFileIdentity(this.#target(ticket.relPath), file.fileIdentity);
    await this.#transact((tx) => {
      const custody = CustodyStore.fromTransaction(tx);
      if (custody.readPublication(key) !== null)
        throw new Error('Projection publication ownership changed');
      if (
        !custody.commitMapping(key, ticket.operationId, {
          ...mapping,
          relPath: ticket.relPath,
          ...landed,
        })
      )
        throw new Error('Stale publication settlement');
      this.#assertFence();
    });
    return this.#publish(ticket, recovered);
  }

  async #renameToSpelling(from: string, to: string): Promise<void> {
    await this.#fs.rename(from, to);
    if (await spelledOnDisk(to)) return;
    const aside = atomicTempPath(join(dirname(from), '.ok-respell'));
    const publish = this.#fs.publish ?? publishNatively;
    this.#assertRoot();
    await this.#fs.rename(from, aside);
    try {
      await publish(aside, to);
    } catch (error) {
      await publish(aside, from).catch((refused: unknown) => {
        this.#log.warn(
          {
            relPath: relative(this.#folder, from),
            movedAside: relative(this.#folder, aside),
            err: refused,
          },
          'a page file moved aside to change the letter case of its name could not be put back and stays under its moved-aside name',
        );
      });
      throw error;
    }
  }

  async #publish(
    ticket: ProjectionObligation,
    recovered?: RecoveredProjection,
  ): Promise<PublishOutcome> {
    if (!(await LocalProjectionJournal.canPublish(this.#db, ticket))) return 'stale';
    const key = localCustodyKey(ticket);
    const snapshot = await LocalProjectionJournal.readSnapshot(this.#db, ticket);
    const { base, mapping } = await this.#transact((tx) => {
      const custody = CustodyStore.fromTransaction(tx);
      return { base: custody.readBase(key)?.baseBytes ?? null, mapping: custody.readMapping(key) };
    });
    const heldTarget =
      localDiskNameHold(ticket.relPath, this.#nameRules) !== null ||
      (ticket.deleted &&
        mapping !== null &&
        (mapping.relPath === ticket.relPath
          ? this.#linkAt(ticket.relPath)
          : this.#pathHeld(ticket.relPath))) ||
      (ticket.deleted && (await this.#anotherPagesFileAt(key, ticket.relPath)) !== undefined);
    const observed = heldTarget ? null : await readPublicationFile(this.#target(ticket.relPath));
    const occupied =
      ticket.deleted || observed === null
        ? undefined
        : await this.#anotherPagesFileAt(key, ticket.relPath);
    if (occupied !== undefined) return { occupied };
    const disk = observed?.bytes ?? null;
    const isRecovered = (relPath: string, file: PublishedFile | null): boolean =>
      recovered !== undefined &&
      recovered.relPath === relPath &&
      equalPublishedFiles(file, recovered.file);
    await this.#capture(key, ticket.relPath, disk, 'before-publication');
    const moving = mapping !== null && mapping.relPath !== ticket.relPath;
    const leavingUntouched = moving && this.#moveLeavesUntouched(mapping.relPath);
    const previousFile = leavingUntouched
      ? null
      : moving
        ? await readPublicationFile(this.#target(mapping.relPath))
        : observed;
    const previous = previousFile?.bytes ?? null;
    if (moving) await this.#capture(key, mapping.relPath, previous, 'before-rename');

    if (ticket.deleted) {
      const removes = async (relPath: string, file: PublishedFile | null): Promise<boolean> =>
        file !== null &&
        (equalPublicationBytes(file.bytes, base) || isRecovered(relPath, file)) &&
        !(await this.#ownedByAnotherPage(key, relPath)) &&
        (await this.#anotherPagesFileAt(key, relPath)) === undefined;
      const removal =
        heldTarget && moving
          ? { relPath: mapping.relPath, file: previousFile }
          : { relPath: ticket.relPath, file: observed };
      const removed = removal.file?.bytes ?? null;
      const oldNameToRemove =
        moving &&
        !heldTarget &&
        previousFile !== null &&
        (await removes(mapping.relPath, previousFile))
          ? { relPath: mapping.relPath, bytes: previousFile.bytes }
          : null;
      const keepsFile = removed !== null && !(await removes(removal.relPath, removal.file));
      if (keepsFile && oldNameToRemove === null) {
        return this.#settleDeletionKeepingFile(ticket, base, snapshot.bytes, removal.relPath);
      }
      if (!(await LocalProjectionJournal.canPublish(this.#db, ticket))) return 'stale';
      await this.#transact(() => undefined);
      this.#assertFence();
      if (oldNameToRemove !== null)
        await this.#removeDeletedPageFile(ticket, oldNameToRemove.relPath, oldNameToRemove.bytes);
      if (keepsFile) {
        return this.#settleDeletionKeepingFile(ticket, base, snapshot.bytes, removal.relPath);
      }
      if (removed !== null) await this.#removeDeletedPageFile(ticket, removal.relPath, removed);
      await this.#transact((tx) => {
        if (!LocalProjectionJournal.settle(tx, ticket, Date.now()))
          throw new Error('Stale deletion settlement');
        CustodyStore.fromTransaction(tx).commitDeletion(
          key,
          {
            relPath: removal.relPath,
            contentHash: createHash('sha256')
              .update(base ?? snapshot.bytes)
              .digest('hex'),
          },
          ticket.operationId,
        );
        this.#assertFence();
      });
      return 'settled';
    }

    if (
      moving &&
      previous !== null &&
      !equalPublicationBytes(previous, base) &&
      !isRecovered(mapping.relPath, previousFile)
    ) {
      return this.#conflict(ticket, base, previous, snapshot.bytes, 'rename-versus-external-edit');
    }
    if (moving && previousFile !== null && previousFile.fileIdentity === observed?.fileIdentity)
      return this.#respell(ticket, mapping, previousFile, recovered);
    if (
      disk !== null &&
      !equalPublicationBytes(disk, snapshot.bytes) &&
      (moving || !equalPublicationBytes(disk, base)) &&
      !isRecovered(ticket.relPath, observed)
    ) {
      return this.#conflict(ticket, base, disk, snapshot.bytes, 'external-edit');
    }
    if (!moving && disk === null && base !== null && !(await this.#editedSince(ticket, base)))
      return 'deferred';

    const keepsDisk =
      !moving &&
      observed !== null &&
      equalPublicationBytes(disk, base) &&
      acceptsBytes(this.#keepsBaseline, ticket.relPath, observed.bytes, snapshot.bytes);
    if (
      !moving &&
      observed !== null &&
      (keepsDisk || equalPublicationBytes(disk, snapshot.bytes))
    ) {
      const settledBytes = keepsDisk ? observed.bytes : snapshot.bytes;
      const current = await readPublicationFile(this.#target(ticket.relPath));
      if (current === null) return 'deferred';
      if (!holdsSameBytes(current, observed))
        return this.#conflict(
          ticket,
          base,
          current.bytes,
          snapshot.bytes,
          'changed-during-publication',
        );
      this.#assertRoot();
      const landed = await landedFileIdentity(this.#target(ticket.relPath), current.fileIdentity);
      await this.#transact((tx) => {
        const custody = CustodyStore.fromTransaction(tx);
        if (custody.readPublication(key) !== null)
          throw new Error('Projection publication ownership changed');
        custody.commitReplicaPhase({
          key,
          seq: ticket.operationId,
          replicaUpdate: snapshot.replicaUpdate,
          baseBytes: settledBytes,
        });
        if (
          !custody.commitBase(key, ticket.operationId, settledBytes, current) ||
          !custody.commitMapping(key, ticket.operationId, {
            relPath: ticket.relPath,
            ...landed,
            contentHash: createHash('sha256').update(settledBytes).digest('hex'),
          }) ||
          !LocalProjectionJournal.settle(tx, ticket, Date.now())
        )
          throw new Error('Stale publication settlement');
        this.#assertFence();
      });
      await this.#onPublished?.(ticket, snapshot.replicaUpdate);
      return 'settled';
    }

    const materializer = this.#materializer(key, {
      ticket,
      beforeCapture: async () => {
        const current = await readPublicationFile(this.#target(ticket.relPath));
        if (this.#gitFence?.unchanged() === false)
          throw new PublicationFenced({ bytes: current?.bytes ?? null });
        if (!equalPublicationBytes(current?.bytes ?? null, disk))
          throw new PublicationTargetChanged(current?.bytes ?? null);
        if (moving && previous !== null) {
          const source = await readPublicationFile(this.#target(mapping.relPath));
          if (source !== null && !equalPublicationBytes(source.bytes, previous))
            throw new PublicationTargetChanged(source.bytes, 'rename-versus-external-edit');
        }
      },
      commitBase: async (_key, seq, bytes, file) => {
        if (this.#gitFence?.unchanged() === false) throw new PublicationFenced();
        const observed = await readPublicationFile(this.#target(ticket.relPath));
        if (observed === null ? moving : !holdsSameBytes(observed, { ...file, bytes })) {
          await this.#conflict(
            ticket,
            base,
            observed?.bytes ?? null,
            bytes,
            'changed-during-publication',
          );
          throw new RecordedProjectionConflict('File changed during publication');
        }
        const onDisk = observed ?? undefined;
        const publication = await this.#transact((tx) =>
          CustodyStore.fromTransaction(tx).readPublication(key),
        );
        if (publication === null) throw new Error('Projection publication ownership changed');
        const acknowledged =
          onDisk === undefined
            ? publication
            : await this.#acknowledgeDestination(key, publication.id, { ...onDisk, bytes });
        if (
          (await this.#finishSourceRemoval(key, acknowledged, 'published', ticket)) === 'conflict'
        )
          throw new RecordedProjectionConflict('Rename source changed during publication');
        const landed = await landedFileIdentity(
          this.#target(ticket.relPath),
          onDisk?.fileIdentity ?? null,
        );
        return this.#transact((tx) => {
          const custody = CustodyStore.fromTransaction(tx);
          const publication = custody.readPublication(key);
          if (
            publication?.seq !== ticket.operationId ||
            publication.relPath !== ticket.relPath ||
            publication.stagedIdentity !== file.fileIdentity
          )
            throw new Error('Projection publication ownership changed');
          const displaced = custody.readBase(key)?.baseBytes;
          if (
            !custody.commitBase(key, seq, bytes, onDisk) ||
            !custody.commitMapping(key, seq, {
              relPath: ticket.relPath,
              ...landed,
              contentHash: createHash('sha256').update(bytes).digest('hex'),
            }) ||
            !LocalProjectionJournal.settle(tx, ticket, Date.now())
          )
            throw new Error('Stale publication settlement');
          recordDisplacedVersion(tx, key, displaced, bytes);
          this.#assertFence();
          return true;
        });
      },
    });
    let result: MaterializeResult;
    try {
      result = await materializer.materialize({
        key,
        relPath: ticket.relPath,
        absPath: this.#target(ticket.relPath),
        content: text(snapshot.bytes),
        replicaUpdate: snapshot.replicaUpdate,
        seq: ticket.operationId,
        accountedBytes: disk,
        ...(moving && !leavingUntouched
          ? { sourceRemoval: { relPath: mapping.relPath, expected: previousFile } }
          : {}),
      });
    } catch (error) {
      if (error instanceof PublicationFenced) {
        if (error.retained !== undefined)
          await this.#retireRefusedPublication(key, materializer, error.retained.bytes);
        return 'fenced';
      }
      if (error instanceof RecordedProjectionConflict) return 'conflict';
      if (!(error instanceof PublicationTargetChanged)) throw error;
      if (error.bytes === null)
        return this.#retireRefusedPublication(key, materializer, error.bytes);
      await this.#conflict(ticket, base, error.bytes, snapshot.bytes, error.reason);
      await this.#retireRefusedPublication(key, materializer, error.bytes);
      return 'conflict';
    }
    if (result.kind === 'held') {
      if (result.local === null) {
        const publication = await this.#transact((tx) =>
          CustodyStore.fromTransaction(tx).readPublication(key),
        );
        if (publication === null) throw new Error('Projection publication ownership changed');
        const settled = await this.#settlePublishedAbsence(key, publication, materializer, ticket);
        if (settled !== undefined) {
          if (settled === 'settled') await this.#onPublished?.(ticket, snapshot.replicaUpdate);
          return settled;
        }
      }
      if ((base === null && !moving) || result.local === null) {
        const publication = await this.#transact((tx) =>
          CustodyStore.fromTransaction(tx).readPublication(key),
        );
        if (publication !== null && !publication.publicationSucceeded) {
          if (result.local === null)
            return this.#retireRefusedPublication(key, materializer, result.local);
          await this.#conflict(ticket, base, result.local, snapshot.bytes, 'external-edit');
          await this.#retireRefusedPublication(key, materializer, result.local);
          return 'conflict';
        }
      }
      return this.#recordConflict(key, result);
    }
    if (result.kind === 'recovered') {
      const recoveredPublication = await this.#recoverPublication(key);
      return recoveredPublication === 'conflict'
        ? 'conflict'
        : this.#publish(ticket, recoveredPublication);
    }
    await this.#onPublished?.(ticket, snapshot.replicaUpdate);
    return 'settled';
  }
}
