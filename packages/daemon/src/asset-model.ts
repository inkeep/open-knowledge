import { createHash } from 'node:crypto';
import { SERVED_SKILL_ROOTS } from '@inkeep/openknowledge-core';
import { conflictCopyName } from '@inkeep/openknowledge-core/asset-naming';
import { foldCase } from '@inkeep/openknowledge-core/case-fold';
import type {
  CloudCopyCheck,
  CloudFolderAssetHoldReason,
  CloudFolderAssetNoticeReason,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  isSafePathSegment,
  RESOURCE_ID_PREFIXES,
  uuidFromResourceId,
} from '@inkeep/openknowledge-core/resource-ids';
import { isGitOrSecretInboundPath } from '@inkeep/openknowledge-core/route-admit';
import type { UploadChannel } from '@inkeep/openknowledge-core/uploads';
import {
  formatUploadEtag,
  StrongEtagSchema,
  type UploadDigest,
  type UploadListingState,
  type UploadMode,
} from '@inkeep/openknowledge-core/uploads';
import { isNeverSyncedInboundPath, isSkillBundlePathWithheld } from '@inkeep/openknowledge-server';
import type { FileId } from './file-id.ts';
import { type HostNameRules, refusesHostName } from './windows-names.ts';

export type AssetId = string & { readonly __brand: 'AssetId' };
export type Sha256Hex = string & { readonly __brand: 'Sha256Hex' };
export type RelPath = string & { readonly __brand: 'RelPath' };
export type PathFold = string & { readonly __brand: 'PathFold' };
export type CloudEtag = string & { readonly __brand: 'CloudEtag' };

export type PathAdmission =
  | { readonly kind: 'admitted' }
  | { readonly kind: 'excluded' }
  | { readonly kind: 'unavailable'; readonly error: Error };

export type RoutedAdmission = Exclude<PathAdmission, { readonly kind: 'excluded' }>;

export const PATH_ADMITTED: PathAdmission = { kind: 'admitted' };
export const PATH_EXCLUDED: PathAdmission = { kind: 'excluded' };

export type Lane = 'document' | 'asset' | 'out-of-scope';

export const SYNC_MODES = ['two-way', 'upload-only'] as const;
export type SyncMode = (typeof SYNC_MODES)[number];

export const UPLOAD_CHANNEL_BY_SYNC_MODE = {
  'two-way': 'desktop_daemon',
  'upload-only': 'desktop_staging',
} as const satisfies Record<SyncMode, UploadChannel>;
export type DaemonUploadChannel = (typeof UPLOAD_CHANNEL_BY_SYNC_MODE)[SyncMode];

const SHA256_HEX = /^[0-9a-f]{64}$/;

export function parseAssetId(raw: string): AssetId | null {
  return isSafePathSegment(raw) ? (raw as AssetId) : null;
}

export function parseSha256Hex(raw: string): Sha256Hex | null {
  return SHA256_HEX.test(raw) ? (raw as Sha256Hex) : null;
}

export function sha256Bytes(bytes: Uint8Array): Sha256Hex {
  return createHash('sha256').update(bytes).digest('hex') as Sha256Hex;
}

const EMPTY_SHA256: Sha256Hex = sha256Bytes(new Uint8Array(0));

export function hasContent(sha256: Sha256Hex): boolean {
  return sha256 !== EMPTY_SHA256;
}

export function etagOf(digest: UploadDigest): CloudEtag {
  return formatUploadEtag(digest) as CloudEtag;
}

export function parseCloudEtag(raw: string | null | undefined): CloudEtag | null {
  if (raw === null || raw === undefined) return null;
  return StrongEtagSchema.safeParse(raw).success ? (raw as CloudEtag) : null;
}

export function wholeFileEtag(sha256: Sha256Hex): CloudEtag {
  return etagOf({ kind: 'sha256', value: sha256 });
}

const PRINTABLE_ASCII = /^[ -~]*$/;

export function pathFold(relPath: string): PathFold {
  return (PRINTABLE_ASCII.test(relPath) ? relPath : relPath.normalize('NFC')) as PathFold;
}

export function splitRelPath(relPath: RelPath): { readonly folder: string; readonly name: string } {
  const slash = relPath.lastIndexOf('/');
  return slash < 0
    ? { folder: '', name: relPath }
    : { folder: relPath.slice(0, slash), name: relPath.slice(slash + 1) };
}

export function cloudNameFold(relPath: string): string {
  return pathFold(relPath).toLowerCase();
}

export function cloudEquivalent(a: string, b: string): boolean {
  return cloudNameFold(a) === cloudNameFold(b);
}

export function cloudNameFolds(paths: Iterable<string>): Set<string> {
  const folds = new Set<string>();
  for (const path of paths) {
    const fold = cloudNameFold(path);
    folds.add(fold);
    for (let slash = fold.indexOf('/'); slash > 0; slash = fold.indexOf('/', slash + 1)) {
      folds.add(fold.slice(0, slash));
    }
  }
  return folds;
}

export function isCaseVariant(a: string, b: string): boolean {
  return cloudEquivalent(a, b) && pathFold(a) !== pathFold(b);
}

export function fullCaseFold(name: string): string {
  return foldCase(name);
}

export function isFullCaseVariant(a: string, b: string): boolean {
  return fullCaseFold(a) === fullCaseFold(b) && pathFold(a) !== pathFold(b);
}

export function isLeafFullCaseVariant(a: RelPath, b: RelPath): boolean {
  return (
    isFullCaseVariant(a, b) && pathFold(splitRelPath(a).folder) === pathFold(splitRelPath(b).folder)
  );
}

export function isLeafCaseVariant(a: RelPath, b: RelPath): boolean {
  return (
    isCaseVariant(a, b) && pathFold(splitRelPath(a).folder) === pathFold(splitRelPath(b).folder)
  );
}

interface SplitName {
  readonly dir: string;
  readonly stem: string;
  readonly ext: string;
}

function splitName(relPath: RelPath): SplitName {
  const slash = relPath.lastIndexOf('/');
  const dir = relPath.slice(0, slash + 1);
  const base = relPath.slice(slash + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0
    ? { dir, stem: base.slice(0, dot), ext: base.slice(dot) }
    : { dir, stem: base, ext: '' };
}

const PARK_INFIX = '.sync-park-';
const PARK_ID_LENGTH = 8;
const PARK_MARK_RE = /\.sync-park-[0-9a-f]{8}(?=\.[^./]*$|$)/;

function parkMark(assetId: AssetId): string {
  return assetId.startsWith(RESOURCE_ID_PREFIXES.asset)
    ? uuidFromResourceId('asset', assetId).slice(-PARK_ID_LENGTH)
    : assetId.slice(0, PARK_ID_LENGTH);
}

export function parkingPath(relPath: RelPath, assetId: AssetId): RelPath {
  const { dir, stem, ext } = splitName(relPath);
  return `${dir}${stem}${PARK_INFIX}${parkMark(assetId)}${ext}` as RelPath;
}

export function parkedOriginOf(relPath: RelPath, assetId: AssetId): RelPath | null {
  const slash = relPath.lastIndexOf('/');
  const base = relPath.slice(slash + 1);
  const origin = `${relPath.slice(0, slash + 1)}${base.replace(PARK_MARK_RE, '')}` as RelPath;
  return parkingPath(origin, assetId) === relPath ? origin : null;
}

export function conflictSiblingName(relPath: string, at: Date, actor: string): RelPath {
  return conflictCopyName(relPath, at, actor) as RelPath;
}

export interface StatHints {
  readonly ino: FileId;
  readonly size: number;
  readonly mtimeMs: number;
}

export function sameStatHints(a: StatHints | null, b: StatHints | null): boolean {
  return (
    a !== null && b !== null && a.ino === b.ino && a.size === b.size && a.mtimeMs === b.mtimeMs
  );
}

export interface AssetRecord {
  readonly assetId: AssetId;
  readonly path: RelPath;
  readonly sha256: Sha256Hex | null;
  readonly byteLength?: number;
  readonly etag?: CloudEtag;
  readonly executable?: boolean;
  readonly assetClass?: string;
}

export function isOnInboundFloorPath(relPath: string, storedClass: string | null): boolean {
  return isGitOrSecretInboundPath(relPath, storedClass) || isNeverSyncedInboundPath(relPath);
}

function isServedSkillLinkSlot(relPath: string): boolean {
  return SERVED_SKILL_ROOTS.some(({ root }) => {
    if (relPath === root) return true;
    if (!relPath.startsWith(`${root}/`)) return false;
    const child = relPath.slice(root.length + 1);
    return !child.includes('/') && !isSkillBundlePathWithheld(child);
  });
}

export function isLinkOnInboundFloor(relPath: string): boolean {
  return (
    isGitOrSecretInboundPath(relPath, null) ||
    (isNeverSyncedInboundPath(relPath) && !isServedSkillLinkSlot(relPath))
  );
}

export function isOnInboundFloor(record: AssetRecord): boolean {
  return isOnInboundFloorPath(record.path, record.assetClass ?? null);
}

const refusedInboundVerdicts: Record<HostNameRules, WeakMap<AssetRecord, boolean>> = {
  windows: new WeakMap(),
  posix: new WeakMap(),
};

export function isRefusedInbound(record: AssetRecord, hostNames: HostNameRules): boolean {
  const verdicts = refusedInboundVerdicts[hostNames];
  const known = verdicts.get(record);
  if (known !== undefined) return known;
  const refused = isOnInboundFloor(record) || refusesHostName(record.path, hostNames);
  verdicts.set(record, refused);
  return refused;
}

export const FILE_PERMISSION_BITS = 0o7777;

const EXECUTE_BITS = 0o111;

const OWNER_EXECUTE_BIT = 0o100;

const GROUP_AND_OTHER_READ_BITS = 0o044;

export function executableBitOf(mode: number, platform: NodeJS.Platform): boolean | undefined {
  return platform === 'win32' ? undefined : (mode & EXECUTE_BITS) !== 0;
}

export function carriedMode(mode: number, executable: boolean | undefined): number {
  if (executable === undefined) return mode;
  return executable
    ? mode | OWNER_EXECUTE_BIT | ((mode & GROUP_AND_OTHER_READ_BITS) >> 2)
    : mode & ~EXECUTE_BITS;
}

export interface ListedUpload {
  readonly path: RelPath;
  readonly state: UploadListingState;
}

export interface AssetSettlement {
  readonly assetId: AssetId;
  readonly relPath: RelPath;
  readonly relPathFold: PathFold;
  readonly sha256: Sha256Hex;
  readonly byteLength: number;
  readonly hints: StatHints | null;
  readonly seq: number;
  readonly etag?: CloudEtag;
  readonly cloudPath?: RelPath;
  readonly cloudSpellingUnknown?: true;
}

export const UNKNOWN_CLOUD_SPELLING = '';

export function cloudSpelling(settlement: Pick<AssetSettlement, 'relPath' | 'cloudPath'>): RelPath {
  return settlement.cloudPath ?? settlement.relPath;
}

export function cloudSpelledAs(
  relPath: RelPath,
  cloudPath: RelPath,
): { readonly cloudPath?: RelPath } {
  return pathFold(relPath) === pathFold(cloudPath) ? {} : { cloudPath };
}

export function movedInCloud(
  settlement: Pick<AssetSettlement, 'relPath' | 'cloudPath' | 'cloudSpellingUnknown'>,
  record: Pick<AssetRecord, 'path'>,
): boolean {
  if (settlement.cloudSpellingUnknown === true)
    return !cloudEquivalent(record.path, settlement.relPath);
  return pathFold(record.path) !== pathFold(cloudSpelling(settlement));
}

export type LocalCopy =
  | { readonly relPath: RelPath; readonly state: 'pending' }
  | {
      readonly relPath: RelPath;
      readonly state: 'settled';
      readonly sha256: Sha256Hex;
      readonly etag: CloudEtag;
    };

export function settledEtag(settlement: Pick<AssetSettlement, 'sha256' | 'etag'>): CloudEtag {
  return settlement.etag ?? wholeFileEtag(settlement.sha256);
}

export function sameListedBytes(
  a: Pick<AssetRecord, 'sha256' | 'etag'>,
  b: Pick<AssetRecord, 'sha256' | 'etag'>,
): boolean {
  if (a.sha256 !== null && b.sha256 !== null) return a.sha256 === b.sha256;
  const left = a.etag ?? (a.sha256 === null ? undefined : wholeFileEtag(a.sha256));
  const right = b.etag ?? (b.sha256 === null ? undefined : wholeFileEtag(b.sha256));
  return left === right;
}

export type UploadIntent =
  | { readonly kind: 'mint'; readonly supersedes: AssetId | null }
  | { readonly kind: 'replace'; readonly assetId: AssetId; readonly ifMatch: CloudEtag };

export interface UploadServerPlan {
  readonly uploadId: string;
  readonly mode: UploadMode;
  readonly partSize: number;
  readonly partCount: number;
}

export interface AssetUploadRow {
  readonly relPath: RelPath;
  readonly relPathFold: PathFold;
  readonly cloudName: RelPath;
  readonly intent: UploadIntent;
  readonly idempotencyKey: string;
  readonly sha256: Sha256Hex;
  readonly hints: StatHints;
  readonly server: UploadServerPlan | null;
  readonly partSha256s: ReadonlyMap<number, Sha256Hex>;
  readonly createdMs: number;
  readonly owner?: string;
}

export function startedByAnother(row: AssetUploadRow, principal: string | null): boolean {
  if (principal === null) return false;
  return row.owner === undefined ? row.server !== null : row.owner !== principal;
}

export const UPLOAD_END_MODES = ['abandon', 'discard'] as const;
export type UploadEndMode = (typeof UPLOAD_END_MODES)[number];

export interface AssetOwedEnd {
  readonly uploadId: string;
  readonly owner: string;
  readonly mode: UploadEndMode;
  readonly recordedMs: number;
}

export interface AssetDrainMark {
  readonly relPath: RelPath;
  readonly relPathFold: PathFold;
  readonly hints: StatHints;
  readonly markedMs: number;
}

export const LINK_FIX_TRIGGERS = ['naming', 'suffix-walk', 'kept-both'] as const;
export type LinkFixTrigger = (typeof LINK_FIX_TRIGGERS)[number];

export interface LinkFix {
  readonly to: RelPath;
  readonly trigger: LinkFixTrigger;
}

export interface AssetLink {
  readonly relPath: RelPath;
  readonly relPathFold: PathFold;
  readonly localFold: PathFold;
  readonly localPath: RelPath;
  readonly localHints: StatHints | null;
  readonly sha256: Sha256Hex;
  readonly documentPath: string;
  readonly createdMs: number;
  readonly fix: LinkFix | null;
  readonly removing: boolean;
  readonly pageId?: string;
  readonly notLinkedSinceMs?: number;
}

export type HoldReason =
  | CloudFolderAssetHoldReason
  | 'permission'
  | 'path-refused'
  | 'name-clash'
  | 'cloud-rejected';

export type HoldSubject =
  | { readonly kind: 'path'; readonly fold: PathFold }
  | { readonly kind: 'asset'; readonly assetId: AssetId };

export const DEFAULT_CHURN_ATTEMPTS = 5;

export type Fingerprint =
  | { readonly kind: 'spelling' }
  | { readonly kind: 'bytes'; readonly sha256: Sha256Hex }
  | { readonly kind: 'stat'; readonly hints: StatHints }
  | { readonly kind: 'name'; readonly path: RelPath; readonly failedCheck?: CloudCopyCheck }
  | { readonly kind: 'clash'; readonly path: RelPath; readonly clashesWith: RelPath }
  | {
      readonly kind: 'record';
      readonly sha256: Sha256Hex | null;
      readonly etag?: CloudEtag;
      readonly path: RelPath;
      readonly failedCheck?: CloudCopyCheck;
    }
  | {
      readonly kind: 'rename';
      readonly sha256: Sha256Hex | null;
      readonly etag?: CloudEtag;
      readonly path: RelPath;
    }
  | { readonly kind: 'uploader' }
  | { readonly kind: 'churn'; readonly lastSyncedMs: number | null; readonly attempts: number };

export interface AssetHold {
  readonly subject: HoldSubject;
  readonly relPath: RelPath;
  readonly reason: HoldReason;
  readonly fingerprint: Fingerprint;
  readonly firstSeenMs: number;
}

export interface HeldStuckFacts {
  readonly automaticRecheck?: 'background';
  readonly clashesWith?: string;
  readonly lastSyncedAt?: number | null;
  readonly failedCheck?: CloudCopyCheck;
}

export function heldStuckFacts(fingerprint: Fingerprint): HeldStuckFacts {
  switch (fingerprint.kind) {
    case 'clash':
      return { clashesWith: fingerprint.clashesWith };
    case 'churn':
      return { lastSyncedAt: fingerprint.lastSyncedMs, automaticRecheck: 'background' };
    case 'spelling':
      return { automaticRecheck: 'background' };
    case 'name':
    case 'record':
      return fingerprint.failedCheck === undefined ? {} : { failedCheck: fingerprint.failedCheck };
    default:
      return {};
  }
}

export function recordFingerprint(record: AssetRecord, failedCheck?: CloudCopyCheck): Fingerprint {
  return {
    kind: 'record',
    sha256: record.sha256,
    path: record.path,
    ...(record.sha256 === null && record.etag !== undefined ? { etag: record.etag } : {}),
    ...(failedCheck === undefined ? {} : { failedCheck }),
  };
}

export function renameFingerprint(record: AssetRecord): Fingerprint {
  return {
    kind: 'rename',
    sha256: record.sha256,
    path: record.path,
    ...(record.sha256 === null && record.etag !== undefined ? { etag: record.etag } : {}),
  };
}

export type DivergenceCause = 'download' | 'replace-stale' | 'materialize-occupied';

export interface AssetDivergence {
  readonly assetId: AssetId;
  readonly localSha256: Sha256Hex;
  readonly siblingRelPath: RelPath;
  readonly cloudSha256: Sha256Hex;
  readonly cause: DivergenceCause;
  readonly createdMs: number;
}

export type AssetNoticeReason = CloudFolderAssetNoticeReason;
