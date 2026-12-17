import { existsSync, rmSync, statSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { textSiblingOfPage } from '@inkeep/openknowledge-core';
import { renameSyncWithRetries } from '@inkeep/openknowledge-core/util/atomic-yaml-write';
import { RUNTIME_VERSION } from '@inkeep/openknowledge-server';
import { tracedMkdir } from '@inkeep/openknowledge-server/fs-traced';
import { pathFold } from './asset-model.ts';
import type { GitCoverageOptions } from './binding-safety/git-coverage-guard.ts';
import { mapWithConcurrency } from './concurrency.ts';
import { contentHash } from './content-hash.ts';
import { CustodyIntegrityError, CustodyOutdatedError, isDamagedCustody } from './custody-errors.ts';
import {
  CUSTODY_SIDE_FILE_SUFFIXES,
  discardCustody,
  EMPTY_REPLICA_UPDATE,
} from './custody-store.ts';
import { isErrno } from './errno.ts';
import { messageOf } from './error-message.ts';
import { createFolderFailureReporter, type FolderFailureReporter } from './folder-diagnostics.ts';
import { FolderLock, FolderLockedError } from './folder-lock.ts';
import {
  createFolderRouter,
  createFolderScope,
  mayReadFile,
  scopedRouter,
} from './folder-scope.ts';
import { type FolderWalk, walkFolder } from './folder-walk.ts';
import { discoverGitCoverage } from './git-coverage/discovery.ts';
import { readLocalOnlyFiles } from './local-only-files.ts';
import { createDaemonLogger, type DaemonLogger } from './logger.ts';
import {
  type CustodySeedReport,
  type ImportedDocumentSeed,
  seedCustody,
} from './seed-imported-binding.ts';
import { keepVerifiedBackup, newestBackup } from './verified-backup.ts';

const CUSTODY_FILE = 'custody.db';

const REBUILT_CUSTODY_FILE = 'custody.rebuilt.db';

const CLOUD_READ_ATTEMPTS = 2;

const PAGE_READ_CONCURRENCY = 8;

export type SyncStateProblem = 'outdated' | 'damaged';

export function syncStateProblemOf(error: unknown): SyncStateProblem | null {
  if (error instanceof CustodyOutdatedError) return 'outdated';
  return isDamagedCustody(error) ? 'damaged' : null;
}

const PROBLEM_TEXT = {
  outdated: "An older beta last synced this folder, and this version can't continue from there.",
  damaged: "This folder's sync records are damaged.",
} as const satisfies Record<SyncStateProblem, string>;

export class FolderSyncStateError extends Error {
  readonly kind: SyncStateProblem;
  readonly backup: string;

  constructor(kind: SyncStateProblem, folder: string, backup: string, options: ErrorOptions) {
    super(
      `Folder sync is off for ${folder}. ${PROBLEM_TEXT[kind]} The files in the folder haven't changed. OpenKnowledge kept a backup of the sync records at ${backup}.`,
      options,
    );
    this.name = 'FolderSyncStateError';
    this.kind = kind;
    this.backup = backup;
  }
}

export class FolderSyncBackupError extends Error {
  constructor(kind: SyncStateProblem, folder: string, cause: unknown) {
    super(
      `Folder sync is off for ${folder}. ${PROBLEM_TEXT[kind]} OpenKnowledge couldn't back up the sync records: ${messageOf(cause)}. Nothing was changed. Fix this, then restart folder sync.`,
      { cause },
    );
    this.name = 'FolderSyncBackupError';
  }
}

export type ListingVersion = string & { readonly __brand: 'ListingVersion' };

export interface CloudPage {
  readonly relPath: string;
  readonly docId: string | null;
  readonly executable: boolean;
}

export interface CloudAttachment {
  readonly relPath: string;
  readonly assetId: string;
  readonly sha256: string;
  readonly byteLength: number;
}

export interface CloudLink {
  readonly relPath: string;
  readonly target: string;
}

export interface CloudFolderSnapshot {
  readonly version: ListingVersion;
  readonly textDocuments: boolean;
  readonly pages: readonly CloudPage[];
  readonly attachments: readonly CloudAttachment[];
  readonly links: readonly CloudLink[];
}

export type CloudSnapshotRead =
  | { readonly kind: 'read'; readonly snapshot: CloudFolderSnapshot }
  | { readonly kind: 'doubt'; readonly because: 'cloud-busy' | 'unprovable' };

export interface CloudFolderRecords {
  snapshot(): Promise<CloudSnapshotRead>;
  pageBytes(page: CloudPage): Promise<Uint8Array | null>;
  unchangedSince(version: ListingVersion): Promise<boolean>;
}

export type UnusableRecords =
  | { readonly kind: 'discard' }
  | { readonly kind: 'refuse' }
  | {
      readonly kind: 'rebuild-if-cloud-matches';
      readonly cloud: CloudFolderRecords;
      readonly projectDir?: string;
      readonly git?: Pick<GitCoverageOptions, 'git' | 'limits'>;
    };

type RebuildPolicy = Extract<UnusableRecords, { readonly kind: 'rebuild-if-cloud-matches' }>;

export interface CustodySource {
  readonly folder: string;
  readonly stateDir: string;
  readonly brainId: string;
  readonly backupsRoot: string;
  readonly whenUnusable: UnusableRecords;
  readonly logger?: DaemonLogger;
}

const BACKUP_KEPT_TEXT = {
  discard:
    'The upload records cannot be used; uploads start over with new ones and a verified backup is kept',
  refuse:
    'Folder sync stays off because its sync records cannot be used; a verified backup is kept',
  'rebuild-if-cloud-matches':
    'The sync records cannot be used; a verified backup is kept, and the folder is compared with the cloud',
} as const satisfies Record<UnusableRecords['kind'], string>;

function readCustody<T>(stateDir: string, read: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(join(stateDir, CUSTODY_FILE), { readOnly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

function readableCustodyVersion(error: unknown, stateDir: string): number | undefined {
  if (error instanceof CustodyOutdatedError) return error.version;
  try {
    const version = readCustody(stateDir, (db) => db.prepare('PRAGMA user_version').get());
    return typeof version?.user_version === 'number' ? version.user_version : undefined;
  } catch {
    return undefined;
  }
}

function isTransient(stateDir: string, name: string): boolean {
  if (name.startsWith(REBUILT_CUSTODY_FILE)) return true;
  switch (name) {
    case 'locks':
    case `${CUSTODY_FILE}-shm`:
      return true;
    case `${CUSTODY_FILE}-wal`:
      return statSync(join(stateDir, name)).size === 0;
    default:
      return false;
  }
}

function backupIdentity(
  { folder, stateDir, brainId }: CustodySource,
  reason: SyncStateProblem,
): Readonly<Record<string, string | number>> {
  return {
    formatVersion: 1,
    contents: 'folder-sync-state',
    brainId,
    sourceFolder: folder,
    stateDirectory: stateDir,
    reason,
  };
}

function recordsIdentity(identity: ReturnType<typeof backupIdentity>) {
  return (manifest: unknown): boolean =>
    typeof manifest === 'object' &&
    manifest !== null &&
    Object.entries(identity).every(([key, value]) => Reflect.get(manifest, key) === value);
}

async function backUpSyncState(
  error: unknown,
  reason: SyncStateProblem,
  source: CustodySource,
): Promise<string> {
  const { stateDir, brainId, backupsRoot, whenUnusable, logger } = source;
  const custodyVersion = readableCustodyVersion(error, stateDir);
  const directory = join(backupsRoot, brainId);
  const identity = backupIdentity(source, reason);
  await tracedMkdir(directory, { recursive: true, mode: 0o700 });
  const { path, reused } = await keepVerifiedBackup({
    storage: stateDir,
    directory,
    partialName: `.partial-${contentHash(stateDir)}`,
    leavesOut: (name) => isTransient(stateDir, name),
    sameSource: recordsIdentity(identity),
    manifest: (timestamp) => ({
      ...identity,
      timestamp,
      appVersion: RUNTIME_VERSION,
      ...(custodyVersion === undefined ? {} : { custodyVersion }),
    }),
  });
  (logger ?? createDaemonLogger('custody-preservation')).warn(
    {
      outcome: reused ? 'sync-state-backup-reused' : 'sync-state-backup-kept',
      brainId,
      backup: path,
      reason,
      custodyVersion,
    },
    BACKUP_KEPT_TEXT[whenUnusable.kind],
  );
  return path;
}

export async function recheckDamagedCustody(source: CustodySource): Promise<void> {
  const { stateDir, brainId, backupsRoot } = source;
  const directory = join(backupsRoot, brainId);
  if (!existsSync(directory) || !existsSync(join(stateDir, CUSTODY_FILE))) return;
  const earlier = await newestBackup(directory, recordsIdentity(backupIdentity(source, 'damaged')));
  if (earlier === undefined) return;
  const result = readCustody(stateDir, (db) => db.prepare('PRAGMA quick_check(1)').get());
  if (result?.quick_check !== 'ok') throw new CustodyIntegrityError(String(result?.quick_check));
}

export type StartFailureOutcome =
  | { readonly kind: 'refused'; readonly error: unknown }
  | { readonly kind: 'records-discarded' }
  | { readonly kind: 'records-rebuilt' };

type RebuildRefusal =
  | 'safety-hold'
  | 'git-coverage'
  | 'cloud-busy'
  | 'cloud-moved'
  | 'unprovable'
  | 'folder-unreadable'
  | 'paths-differ'
  | 'content-differs';

const CLOUD_MOTION: ReadonlySet<RebuildRefusal> = new Set(['cloud-busy', 'cloud-moved']);

type Proof =
  | { readonly kind: 'matched'; readonly report: CustodySeedReport }
  | { readonly kind: 'kept'; readonly because: RebuildRefusal; readonly err?: unknown };

const kept = (because: RebuildRefusal): Proof => ({ kind: 'kept', because });

function sameMembers(local: readonly string[], cloud: readonly string[]): boolean {
  const cloudPaths = new Set(cloud);
  return (
    local.length === cloud.length &&
    cloudPaths.size === cloud.length &&
    local.every((relPath) => cloudPaths.has(relPath))
  );
}

function samePaths(walk: FolderWalk, snapshot: CloudFolderSnapshot): boolean {
  return (
    sameMembers(
      walk.document,
      snapshot.pages.map((page) => page.relPath),
    ) &&
    sameMembers(
      walk.asset,
      snapshot.attachments.map((attachment) => attachment.relPath),
    ) &&
    sameMembers(
      walk.links,
      snapshot.links.map((link) => link.relPath),
    )
  );
}

function seedDifference(
  report: CustodySeedReport,
  snapshot: CloudFolderSnapshot,
): RebuildRefusal | null {
  const lanes = [report.documents, report.assets, report.links];
  if (
    lanes.some(
      (lane) =>
        lane.changedSinceSnapshot.length > 0 ||
        lane.skipped.some((skip) => skip.reason === 'absent' || skip.reason === 'link-differs'),
    )
  )
    return 'content-differs';
  return report.documents.seeded.length === snapshot.pages.length &&
    report.assets.seeded.length === snapshot.attachments.length &&
    report.links.seeded.length === snapshot.links.length
    ? null
    : 'unprovable';
}

function folderView(
  folder: string,
  stateDir: string,
  snapshot: CloudFolderSnapshot,
  policy: RebuildPolicy,
  logger: DaemonLogger,
) {
  let failures = 0;
  const reportToLog = createFolderFailureReporter(logger);
  const reportFailure: FolderFailureReporter = (kind, error) => {
    failures += 1;
    reportToLog(kind, error);
  };
  const localOnly = readLocalOnlyFiles(stateDir);
  const pagePaths = new Set(snapshot.pages.map((page) => page.relPath));
  const pageFolds = new Set(snapshot.pages.map((page) => pathFold(page.relPath)));
  const attachmentFolds = new Set(
    snapshot.attachments.map((attachment) => pathFold(attachment.relPath)),
  );
  const scope = createFolderScope(
    folder,
    (relPath) => localOnly.keeps(relPath),
    logger,
    reportFailure,
    {
      ...(policy.projectDir === undefined ? {} : { projectDir: policy.projectDir }),
      listedSkillFiles: () => [...pagePaths].filter((relPath) => relPath.endsWith('/SKILL.md')),
    },
  );
  const discovery = scope.createDiscoverySnapshot();
  const router = createFolderRouter(folder, discovery, {
    claimedRoute: (relPath) => {
      if (attachmentFolds.has(pathFold(relPath))) return 'file';
      return pageFolds.has(pathFold(relPath)) ? 'page' : undefined;
    },
    pageExists: (pagePath) => {
      const textPath = textSiblingOfPage(pagePath);
      return !(textPath !== undefined && pagePaths.has(textPath)) && pagePaths.has(pagePath);
    },
    mode: 'two-way',
    admitsRead: (relPath) => {
      try {
        return mayReadFile(scope, relPath);
      } catch (error) {
        reportFailure('policy', error);
        return false;
      }
    },
    textDocuments: snapshot.textDocuments,
  });
  return {
    scope: discovery,
    router: scopedRouter(router, discovery),
    failures: () => failures,
  };
}

async function proveOnce(
  source: CustodySource,
  policy: RebuildPolicy,
  scratch: string,
  logger: DaemonLogger,
): Promise<Proof> {
  const read = await policy.cloud.snapshot();
  if (read.kind === 'doubt') return kept(read.because);
  const { snapshot } = read;
  const folder = await realpath(source.folder);
  const view = folderView(folder, source.stateDir, snapshot, policy, logger);
  const git = await discoverGitCoverage(folder, {
    isDirExcluded: view.scope.isDirExcluded,
    ...(policy.git?.git === undefined ? {} : { git: policy.git.git }),
    ...(policy.git?.limits === undefined ? {} : { limits: policy.git.limits }),
  });
  if (git.associations.length > 0 || !git.complete) return kept('git-coverage');
  const walk = await walkFolder(folder, view.router, view.scope);
  if (view.failures() > 0 || walk.unlisted.length > 0 || walk.entryFailures.length > 0)
    return kept('folder-unreadable');
  if (!samePaths(walk, snapshot)) return kept('paths-differ');
  const documents = (
    await mapWithConcurrency(
      snapshot.pages,
      PAGE_READ_CONCURRENCY,
      async (page): Promise<ImportedDocumentSeed | null> => {
        const baseBytes = await policy.cloud.pageBytes(page);
        return baseBytes === null
          ? null
          : {
              relPath: page.relPath,
              documentPath: page.relPath,
              replicaUpdate: EMPTY_REPLICA_UPDATE,
              baseBytes,
              executable: page.executable,
            };
      },
    )
  ).filter((seed) => seed !== null);
  if (documents.length !== snapshot.pages.length) return kept('cloud-moved');
  const report = await seedCustody(scratch, {
    workspaceId: source.brainId,
    folder,
    documents,
    assets: snapshot.attachments,
    cloudAssetBits: 'current',
    links: snapshot.links,
  });
  const difference = seedDifference(report, snapshot);
  if (difference !== null) return kept(difference);
  if (!(await policy.cloud.unchangedSince(snapshot.version))) return kept('cloud-moved');
  return { kind: 'matched', report };
}

function holdsBytes(path: string): boolean {
  return (statSync(path, { throwIfNoEntry: false })?.size ?? 0) > 0;
}

function settleRefusedCustody(custodyPath: string): void {
  if (!holdsBytes(`${custodyPath}-wal`) && !existsSync(`${custodyPath}-journal`)) return;
  const db = new DatabaseSync(custodyPath);
  try {
    db.prepare('PRAGMA user_version').get();
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  } finally {
    db.close();
  }
  if (holdsBytes(`${custodyPath}-wal`) || existsSync(`${custodyPath}-journal`))
    throw new Error('the refused sync records kept a log that could not be folded in');
}

function installRebuiltCustody(stateDir: string, problem: SyncStateProblem): void {
  const custody = join(stateDir, CUSTODY_FILE);
  const rebuilt = join(stateDir, REBUILT_CUSTODY_FILE);
  if (holdsBytes(`${rebuilt}-wal`) || existsSync(`${rebuilt}-journal`))
    throw new Error('the rebuilt sync records did not close cleanly');
  if (problem === 'outdated') settleRefusedCustody(custody);
  for (const suffix of CUSTODY_SIDE_FILE_SUFFIXES) {
    rmSync(`${custody}${suffix}`, { force: true });
    rmSync(`${rebuilt}${suffix}`, { force: true });
  }
  renameSyncWithRetries(rebuilt, custody);
}

function holdsSafetyHold(stateDir: string, brainId: string): boolean {
  return readCustody(
    stateDir,
    (db) =>
      db
        .prepare(
          "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'binding_safety_hold'",
        )
        .get() !== undefined &&
      db
        .prepare('SELECT 1 FROM binding_safety_hold WHERE workspace_id = ? LIMIT 1')
        .get(brainId) !== undefined,
  );
}

function discardScratch(scratch: string, brainId: string, logger: DaemonLogger): void {
  try {
    discardCustody(scratch);
  } catch (err) {
    logger.warn(
      { outcome: 'rebuild-scratch-kept', brainId, scratch, err },
      'Folder sync could not remove the sync records it started rebuilding',
    );
  }
}

async function rebuildIfCloudMatches(
  source: CustodySource,
  problem: SyncStateProblem,
  policy: RebuildPolicy,
): Promise<Proof> {
  const scratch = join(source.stateDir, REBUILT_CUSTODY_FILE);
  const logger = source.logger ?? createDaemonLogger('custody-preservation');
  let proof: Proof = kept('cloud-moved');
  let installed = false;
  try {
    if (holdsSafetyHold(source.stateDir, source.brainId)) return kept('safety-hold');
    for (let attempt = 1; attempt <= CLOUD_READ_ATTEMPTS; attempt += 1) {
      proof = await proveOnce(source, policy, scratch, logger);
      if (proof.kind === 'matched' || !CLOUD_MOTION.has(proof.because)) break;
    }
    if (proof.kind === 'matched') {
      installRebuiltCustody(source.stateDir, problem);
      installed = true;
    }
  } catch (err) {
    proof = { kind: 'kept', because: 'unprovable', err };
  } finally {
    if (!installed) discardScratch(scratch, source.brainId, logger);
  }
  return proof;
}

function logRebuild(source: CustodySource, problem: SyncStateProblem, proof: Proof): void {
  const logger = source.logger ?? createDaemonLogger('custody-preservation');
  const { brainId } = source;
  if (proof.kind === 'matched') {
    const { documents, assets, links } = proof.report;
    logger.info(
      {
        outcome: 'sync-records-rebuilt',
        brainId,
        reason: problem,
        pages: documents.seeded.length,
        attachments: assets.seeded.length,
        links: links.seeded.length,
      },
      'Every file in the folder matched the cloud, so folder sync rebuilt its sync records and continues; the backup is kept',
    );
    return;
  }
  logger.warn(
    {
      outcome: 'sync-records-kept',
      brainId,
      reason: problem,
      because: proof.because,
      ...(proof.err === undefined ? {} : { err: proof.err }),
    },
    'Folder sync stays off and its sync records were not rebuilt',
  );
}

export async function preserveAfterStartFailure(
  error: unknown,
  source: CustodySource,
): Promise<StartFailureOutcome> {
  const problem = syncStateProblemOf(error);
  if (problem === null) return { kind: 'refused', error };
  let lock: FolderLock | undefined;
  try {
    lock = FolderLock.acquire(source);
    const backup = await backUpSyncState(error, problem, source);
    const { whenUnusable } = source;
    if (whenUnusable.kind === 'discard') {
      discardCustody(join(source.stateDir, CUSTODY_FILE));
      return { kind: 'records-discarded' };
    }
    if (whenUnusable.kind === 'rebuild-if-cloud-matches') {
      const proof = await rebuildIfCloudMatches(source, problem, whenUnusable);
      logRebuild(source, problem, proof);
      if (proof.kind === 'matched') return { kind: 'records-rebuilt' };
    }
    return {
      kind: 'refused',
      error: new FolderSyncStateError(problem, source.folder, backup, { cause: error }),
    };
  } catch (failure) {
    if (lock === undefined && (failure instanceof FolderLockedError || isErrno(failure, 'ENOENT')))
      return { kind: 'refused', error: failure };
    return {
      kind: 'refused',
      error: new FolderSyncBackupError(problem, source.folder, failure),
    };
  } finally {
    lock?.release();
  }
}
