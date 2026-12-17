import { createHash, randomUUID } from 'node:crypto';
import {
  type BigIntStats,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { cloudStateDirectoryMode } from '@inkeep/openknowledge-core/constants/openknowledge-user-home';
import {
  type CloudConvertWaitingCause,
  carriedHoldDetail,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { fileRouteOfName, isDocumentName } from '@inkeep/openknowledge-core/route-admit';
import { atomicWriteFileSync, statMtimeMs } from '@inkeep/openknowledge-core/server';
import { unknownRecoveryEvidence } from '@inkeep/openknowledge-sqlite-storage/local-projection/recovery-state';
import {
  type AssetId,
  executableBitOf,
  parseAssetId,
  parseSha256Hex,
  pathFold,
  type RelPath,
  type Sha256Hex,
  type StatHints,
  wholeFileEtag,
} from './asset-model.ts';
import { BindingSafetyStore } from './binding-safety/safety-store.ts';
import { contentHash } from './content-hash.ts';
import { CustodyStore, type DocKey, type DocMapping, discardCustody } from './custody-store.ts';
import { classifyDiskEntry } from './disk-links.ts';
import { type DocTarget, resolveDocTarget } from './doc-target.ts';
import { isErrno, isMissingEntry } from './errno.ts';
import type { ConflictShape } from './events.ts';
import { type FileId, fileIdOf } from './file-id.ts';
import { isSamePath, isWithinFolder, toPosix } from './folder-escape.ts';
import { FolderLock } from './folder-lock.ts';
import { fileBirthAt } from './fs-identity.ts';
import { recordDiskLink, sameLinkTarget } from './link-projection.ts';
import { describeLocalOnlyFiles, writeLocalOnlyFiles } from './local-only-files.ts';
import { RETRY_ESCALATION_MS } from './stuck-registry.ts';

export const IMPORT_STAMP_FILE = 'import-stamp.json';

const IMPORT_STAMP_VERSION = 1;

const CUSTODY_FILE = 'custody.db';

const NEVER_A_FILE_MTIME_MS = -1;

const CARRIED_HOLD_TRIGGER = 'move-to-cloud';

const ASSET_HASH_CHUNK_BYTES = 1024 * 1024;

export interface ImportStamp {
  readonly version: typeof IMPORT_STAMP_VERSION;
  readonly attemptId: string;
  readonly workspaceId: string;
  readonly folder: string;
  readonly seededAt: string;
  readonly documents: number;
  readonly assets: number;
}

export interface ImportedDocumentSeed {
  readonly relPath: string;
  readonly docName: string;
  readonly replicaUpdate: Uint8Array;
  readonly baseBytes: Uint8Array;
  readonly executable?: boolean;
  readonly hold?: CloudConvertWaitingCause;
  readonly deletedOnDisk?: boolean;
}

export interface ImportedAssetSeed {
  readonly relPath: string;
  readonly assetId?: string;
  readonly sha256: string;
  readonly byteLength: number;
}

export interface ImportedLinkSeed {
  readonly relPath: string;
  readonly target: string;
}

export interface StrandedFileSeed {
  readonly relPath: string;
  readonly hold: CloudConvertWaitingCause;
}

export interface SeedImportedBindingInput {
  readonly stateDir: string;
  readonly workspaceId: string;
  readonly folder: string;
  readonly attemptId: string;
  readonly documents: readonly ImportedDocumentSeed[];
  readonly assets: readonly ImportedAssetSeed[];
  readonly links?: readonly ImportedLinkSeed[];
  readonly stranded?: readonly StrandedFileSeed[];
  readonly localOnly?: readonly string[];
  readonly keptAttachments?: readonly string[];
  readonly now?: () => number;
}

export type SeedSkipReason =
  | 'absent'
  | 'refused'
  | 'unreadable'
  | 'not-a-document'
  | 'document-path'
  | 'name-mismatch'
  | 'spelling-mismatch'
  | 'duplicate'
  | 'missing-asset-id'
  | 'invalid-asset'
  | 'link-differs';

export interface SeedSkip {
  readonly relPath: string;
  readonly reason: SeedSkipReason;
}

export interface SeedLaneReport {
  readonly seeded: readonly string[];
  readonly changedSinceSnapshot: readonly string[];
  readonly skipped: readonly SeedSkip[];
  readonly held: readonly string[];
}

export type CloudAssetBits = 'cleared-by-import' | 'current';

export interface CustodySeeds {
  readonly workspaceId: string;
  readonly folder: string;
  readonly documents: readonly ImportedDocumentSeed[];
  readonly assets: readonly ImportedAssetSeed[];
  readonly cloudAssetBits: CloudAssetBits;
  readonly links?: readonly ImportedLinkSeed[];
  readonly stranded?: readonly StrandedFileSeed[];
  readonly now?: () => number;
}

export interface CustodySeedReport {
  readonly documents: SeedLaneReport;
  readonly assets: SeedLaneReport;
  readonly links: SeedLaneReport;
  readonly stranded: readonly string[];
}

export interface SeedImportedBindingResult extends CustodySeedReport {
  readonly stateDir: string;
  readonly stamp: ImportStamp;
}

interface LaneTally {
  readonly seeded: string[];
  readonly changedSinceSnapshot: string[];
  readonly skipped: SeedSkip[];
  readonly held: string[];
}

interface DocHints {
  readonly inode: FileId | null;
  readonly fileBirth: string | null;
  readonly size: number | null;
  readonly mtimeMs: number | null;
}

type AssetFile =
  | {
      readonly kind: 'found';
      readonly absPath: string;
      readonly diskRelPath: string;
      readonly stats: BigIntStats;
    }
  | { readonly kind: 'absent' }
  | { readonly kind: 'refused' };

function emptyTally(): LaneTally {
  return { seeded: [], changedSinceSnapshot: [], skipped: [], held: [] };
}

function nonEmpty(value: string, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`seedImportedBinding: ${field} must be a non-empty string`);
  }
  return value;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && Buffer.compare(a, b) === 0;
}

function sameMode(mode: number, executable: boolean | undefined): boolean {
  const local = executableBitOf(mode, process.platform);
  return executable === undefined || local === undefined || local === executable;
}

function utf8Text(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('utf8');
}

function statOrNull(absPath: string): BigIntStats | null {
  try {
    return statSync(absPath, { bigint: true });
  } catch {
    return null;
  }
}

function birthOrUnknown(absPath: string, inode: FileId): string | null {
  try {
    return fileBirthAt(absPath, inode);
  } catch {
    return null;
  }
}

function docHints(absPath: string, before: BigIntStats | null, unchanged: boolean): DocHints {
  if (before === null) return { inode: null, fileBirth: null, size: null, mtimeMs: null };
  const inode = fileIdOf(before);
  const fileBirth = birthOrUnknown(absPath, inode);
  return unchanged
    ? { inode, fileBirth, size: Number(before.size), mtimeMs: statMtimeMs(before) }
    : { inode, fileBirth, size: null, mtimeMs: null };
}

async function locateAssetFile(
  folder: string,
  canonicalFolder: string,
  relPath: string,
): Promise<AssetFile> {
  const requested = resolve(folder, relPath);
  if (!isWithinFolder(requested, folder) || isSamePath(requested, folder)) {
    return { kind: 'refused' };
  }
  let canonical: string;
  try {
    canonical = await realpath(requested);
  } catch (err) {
    if (isErrno(err, 'ELOOP')) return { kind: 'refused' };
    if (!isMissingEntry(err)) throw err;
    try {
      await lstat(requested);
    } catch (probe) {
      if (isMissingEntry(probe)) return { kind: 'absent' };
      throw probe;
    }
    return { kind: 'refused' };
  }
  if (!isWithinFolder(canonical, canonicalFolder) || !isSamePath(canonical, requested)) {
    return { kind: 'refused' };
  }
  const stats = await lstat(canonical, { bigint: true });
  if (!stats.isFile()) return { kind: 'refused' };
  return {
    kind: 'found',
    absPath: canonical,
    diskRelPath: toPosix(relative(canonicalFolder, canonical)),
    stats,
  };
}

async function canonicalRelPath(canonicalFolder: string, absPath: string): Promise<string | null> {
  try {
    return toPosix(relative(canonicalFolder, await realpath(absPath)));
  } catch {
    return null;
  }
}

async function sha256OfFile(absPath: string): Promise<Sha256Hex> {
  const hash = createHash('sha256');
  const handle = await open(absPath, 'r');
  try {
    const chunk = Buffer.alloc(ASSET_HASH_CHUNK_BYTES);
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.byteLength, null);
      if (bytesRead === 0) break;
      hash.update(chunk.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
  return hash.digest('hex') as Sha256Hex;
}

function statHints(stats: BigIntStats): StatHints {
  return { ino: fileIdOf(stats), size: Number(stats.size), mtimeMs: statMtimeMs(stats) };
}

function unconfirmedHints(stats: BigIntStats, snapshotBytes: number): StatHints {
  return { ino: fileIdOf(stats), size: snapshotBytes, mtimeMs: NEVER_A_FILE_MTIME_MS };
}

async function seedDocuments(
  custody: CustodyStore,
  workspaceId: string,
  folder: string,
  canonicalFolder: string,
  documents: readonly ImportedDocumentSeed[],
  now: () => number,
): Promise<LaneTally> {
  const tally = emptyTally();
  const claimedDocIds = new Set<string>();
  const claimedFolds = new Set<string>();
  for (const doc of documents) {
    const { relPath } = doc;
    if (!(doc.replicaUpdate instanceof Uint8Array) || !(doc.baseBytes instanceof Uint8Array)) {
      throw new TypeError(
        `seedImportedBinding: '${relPath}' needs a replica update and base bytes`,
      );
    }
    if (!isDocumentName(relPath)) {
      tally.skipped.push({ relPath, reason: 'not-a-document' });
      continue;
    }
    const docId = relPath;
    if (doc.docName !== docId) {
      tally.skipped.push({ relPath, reason: 'name-mismatch' });
      continue;
    }
    const fold = pathFold(relPath);
    if (claimedDocIds.has(docId) || claimedFolds.has(fold)) {
      tally.skipped.push({ relPath, reason: 'duplicate' });
      continue;
    }
    claimedDocIds.add(docId);
    claimedFolds.add(fold);

    const key: DocKey = { workspaceId, docId };
    const before = statOrNull(join(folder, relPath));
    const local = await resolveDocTarget(folder, relPath);
    const connection = await connectDocument(custody, key, doc, local, before, canonicalFolder);
    if (connection.kind === 'skipped') tally.skipped.push({ relPath, reason: connection.reason });
    else {
      tally.seeded.push(relPath);
      if (!connection.unchanged) tally.changedSinceSnapshot.push(relPath);
    }
    if (doc.hold === undefined) continue;
    const hold = documentHold(doc.hold, doc.deletedOnDisk === true, local, utf8Text(doc.baseBytes));
    if (hold === null) continue;
    carryHold(custody, key, relPath, hold, now());
    tally.held.push(relPath);
  }
  return tally;
}

interface CarriedHold {
  readonly cause: CloudConvertWaitingCause;
  readonly shape: ConflictShape;
  readonly ours: string;
  readonly theirs: string;
}

function textOnDisk(local: DocTarget): string {
  return local.kind === 'found' ? local.text : '';
}

function documentHold(
  cause: CloudConvertWaitingCause,
  deletedOnDisk: boolean,
  local: DocTarget,
  pageText: string,
): CarriedHold | null {
  if (local.kind !== 'absent')
    return { cause, shape: 'both-modified', ours: textOnDisk(local), theirs: pageText };
  if (!deletedOnDisk) return null;
  return { cause, shape: 'delete-modify', ours: '', theirs: pageText };
}

async function seedStranded(
  custody: CustodyStore,
  workspaceId: string,
  folder: string,
  stranded: readonly StrandedFileSeed[],
  pageFolds: ReadonlySet<string>,
  now: () => number,
): Promise<string[]> {
  const protectedPaths: string[] = [];
  for (const file of stranded) {
    if (!isDocumentName(file.relPath) || pageFolds.has(pathFold(file.relPath))) continue;
    const key: DocKey = { workspaceId, docId: file.relPath };
    if (custody.readMapping(key) !== null) continue;
    const local = await resolveDocTarget(folder, file.relPath);
    if (local.kind === 'absent') continue;
    carryHold(
      custody,
      key,
      file.relPath,
      { cause: file.hold, shape: 'modify-delete', ours: textOnDisk(local), theirs: '' },
      now(),
    );
    protectedPaths.push(file.relPath);
  }
  return protectedPaths;
}

type Connection =
  | { readonly kind: 'mapped'; readonly unchanged: boolean }
  | { readonly kind: 'skipped'; readonly reason: SeedSkipReason };

async function connectDocument(
  custody: CustodyStore,
  key: DocKey,
  doc: ImportedDocumentSeed,
  local: DocTarget,
  before: BigIntStats | null,
  canonicalFolder: string,
): Promise<Connection> {
  if (local.kind === 'absent') return { kind: 'skipped', reason: 'absent' };
  if (local.kind === 'refused') return { kind: 'skipped', reason: 'refused' };
  if (local.kind === 'undetermined') return { kind: 'skipped', reason: 'unreadable' };
  const spelled = await canonicalRelPath(canonicalFolder, local.absPath);
  if (spelled === null) return { kind: 'skipped', reason: 'unreadable' };
  if (pathFold(spelled) !== pathFold(doc.relPath))
    return { kind: 'skipped', reason: 'spelling-mismatch' };
  const unchanged = sameBytes(local.bytes, doc.baseBytes) && sameMode(local.mode, doc.executable);
  const mapping: DocMapping = {
    relPath: doc.relPath,
    contentHash: contentHash(utf8Text(doc.baseBytes)),
    ...docHints(local.absPath, before, unchanged),
    ...(doc.executable === undefined ? {} : { executable: doc.executable }),
  };
  custody.commit({
    key,
    seq: (custody.readReplica(key)?.seq ?? 0) + 1,
    replicaUpdate: doc.replicaUpdate,
    baseBytes: doc.baseBytes,
    mapping,
  });
  return { kind: 'mapped', unchanged };
}

function carryHold(
  custody: CustodyStore,
  key: DocKey,
  relPath: string,
  hold: CarriedHold,
  now: number,
): void {
  const earlier = custody.readRecoveryEpisode(key);
  const incidentId = earlier?.incidentId ?? randomUUID();
  custody.recordCarriedHold(
    key,
    { reason: 'block-conflict', base: '', ours: hold.ours, theirs: hold.theirs },
    {
      docId: key.docId,
      incidentId,
      relPath,
      reason: 'conflict',
      owner: 'user',
      shape: hold.shape,
      detail: carriedHoldDetail(hold.cause),
      attempts: 1,
      firstSeenMs: now,
      nextRetryAtMs: null,
    },
    {
      incidentId,
      workspaceId: key.workspaceId,
      docId: key.docId,
      accountId: earlier?.accountId ?? null,
      bindingId: earlier?.bindingId ?? null,
      evidence: unknownRecoveryEvidence(),
      origin: 'observed-user',
      trigger: CARRIED_HOLD_TRIGGER,
      lifecycle: 'blocked',
      stage: 'ordinary',
      attempts: 1,
      startedAtMs: now,
      deadlineAtMs: now + RETRY_ESCALATION_MS,
      nextDueAtMs: null,
      replacementId: null,
      outcome: null,
      checkpointRefs: [],
    },
  );
}

async function seedAssets(
  custody: CustodyStore,
  workspaceId: string,
  folder: string,
  canonicalFolder: string,
  assets: readonly ImportedAssetSeed[],
  documentFolds: ReadonlySet<string>,
  cloudAssetBits: CloudAssetBits,
  now: () => number,
): Promise<LaneTally> {
  const tally = emptyTally();
  const claimedFolds = new Set<string>();
  const claimedIds = new Set<string>();
  for (const asset of assets) {
    const relPath = asset.relPath as RelPath;
    if (fileRouteOfName(relPath) === 'page' || documentFolds.has(pathFold(relPath))) {
      tally.skipped.push({ relPath, reason: 'document-path' });
      continue;
    }
    if (asset.assetId === undefined) {
      tally.skipped.push({ relPath, reason: 'missing-asset-id' });
      continue;
    }
    const assetId: AssetId | null = parseAssetId(asset.assetId);
    const sha256 = parseSha256Hex(asset.sha256);
    if (
      assetId === null ||
      sha256 === null ||
      !Number.isSafeInteger(asset.byteLength) ||
      asset.byteLength < 0
    ) {
      tally.skipped.push({ relPath, reason: 'invalid-asset' });
      continue;
    }
    const fold = pathFold(relPath);
    if (claimedFolds.has(fold) || claimedIds.has(assetId)) {
      tally.skipped.push({ relPath, reason: 'duplicate' });
      continue;
    }
    claimedFolds.add(fold);
    claimedIds.add(assetId);

    let file: AssetFile;
    try {
      file = await locateAssetFile(folder, canonicalFolder, relPath);
    } catch {
      tally.skipped.push({ relPath, reason: 'unreadable' });
      continue;
    }
    if (file.kind !== 'found') {
      tally.skipped.push({ relPath, reason: file.kind });
      continue;
    }
    if (pathFold(file.diskRelPath) !== fold) {
      tally.skipped.push({ relPath, reason: 'spelling-mismatch' });
      continue;
    }
    let onDisk: Sha256Hex;
    try {
      onDisk = await sha256OfFile(file.absPath);
    } catch {
      tally.skipped.push({ relPath, reason: 'unreadable' });
      continue;
    }
    const unchanged = onDisk === sha256;
    const occupant = custody.assets.byFold(workspaceId, fold);
    if (occupant !== null && occupant.assetId !== assetId) {
      custody.assets.forget(workspaceId, occupant.assetId);
    }
    const hints = statHints(file.stats);
    custody.assets.settle(workspaceId, {
      assetId,
      relPath,
      sha256,
      byteLength: asset.byteLength,
      hints: unchanged ? hints : unconfirmedHints(file.stats, asset.byteLength),
    });
    if (
      unchanged &&
      cloudAssetBits === 'cleared-by-import' &&
      executableBitOf(Number(file.stats.mode), process.platform) === true
    ) {
      custody.assets.openUpload(workspaceId, {
        relPath,
        cloudName: relPath,
        intent: { kind: 'replace', assetId, ifMatch: wholeFileEtag(sha256) },
        idempotencyKey: randomUUID(),
        sha256,
        hints,
        createdMs: now(),
      });
    }
    tally.seeded.push(relPath);
    if (!unchanged) tally.changedSinceSnapshot.push(relPath);
  }
  return tally;
}

function seedLinks(
  custody: CustodyStore,
  workspaceId: string,
  canonicalFolder: string,
  links: readonly ImportedLinkSeed[],
): LaneTally {
  const tally = emptyTally();
  for (const link of links) {
    const entry = classifyDiskEntry(canonicalFolder, link.relPath);
    if (entry.kind !== 'link' || !sameLinkTarget(link.relPath, entry.target, link.target)) {
      tally.skipped.push({ relPath: link.relPath, reason: 'link-differs' });
      continue;
    }
    recordDiskLink(custody.symlinks, workspaceId, link.relPath, { ...entry, target: link.target });
    tally.seeded.push(link.relPath);
  }
  return tally;
}

export class FolderSyncAlreadyRanError extends Error {
  constructor() {
    super(
      'Folder sync has already run for this folder and cloud brain, so the move left what it saved in place.',
    );
    this.name = 'FolderSyncAlreadyRanError';
  }
}

function readCustodyInPlace(custodyPath: string): DatabaseSync {
  if (existsSync(`${custodyPath}-wal`)) return new DatabaseSync(custodyPath, { readOnly: true });
  const unchanged = pathToFileURL(custodyPath);
  unchanged.searchParams.set('immutable', '1');
  return new DatabaseSync(unchanged, { readOnly: true });
}

function folderSyncRanOn(custodyPath: string, workspaceId: string): boolean {
  if (!existsSync(custodyPath)) return false;
  const db = readCustodyInPlace(custodyPath);
  try {
    const safetyTable = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'binding_safety'")
      .get();
    return safetyTable !== undefined && new BindingSafetyStore(db, workspaceId).read() !== null;
  } finally {
    db.close();
  }
}

export async function seedCustody(
  custodyPath: string,
  seeds: CustodySeeds,
): Promise<CustodySeedReport> {
  const { workspaceId, folder } = seeds;
  const canonicalFolder = await realpath(folder);
  const now = seeds.now ?? Date.now;
  discardCustody(custodyPath);
  const custody = CustodyStore.open(custodyPath);
  try {
    const documents = await seedDocuments(
      custody,
      workspaceId,
      folder,
      canonicalFolder,
      seeds.documents,
      now,
    );
    const stranded = await seedStranded(
      custody,
      workspaceId,
      folder,
      seeds.stranded ?? [],
      new Set(seeds.documents.map((doc) => pathFold(doc.relPath))),
      now,
    );
    const documentFolds = new Set(
      custody.allMappings(workspaceId).map((mapping) => pathFold(mapping.relPath)),
    );
    const assets = await seedAssets(
      custody,
      workspaceId,
      folder,
      canonicalFolder,
      seeds.assets,
      documentFolds,
      seeds.cloudAssetBits,
      now,
    );
    const links = seedLinks(custody, workspaceId, canonicalFolder, seeds.links ?? []);
    return { documents, assets, links, stranded };
  } finally {
    custody.close();
  }
}

export async function seedImportedBinding(
  input: SeedImportedBindingInput,
): Promise<SeedImportedBindingResult> {
  const attemptId = nonEmpty(input.attemptId, 'attemptId');
  const workspaceId = nonEmpty(input.workspaceId, 'workspaceId');
  const folder = realpathSync(resolve(input.folder));
  if (!statSync(folder).isDirectory()) {
    throw new Error(`seedImportedBinding: '${folder}' is not a folder`);
  }
  const refuseStateInsideFolder = (candidate: string): void => {
    if (!isWithinFolder(candidate, folder)) return;
    throw new Error(
      `seedImportedBinding: the state directory '${candidate}' must live outside '${folder}'`,
    );
  };
  refuseStateInsideFolder(resolve(input.stateDir));
  mkdirSync(input.stateDir, { recursive: true, mode: cloudStateDirectoryMode(input.stateDir) });
  const stateDir = realpathSync(input.stateDir);
  refuseStateInsideFolder(stateDir);
  const now = input.now ?? Date.now;

  const lock = FolderLock.acquire({ folder, stateDir });
  try {
    const custodyPath = join(stateDir, CUSTODY_FILE);
    if (folderSyncRanOn(custodyPath, workspaceId)) throw new FolderSyncAlreadyRanError();
    const stampPath = join(stateDir, IMPORT_STAMP_FILE);
    rmSync(stampPath, { force: true });
    const report = await seedCustody(custodyPath, {
      workspaceId,
      folder,
      documents: input.documents,
      assets: input.assets,
      cloudAssetBits: 'cleared-by-import',
      ...(input.links === undefined ? {} : { links: input.links }),
      ...(input.stranded === undefined ? {} : { stranded: input.stranded }),
      now,
    });
    writeLocalOnlyFiles(
      stateDir,
      await describeLocalOnlyFiles(folder, input.localOnly ?? []),
      input.keptAttachments ?? [],
    );
    const stamp: ImportStamp = {
      version: IMPORT_STAMP_VERSION,
      attemptId,
      workspaceId,
      folder,
      seededAt: new Date(now()).toISOString(),
      documents: report.documents.seeded.length,
      assets: report.assets.seeded.length,
    };
    atomicWriteFileSync(stampPath, `${JSON.stringify(stamp, null, 2)}\n`, { mode: 0o600 });
    return { stateDir, stamp, ...report };
  } finally {
    lock.release();
  }
}

export function readImportStamp(stateDir: string): ImportStamp | null {
  let raw: string;
  try {
    raw = readFileSync(join(stateDir, IMPORT_STAMP_FILE), 'utf-8');
  } catch (err) {
    if (isMissingEntry(err)) return null;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return parseImportStamp(parsed);
}

export function parseImportStamp(value: unknown): ImportStamp | null {
  if (typeof value !== 'object' || value === null) return null;
  const stamp = value as Record<string, unknown>;
  const text = (field: string): string | null => {
    const candidate = stamp[field];
    return typeof candidate === 'string' && candidate.length > 0 ? candidate : null;
  };
  const count = (field: string): number | null => {
    const candidate = stamp[field];
    return typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate >= 0
      ? candidate
      : null;
  };
  const attemptId = text('attemptId');
  const workspaceId = text('workspaceId');
  const folder = text('folder');
  const seededAt = text('seededAt');
  const documents = count('documents');
  const assets = count('assets');
  if (
    stamp.version !== IMPORT_STAMP_VERSION ||
    attemptId === null ||
    workspaceId === null ||
    folder === null ||
    seededAt === null ||
    documents === null ||
    assets === null
  ) {
    return null;
  }
  return {
    version: IMPORT_STAMP_VERSION,
    attemptId,
    workspaceId,
    folder,
    seededAt,
    documents,
    assets,
  };
}
