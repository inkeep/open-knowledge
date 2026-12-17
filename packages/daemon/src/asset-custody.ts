import type { DatabaseSync, SQLOutputValue, StatementSync } from 'node:sqlite';
import type { CloudCopyCheck } from '@inkeep/openknowledge-core/desktop-bridge';
import type { UploadLimits, UploadMode } from '@inkeep/openknowledge-core/uploads';
import {
  type AssetDivergence,
  type AssetDrainMark,
  type AssetHold,
  type AssetId,
  type AssetLink,
  type AssetOwedEnd,
  type AssetSettlement,
  type AssetUploadRow,
  type CloudEtag,
  cloudSpelledAs,
  DEFAULT_CHURN_ATTEMPTS,
  type DivergenceCause,
  type Fingerprint,
  type HoldReason,
  type HoldSubject,
  LINK_FIX_TRIGGERS,
  type LinkFix,
  type LinkFixTrigger,
  type PathFold,
  parseCloudEtag,
  parseSha256Hex,
  pathFold,
  type RelPath,
  type Sha256Hex,
  type StatHints,
  UNKNOWN_CLOUD_SPELLING,
  UPLOAD_END_MODES,
  type UploadEndMode,
  type UploadIntent,
  type UploadServerPlan,
  wholeFileEtag,
} from './asset-model.ts';
import { type FileId, fileIdsAsText, optFileId, parseFileId, reqFileId } from './file-id.ts';

export interface AssetClaim {
  readonly assetId: AssetId;
  readonly relPath: RelPath;
  readonly sha256: Sha256Hex;
  readonly byteLength: number;
  readonly etag?: CloudEtag;
  readonly cloudPath?: RelPath;
}

export interface SettledBytes {
  readonly sha256: Sha256Hex;
  readonly byteLength: number;
  readonly hints: StatHints;
  readonly etag?: CloudEtag;
}

export type NewUpload = Omit<AssetUploadRow, 'relPathFold' | 'server' | 'partSha256s'>;

export type SettlementInput = Omit<AssetSettlement, 'relPathFold' | 'seq'>;

export type LinkInput = Pick<
  AssetLink,
  'relPath' | 'documentPath' | 'createdMs' | 'sha256' | 'pageId'
> & {
  readonly localHints?: StatHints;
};

export interface DivergenceOpening {
  readonly divergence: AssetDivergence;
  readonly opened: boolean;
}

type Row = Record<string, SQLOutputValue>;

const HOLD_REASONS: Record<HoldReason, true> = {
  'too-large': true,
  'unsupported-file': true,
  'name-refused': true,
  'cloud-rejected': true,
  'reserved-path': true,
  'cloud-copy-damaged': true,
  'cloud-redirected': true,
  'empty-file': true,
  'local-copy-damaged': true,
  'cloud-removed-by-member': true,
  'cloud-folder-deleted': true,
  'not-uploader': true,
  'lost-access': true,
  'changes-too-often': true,
  permission: true,
  'path-refused': true,
  'name-clash': true,
};

const CLOUD_COPY_CHECKS: Record<CloudCopyCheck, true> = {
  'download-digest-mismatch': true,
  'download-not-found': true,
  'upload-digest-mismatch': true,
};

const DIVERGENCE_CAUSES: Record<DivergenceCause, true> = {
  download: true,
  'replace-stale': true,
  'materialize-occupied': true,
};

const SETTLEMENT_COLUMNS =
  'asset_id, rel_path, rel_path_fold, sha256, byte_length, inode, size, file_modified_at, seq, etag, cloud_path';
const UPLOAD_COLUMNS = `rel_path_fold, rel_path, cloud_name, replace_asset_id, if_match, supersedes,
  idempotency_key, upload_id, mode, part_size, part_count, part_sha256s, sha256, inode, size,
  file_modified_at, created_at, owner`;
const UPLOAD_MODES: Record<UploadMode, true> = { single: true, parts: true };
const HOLD_COLUMNS = 'subject, rel_path, reason, fingerprint, first_seen_at';
const LINK_COLUMNS = `rel_path, rel_path_fold, doc_name, created_at, local_fold, local_path, local_inode,
  local_size, local_file_modified_at, sha256, fix_to, fix_trigger, removing, page_id, not_linked_since`;
const LINK_INPUT_COLUMNS = `rel_path, rel_path_fold, doc_name, created_at, local_fold, local_path, local_inode,
  local_size, local_file_modified_at, sha256, page_id`;
const DRAIN_MARK_COLUMNS = 'rel_path_fold, rel_path, inode, size, file_modified_at, marked_at';
const SETTLEMENT_READ = fileIdsAsText(SETTLEMENT_COLUMNS);
const UPLOAD_READ = fileIdsAsText(UPLOAD_COLUMNS);
const LINK_READ = fileIdsAsText(LINK_COLUMNS);
const UNRESOLVED_NAME = '//unresolved/*';
const RESOLVED_LINKS = `workspace_id = ? AND doc_name NOT GLOB '${UNRESOLVED_NAME}'`;
const DRAIN_MARK_READ = fileIdsAsText(DRAIN_MARK_COLUMNS);
const OWED_END_COLUMNS = 'upload_id, owner, mode, recorded_at';
const UPLOAD_END_MODE_SET: ReadonlySet<string> = new Set(UPLOAD_END_MODES);
const DIVERGENCE_COLUMNS =
  'asset_id, local_sha256, sibling_rel_path, cloud_sha256, cause, created_at';
const UPLOAD_LIMITS_COLUMNS = 'max_size, single_part_max_size, part_size, max_concurrent_parts';

interface SettlementSnapshot {
  readonly workspaceId: string;
  readonly writes: number;
  readonly dataVersion: number;
  readonly rows: readonly AssetSettlement[];
}

export class AssetCustody {
  readonly #db: DatabaseSync;
  readonly #stmts = new Map<string, StatementSync>();
  #settlementWrites = 0;
  #snapshot: SettlementSnapshot | null = null;

  constructor(db: DatabaseSync) {
    this.#db = db;
  }

  settlements(workspaceId: string): readonly AssetSettlement[] {
    if (this.#db.isTransaction) return this.#readSettlements(workspaceId);
    const dataVersion = reqNumber(this.#prep('PRAGMA data_version').get()?.data_version ?? null);
    const known = this.#snapshot;
    if (
      known?.workspaceId === workspaceId &&
      known.writes === this.#settlementWrites &&
      known.dataVersion === dataVersion
    ) {
      return known.rows;
    }
    const writes = this.#settlementWrites;
    const rows = Object.freeze(this.#readSettlements(workspaceId));
    this.#snapshot = { workspaceId, writes, dataVersion, rows };
    return rows;
  }

  #readSettlements(workspaceId: string): AssetSettlement[] {
    return this.#prep(
      `SELECT ${SETTLEMENT_READ} FROM asset_custody WHERE workspace_id = ? ORDER BY asset_id`,
    )
      .all(workspaceId)
      .map(toSettlement);
  }

  byAssetId(workspaceId: string, assetId: AssetId): AssetSettlement | null {
    const row = this.#prep(
      `SELECT ${SETTLEMENT_READ} FROM asset_custody WHERE workspace_id = ? AND asset_id = ?`,
    ).get(workspaceId, assetId);
    return row === undefined ? null : toSettlement(row);
  }

  byFold(workspaceId: string, fold: PathFold): AssetSettlement | null {
    const row = this.#prep(
      `SELECT ${SETTLEMENT_READ} FROM asset_custody
       WHERE workspace_id = ? AND rel_path_fold = ? ORDER BY asset_id LIMIT 1`,
    ).get(workspaceId, fold);
    return row === undefined ? null : toSettlement(row);
  }

  byInode(workspaceId: string, ino: FileId): AssetSettlement[] {
    return this.#prep(
      `SELECT ${SETTLEMENT_READ} FROM asset_custody
       WHERE workspace_id = ? AND inode = ? ORDER BY asset_id`,
    )
      .all(workspaceId, ino)
      .map(toSettlement);
  }

  bySha256(workspaceId: string, sha256: Sha256Hex): AssetSettlement[] {
    return this.#prep(
      `SELECT ${SETTLEMENT_READ} FROM asset_custody
       WHERE workspace_id = ? AND sha256 = ? ORDER BY asset_id`,
    )
      .all(workspaceId, sha256)
      .map(toSettlement);
  }

  claim(workspaceId: string, claim: AssetClaim): AssetSettlement {
    const current = this.byAssetId(workspaceId, claim.assetId);
    if (
      current !== null &&
      current.hints === null &&
      current.relPath === claim.relPath &&
      current.sha256 === claim.sha256 &&
      current.byteLength === claim.byteLength &&
      current.etag === withOwnEtag(claim).etag &&
      current.cloudPath === spelledFor(claim).cloudPath
    ) {
      return current;
    }
    return this.#write(workspaceId, {
      ...claim,
      relPathFold: pathFold(claim.relPath),
      hints: null,
      seq: (current?.seq ?? 0) + 1,
    });
  }

  confirm(workspaceId: string, assetId: AssetId, hints: StatHints): AssetSettlement | null {
    return this.#revise(workspaceId, assetId, (current) => ({ ...current, hints }));
  }

  move(workspaceId: string, assetId: AssetId, relPath: RelPath): AssetSettlement | null {
    return this.#revise(
      workspaceId,
      assetId,
      ({ cloudPath: _prior, cloudSpellingUnknown: _unknown, ...current }) => ({
        ...current,
        relPath,
        relPathFold: pathFold(relPath),
      }),
    );
  }

  adoptCloudSpelling(
    workspaceId: string,
    assetId: AssetId,
    cloudPath: RelPath,
  ): AssetSettlement | null {
    return this.#revise(
      workspaceId,
      assetId,
      ({ cloudPath: _prior, cloudSpellingUnknown: _unknown, ...current }) => ({
        ...current,
        ...cloudSpelledAs(current.relPath, cloudPath),
      }),
    );
  }

  settleBytes(
    workspaceId: string,
    assetId: AssetId,
    settled: SettledBytes,
  ): AssetSettlement | null {
    return this.#revise(workspaceId, assetId, ({ etag: _prior, ...current }) => ({
      ...current,
      ...settled,
    }));
  }

  settle(workspaceId: string, row: SettlementInput): AssetSettlement {
    const current = this.byAssetId(workspaceId, row.assetId);
    return this.#write(workspaceId, {
      ...row,
      relPathFold: pathFold(row.relPath),
      seq: (current?.seq ?? 0) + 1,
    });
  }

  forget(workspaceId: string, assetId: AssetId): void {
    this.#transaction(() => {
      this.#settlementWrites++;
      this.#prep('DELETE FROM asset_custody WHERE workspace_id = ? AND asset_id = ?').run(
        workspaceId,
        assetId,
      );
      this.#closeDivergences(workspaceId, assetId);
    });
  }

  holds(workspaceId: string): AssetHold[] {
    return this.#prep(
      `SELECT ${HOLD_COLUMNS} FROM asset_hold WHERE workspace_id = ? ORDER BY subject`,
    )
      .all(workspaceId)
      .map(toHold);
  }

  holdFor(workspaceId: string, subject: HoldSubject): AssetHold | null {
    const row = this.#prep(
      `SELECT ${HOLD_COLUMNS} FROM asset_hold WHERE workspace_id = ? AND subject = ?`,
    ).get(workspaceId, subjectKey(subject));
    return row === undefined ? null : toHold(row);
  }

  openHold(workspaceId: string, hold: AssetHold): AssetHold {
    this.#prep(
      `INSERT INTO asset_hold (workspace_id, subject, rel_path, reason, fingerprint, first_seen_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, subject)
       DO UPDATE SET rel_path = excluded.rel_path, reason = excluded.reason,
         fingerprint = excluded.fingerprint`,
    ).run(
      workspaceId,
      subjectKey(hold.subject),
      hold.relPath,
      hold.reason,
      JSON.stringify(hold.fingerprint),
      hold.firstSeenMs,
    );
    const stored = this.holdFor(workspaceId, hold.subject);
    if (stored === null) throw new Error('asset custody: hold vanished during its own write');
    return stored;
  }

  releaseHold(workspaceId: string, subject: HoldSubject): void {
    this.#prep('DELETE FROM asset_hold WHERE workspace_id = ? AND subject = ?').run(
      workspaceId,
      subjectKey(subject),
    );
  }

  recordPageDemotion(workspaceId: string, relPath: RelPath, nowMs: number): void {
    this.#prep(
      `INSERT INTO page_demotion (workspace_id, rel_path_fold, rel_path, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(workspace_id, rel_path_fold)
       DO UPDATE SET rel_path = excluded.rel_path, created_at = excluded.created_at`,
    ).run(workspaceId, pathFold(relPath), relPath, nowMs);
  }

  demotesPageAt(workspaceId: string, fold: PathFold): boolean {
    return (
      this.#prep(
        'SELECT 1 AS found FROM page_demotion WHERE workspace_id = ? AND rel_path_fold = ?',
      ).get(workspaceId, fold) !== undefined
    );
  }

  forgetPageDemotion(workspaceId: string, fold: PathFold): void {
    this.#prep('DELETE FROM page_demotion WHERE workspace_id = ? AND rel_path_fold = ?').run(
      workspaceId,
      fold,
    );
  }

  uploadLimits(workspaceId: string): UploadLimits | null {
    const row = this.#prep(
      `SELECT ${UPLOAD_LIMITS_COLUMNS} FROM asset_upload_limits WHERE workspace_id = ?`,
    ).get(workspaceId);
    return row === undefined ? null : toUploadLimits(row);
  }

  recordUploadLimits(workspaceId: string, limits: UploadLimits): void {
    this.#prep(
      `INSERT INTO asset_upload_limits (workspace_id, ${UPLOAD_LIMITS_COLUMNS})
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id)
       DO UPDATE SET max_size = excluded.max_size,
         single_part_max_size = excluded.single_part_max_size, part_size = excluded.part_size,
         max_concurrent_parts = excluded.max_concurrent_parts`,
    ).run(
      workspaceId,
      limits.maxSize,
      limits.singlePartMaxSize,
      limits.partSize,
      limits.maxConcurrentParts,
    );
  }

  divergences(workspaceId: string): AssetDivergence[] {
    return this.#prep(
      `SELECT ${DIVERGENCE_COLUMNS} FROM asset_divergence
       WHERE workspace_id = ? ORDER BY asset_id, local_sha256`,
    )
      .all(workspaceId)
      .map(toDivergence);
  }

  openDivergence(workspaceId: string, divergence: AssetDivergence): DivergenceOpening {
    const inserted = this.#prep(
      `INSERT INTO asset_divergence
         (workspace_id, asset_id, local_sha256, sibling_rel_path, cloud_sha256, cause, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, asset_id, local_sha256) DO NOTHING`,
    ).run(
      workspaceId,
      divergence.assetId,
      divergence.localSha256,
      divergence.siblingRelPath,
      divergence.cloudSha256,
      divergence.cause,
      divergence.createdMs,
    );
    const row = this.#prep(
      `SELECT ${DIVERGENCE_COLUMNS} FROM asset_divergence
       WHERE workspace_id = ? AND asset_id = ? AND local_sha256 = ?`,
    ).get(workspaceId, divergence.assetId, divergence.localSha256);
    if (row === undefined) {
      throw new Error('asset custody: divergence vanished during its own write');
    }
    return { divergence: toDivergence(row), opened: Number(inserted.changes) === 1 };
  }

  dropDivergence(workspaceId: string, assetId: AssetId, localSha256: Sha256Hex): void {
    this.#prep(
      'DELETE FROM asset_divergence WHERE workspace_id = ? AND asset_id = ? AND local_sha256 = ?',
    ).run(workspaceId, assetId, localSha256);
  }

  #closeDivergences(workspaceId: string, assetId: AssetId): void {
    this.#prep('DELETE FROM asset_divergence WHERE workspace_id = ? AND asset_id = ?').run(
      workspaceId,
      assetId,
    );
  }

  uploads(workspaceId: string): AssetUploadRow[] {
    return this.#prep(
      `SELECT ${UPLOAD_READ} FROM asset_upload
       WHERE workspace_id = ? ORDER BY created_at, rel_path_fold`,
    )
      .all(workspaceId)
      .map(toUpload);
  }

  uploadAt(workspaceId: string, fold: PathFold): AssetUploadRow | null {
    const row = this.#prep(
      `SELECT ${UPLOAD_READ} FROM asset_upload WHERE workspace_id = ? AND rel_path_fold = ?`,
    ).get(workspaceId, fold);
    return row === undefined ? null : toUpload(row);
  }

  openUpload(workspaceId: string, upload: NewUpload): AssetUploadRow {
    const { intent } = upload;
    this.#prep(
      `INSERT INTO asset_upload (workspace_id, ${UPLOAD_COLUMNS})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, '{}', ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, rel_path_fold) DO UPDATE SET
         rel_path = excluded.rel_path, cloud_name = excluded.cloud_name,
         replace_asset_id = excluded.replace_asset_id, if_match = excluded.if_match,
         supersedes = excluded.supersedes, idempotency_key = excluded.idempotency_key,
         upload_id = NULL, mode = NULL, part_size = NULL, part_count = NULL, part_sha256s = '{}',
         sha256 = excluded.sha256, inode = excluded.inode, size = excluded.size,
         file_modified_at = excluded.file_modified_at, created_at = excluded.created_at, owner = excluded.owner`,
    ).run(
      workspaceId,
      pathFold(upload.relPath),
      upload.relPath,
      upload.cloudName,
      intent.kind === 'replace' ? intent.assetId : null,
      intent.kind === 'replace' ? intent.ifMatch : null,
      intent.kind === 'mint' ? intent.supersedes : null,
      upload.idempotencyKey,
      upload.sha256,
      upload.hints.ino,
      upload.hints.size,
      upload.hints.mtimeMs,
      upload.createdMs,
      upload.owner ?? null,
    );
    const stored = this.uploadAt(workspaceId, pathFold(upload.relPath));
    if (stored === null) throw new Error('asset custody: upload vanished during its own write');
    return stored;
  }

  uploadCreated(
    workspaceId: string,
    fold: PathFold,
    idempotencyKey: string,
    server: UploadServerPlan,
    cloudName: RelPath,
  ): AssetUploadRow | null {
    this.#prep(
      `UPDATE asset_upload SET upload_id = ?, mode = ?, part_size = ?, part_count = ?,
         cloud_name = ?
       WHERE workspace_id = ? AND rel_path_fold = ? AND idempotency_key = ?`,
    ).run(
      server.uploadId,
      server.mode,
      server.partSize,
      server.partCount,
      cloudName,
      workspaceId,
      fold,
      idempotencyKey,
    );
    return this.uploadAt(workspaceId, fold);
  }

  partReceived(
    workspaceId: string,
    fold: PathFold,
    uploadId: string,
    partNumber: number,
    sha256: Sha256Hex,
  ): void {
    this.#transaction(() => {
      const current = this.uploadAt(workspaceId, fold);
      if (current?.server?.uploadId !== uploadId) return;
      const parts = new Map(current.partSha256s);
      parts.set(partNumber, sha256);
      this.#prep(
        'UPDATE asset_upload SET part_sha256s = ? WHERE workspace_id = ? AND rel_path_fold = ?',
      ).run(JSON.stringify(Object.fromEntries(parts)), workspaceId, fold);
    });
  }

  rekeyUpload(workspaceId: string, fold: PathFold, idempotencyKey: string): void {
    this.#prep(
      `UPDATE asset_upload SET idempotency_key = ?, upload_id = NULL, mode = NULL,
         part_size = NULL, part_count = NULL, part_sha256s = '{}'
       WHERE workspace_id = ? AND rel_path_fold = ?`,
    ).run(idempotencyKey, workspaceId, fold);
  }

  claimUpload(workspaceId: string, fold: PathFold, owner: string): void {
    this.#prep(
      `UPDATE asset_upload SET owner = ?
       WHERE workspace_id = ? AND rel_path_fold = ? AND owner IS NULL`,
    ).run(owner, workspaceId, fold);
  }

  adoptUploads(workspaceId: string, owner: string): number {
    const { changes } = this.#prep(
      `UPDATE asset_upload SET owner = ?
       WHERE workspace_id = ? AND owner IS NULL AND upload_id IS NULL`,
    ).run(owner, workspaceId);
    return Number(changes);
  }

  dropUpload(workspaceId: string, fold: PathFold): void {
    this.#prep('DELETE FROM asset_upload WHERE workspace_id = ? AND rel_path_fold = ?').run(
      workspaceId,
      fold,
    );
  }

  unresolvedLinks(
    workspaceId: string,
  ): Pick<AssetLink, 'relPathFold' | 'localFold' | 'removing'>[] {
    return this.#prep(
      `SELECT rel_path_fold, local_fold, removing FROM asset_link
       WHERE workspace_id = ? AND doc_name GLOB '${UNRESOLVED_NAME}'`,
    )
      .all(workspaceId)
      .map((row) => ({
        relPathFold: reqString(row.rel_path_fold) as PathFold,
        localFold: reqString(row.local_fold) as PathFold,
        removing: reqNumber(row.removing) === 1,
      }));
  }

  links(workspaceId: string): AssetLink[] {
    return this.#prep(
      `SELECT ${LINK_READ} FROM asset_link
       WHERE ${RESOLVED_LINKS} ORDER BY rel_path_fold, doc_name`,
    )
      .all(workspaceId)
      .map(toLink);
  }

  linksAt(workspaceId: string, fold: PathFold): AssetLink[] {
    return this.#prep(
      `SELECT ${LINK_READ} FROM asset_link
       WHERE ${RESOLVED_LINKS} AND rel_path_fold = ? ORDER BY doc_name`,
    )
      .all(workspaceId, fold)
      .map(toLink);
  }

  linksOf(workspaceId: string, fold: PathFold): AssetLink[] {
    return this.#prep(
      `SELECT ${LINK_READ} FROM asset_link
       WHERE ${RESOLVED_LINKS} AND (rel_path_fold = ? OR local_fold = ?)
       ORDER BY rel_path_fold, doc_name`,
    )
      .all(workspaceId, fold, fold)
      .map(toLink);
  }

  linkAt(workspaceId: string, fold: PathFold, documentPath: string): AssetLink | null {
    const row = this.#prep(
      `SELECT ${LINK_READ} FROM asset_link
       WHERE ${RESOLVED_LINKS} AND rel_path_fold = ? AND doc_name = ?`,
    ).get(workspaceId, fold, documentPath);
    return row === undefined ? null : toLink(row);
  }

  pendingLinkFixes(workspaceId: string): AssetLink[] {
    return this.#prep(
      `SELECT ${LINK_READ} FROM asset_link
       WHERE ${RESOLVED_LINKS} AND fix_to IS NOT NULL AND removing = 0
       ORDER BY created_at, rel_path_fold, doc_name`,
    )
      .all(workspaceId)
      .map(toLink);
  }

  idleLinks(workspaceId: string, recordedBeforeMs: number): AssetLink[] {
    return this.#prep(
      `SELECT ${LINK_READ} FROM asset_link
       WHERE ${RESOLVED_LINKS} AND fix_to IS NULL AND removing = 0 AND created_at <= ?
       ORDER BY created_at, rel_path_fold, doc_name`,
    )
      .all(workspaceId, recordedBeforeMs)
      .map(toLink);
  }

  pendingLinkRemovals(workspaceId: string): AssetLink[] {
    return this.#prep(
      `SELECT ${LINK_READ} FROM asset_link
       WHERE ${RESOLVED_LINKS} AND removing = 1
       ORDER BY created_at, rel_path_fold, doc_name`,
    )
      .all(workspaceId)
      .map(toLink);
  }

  recordLink(workspaceId: string, link: LinkInput): AssetLink {
    const fold = pathFold(link.relPath);
    this.#prep(
      `INSERT INTO asset_link (workspace_id, ${LINK_INPUT_COLUMNS})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, rel_path_fold, doc_name) DO UPDATE SET
         rel_path = excluded.rel_path,
         page_id = coalesce(excluded.page_id, asset_link.page_id),
         not_linked_since = NULL,
         local_fold = excluded.local_fold,
         local_path = excluded.local_path,
         local_inode = excluded.local_inode,
         local_size = excluded.local_size,
         local_file_modified_at = excluded.local_file_modified_at,
         created_at = CASE asset_link.sha256
           WHEN excluded.sha256 THEN asset_link.created_at ELSE excluded.created_at END,
         fix_to = CASE WHEN asset_link.removing = 1 OR asset_link.sha256 <> excluded.sha256
           THEN NULL ELSE asset_link.fix_to END,
         fix_trigger = CASE WHEN asset_link.removing = 1 OR asset_link.sha256 <> excluded.sha256
           THEN NULL ELSE asset_link.fix_trigger END,
         sha256 = excluded.sha256,
         removing = 0`,
    ).run(
      workspaceId,
      link.relPath,
      fold,
      link.documentPath,
      link.createdMs,
      fold,
      link.relPath,
      link.localHints?.ino ?? null,
      link.localHints?.size ?? null,
      link.localHints?.mtimeMs ?? null,
      link.sha256,
      link.pageId ?? null,
    );
    const stored = this.linkAt(workspaceId, fold, link.documentPath);
    if (stored === null) throw new Error('asset custody: link vanished during its own write');
    return stored;
  }

  planLinkFix(
    workspaceId: string,
    fold: PathFold,
    documentPath: string,
    fix: LinkFix | null,
  ): void {
    this.#prep(
      `UPDATE asset_link SET fix_to = ?, fix_trigger = ?
       WHERE ${RESOLVED_LINKS} AND rel_path_fold = ? AND doc_name = ?`,
    ).run(fix?.to ?? null, fix?.trigger ?? null, workspaceId, fold, documentPath);
  }

  markNotLinked(
    workspaceId: string,
    fold: PathFold,
    documentPath: string,
    atMs: number,
  ): number | null {
    this.#prep(
      `UPDATE asset_link SET not_linked_since = coalesce(not_linked_since, ?)
       WHERE ${RESOLVED_LINKS} AND rel_path_fold = ? AND doc_name = ?`,
    ).run(atMs, workspaceId, fold, documentPath);
    return this.linkAt(workspaceId, fold, documentPath)?.notLinkedSinceMs ?? null;
  }

  moveLink(
    workspaceId: string,
    fold: PathFold,
    documentPath: string,
    relPath: RelPath,
    fix: LinkFix | null,
  ): void {
    this.#transaction(() => {
      const current = this.linkAt(workspaceId, fold, documentPath);
      if (current === null) return;
      this.#rekeyLink(workspaceId, current, relPath, documentPath, fix);
    });
  }

  movePageLink(
    workspaceId: string,
    fold: PathFold,
    documentPath: string,
    toDocumentPath: string,
  ): void {
    this.#transaction(() => {
      const current = this.linkAt(workspaceId, fold, documentPath);
      if (current === null) return;
      this.#rekeyLink(workspaceId, current, current.relPath, toDocumentPath, current.fix);
    });
  }

  #rekeyLink(
    workspaceId: string,
    current: AssetLink,
    relPath: RelPath,
    documentPath: string,
    fix: LinkFix | null,
  ): void {
    this.dropLink(workspaceId, current.relPathFold, current.documentPath);
    this.#prep(
      `INSERT INTO asset_link (workspace_id, ${LINK_COLUMNS})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, rel_path_fold, doc_name) DO UPDATE SET
         rel_path = excluded.rel_path,
         fix_to = coalesce(excluded.fix_to, asset_link.fix_to),
         fix_trigger = coalesce(excluded.fix_trigger, asset_link.fix_trigger),
         removing = max(excluded.removing, asset_link.removing),
         page_id = coalesce(asset_link.page_id, excluded.page_id),
         not_linked_since = coalesce(
           min(asset_link.not_linked_since, excluded.not_linked_since),
           asset_link.not_linked_since, excluded.not_linked_since)`,
    ).run(
      workspaceId,
      relPath,
      pathFold(relPath),
      documentPath,
      current.createdMs,
      current.localFold,
      current.localPath,
      current.localHints?.ino ?? null,
      current.localHints?.size ?? null,
      current.localHints?.mtimeMs ?? null,
      current.sha256,
      fix?.to ?? null,
      fix?.trigger ?? null,
      current.removing ? 1 : 0,
      current.pageId ?? null,
      current.notLinkedSinceMs ?? null,
    );
  }

  dropLink(workspaceId: string, fold: PathFold, documentPath: string): void {
    this.#prep(
      `DELETE FROM asset_link WHERE ${RESOLVED_LINKS} AND rel_path_fold = ? AND doc_name = ?`,
    ).run(workspaceId, fold, documentPath);
  }

  dropLinks(workspaceId: string, fold: PathFold, documentPaths: readonly string[]): void {
    this.#transaction(() => {
      for (const documentPath of documentPaths) this.dropLink(workspaceId, fold, documentPath);
    });
  }

  markLinksRemoved(workspaceId: string, fold: PathFold, sha256: Sha256Hex): number {
    return Number(
      this.#prep(
        `UPDATE asset_link SET removing = 1
         WHERE workspace_id = ? AND (rel_path_fold = ? OR local_fold = ?) AND sha256 = ?`,
      ).run(workspaceId, fold, fold, sha256).changes,
    );
  }

  linkDigests(workspaceId: string, fold: PathFold): Sha256Hex[] {
    return this.#prep(
      `SELECT DISTINCT sha256 FROM asset_link
       WHERE workspace_id = ? AND (rel_path_fold = ? OR local_fold = ?)`,
    )
      .all(workspaceId, fold, fold)
      .map((row) => reqSha(row.sha256));
  }

  cancelLinkFixes(workspaceId: string, fold: PathFold): void {
    this.#prep(
      `UPDATE asset_link SET fix_to = NULL, fix_trigger = NULL
       WHERE ${RESOLVED_LINKS} AND (rel_path_fold = ? OR local_fold = ?) AND removing = 0`,
    ).run(workspaceId, fold, fold);
  }

  relocateLinks(
    workspaceId: string,
    links: readonly Pick<AssetLink, 'relPathFold' | 'documentPath'>[],
    to: RelPath,
  ): void {
    this.#transaction(() => {
      for (const link of links) {
        this.#prep(
          `UPDATE asset_link SET local_fold = ?, local_path = ?
           WHERE ${RESOLVED_LINKS} AND rel_path_fold = ? AND doc_name = ?`,
        ).run(pathFold(to), to, workspaceId, link.relPathFold, link.documentPath);
      }
    });
  }

  linksInLineage(workspaceId: string): AssetLink[] {
    return this.#prep(
      `SELECT ${LINK_READ} FROM asset_link
       WHERE ${RESOLVED_LINKS} AND local_inode IS NOT NULL
       ORDER BY local_fold, doc_name`,
    )
      .all(workspaceId)
      .map(toLink);
  }

  followLinkHints(workspaceId: string, localFold: PathFold, hints: StatHints): void {
    this.#prep(
      `UPDATE asset_link SET local_inode = ?, local_size = ?, local_file_modified_at = ?
       WHERE ${RESOLVED_LINKS} AND local_fold = ? AND local_inode IS NOT NULL`,
    ).run(hints.ino, hints.size, hints.mtimeMs, workspaceId, localFold);
  }

  forgetLinkHints(workspaceId: string, localFold: PathFold, unless?: StatHints): void {
    if (unless === undefined) {
      this.#prep(
        `UPDATE asset_link SET local_inode = NULL, local_size = NULL, local_file_modified_at = NULL
         WHERE ${RESOLVED_LINKS} AND local_fold = ? AND local_inode IS NOT NULL`,
      ).run(workspaceId, localFold);
      return;
    }
    this.#prep(
      `UPDATE asset_link SET local_inode = NULL, local_size = NULL, local_file_modified_at = NULL
       WHERE ${RESOLVED_LINKS} AND local_fold = ? AND local_inode IS NOT NULL
         AND NOT (local_inode = ? AND local_size = ? AND local_file_modified_at = ?)`,
    ).run(workspaceId, localFold, unless.ino, unless.size, unless.mtimeMs);
  }

  drainMarks(workspaceId: string): AssetDrainMark[] {
    return this.#prep(
      `SELECT ${DRAIN_MARK_READ} FROM asset_drain_mark
       WHERE workspace_id = ? ORDER BY marked_at, rel_path_fold`,
    )
      .all(workspaceId)
      .map(toDrainMark);
  }

  drainMarkAt(workspaceId: string, fold: PathFold): AssetDrainMark | null {
    const row = this.#prep(
      `SELECT ${DRAIN_MARK_READ} FROM asset_drain_mark
       WHERE workspace_id = ? AND rel_path_fold = ?`,
    ).get(workspaceId, fold);
    return row === undefined ? null : toDrainMark(row);
  }

  markDrain(workspaceId: string, mark: Omit<AssetDrainMark, 'relPathFold'>): AssetDrainMark {
    const fold = pathFold(mark.relPath);
    this.#prep(
      `INSERT INTO asset_drain_mark (workspace_id, ${DRAIN_MARK_COLUMNS})
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, rel_path_fold) DO NOTHING`,
    ).run(
      workspaceId,
      fold,
      mark.relPath,
      mark.hints.ino,
      mark.hints.size,
      mark.hints.mtimeMs,
      mark.markedMs,
    );
    const stored = this.drainMarkAt(workspaceId, fold);
    if (stored === null) throw new Error('asset custody: drain mark vanished during its own write');
    return stored;
  }

  clearDrainMark(workspaceId: string, fold: PathFold): void {
    this.#prep('DELETE FROM asset_drain_mark WHERE workspace_id = ? AND rel_path_fold = ?').run(
      workspaceId,
      fold,
    );
  }

  owedEnds(workspaceId: string, owner: string): AssetOwedEnd[] {
    return this.#prep(
      `SELECT ${OWED_END_COLUMNS} FROM asset_owed_end
       WHERE workspace_id = ? AND owner = ? ORDER BY recorded_at, upload_id`,
    )
      .all(workspaceId, owner)
      .map(toOwedEnd);
  }

  recordOwedEnd(workspaceId: string, end: AssetOwedEnd): AssetOwedEnd {
    this.#prep(
      `INSERT INTO asset_owed_end (workspace_id, ${OWED_END_COLUMNS}) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, upload_id) DO UPDATE SET
         mode = CASE asset_owed_end.mode WHEN 'discard' THEN 'discard' ELSE excluded.mode END`,
    ).run(workspaceId, end.uploadId, end.owner, end.mode, end.recordedMs);
    const row = this.#prep(
      `SELECT ${OWED_END_COLUMNS} FROM asset_owed_end WHERE workspace_id = ? AND upload_id = ?`,
    ).get(workspaceId, end.uploadId);
    if (row === undefined) throw new Error('asset custody: owed end vanished during its own write');
    return toOwedEnd(row);
  }

  dropOwedEnd(workspaceId: string, uploadId: string): void {
    this.#prep('DELETE FROM asset_owed_end WHERE workspace_id = ? AND upload_id = ?').run(
      workspaceId,
      uploadId,
    );
  }

  atomically<T>(body: () => T): T {
    return this.#transaction(body);
  }

  #transaction<T>(body: () => T): T {
    if (this.#db.isTransaction) return body();
    this.#db.exec('BEGIN');
    try {
      const result = body();
      this.#db.exec('COMMIT');
      return result;
    } catch (error) {
      this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  #revise(
    workspaceId: string,
    assetId: AssetId,
    change: (current: AssetSettlement) => AssetSettlement,
  ): AssetSettlement | null {
    const current = this.byAssetId(workspaceId, assetId);
    if (current === null) return null;
    return this.#write(workspaceId, { ...change(current), seq: current.seq + 1 });
  }

  #write(workspaceId: string, written: AssetSettlement): AssetSettlement {
    const row = spelledFor(withOwnEtag(written));
    return this.#transaction(() => {
      this.#upsert(workspaceId, row);
      if (row.hints !== null) this.#closeDivergences(workspaceId, row.assetId);
      return row;
    });
  }

  #upsert(workspaceId: string, row: AssetSettlement): void {
    this.#settlementWrites++;
    this.#prep(
      `INSERT INTO asset_custody (workspace_id, ${SETTLEMENT_COLUMNS})
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(workspace_id, asset_id)
       DO UPDATE SET rel_path = excluded.rel_path, rel_path_fold = excluded.rel_path_fold,
         sha256 = excluded.sha256, byte_length = excluded.byte_length, inode = excluded.inode,
         size = excluded.size, file_modified_at = excluded.file_modified_at, seq = excluded.seq,
         etag = excluded.etag, cloud_path = excluded.cloud_path`,
    ).run(
      workspaceId,
      row.assetId,
      row.relPath,
      row.relPathFold,
      row.sha256,
      row.byteLength,
      row.hints?.ino ?? null,
      row.hints?.size ?? null,
      row.hints?.mtimeMs ?? null,
      row.seq,
      row.etag ?? null,
      row.cloudPath ?? (row.cloudSpellingUnknown === true ? UNKNOWN_CLOUD_SPELLING : null),
    );
  }

  #prep(sql: string): StatementSync {
    let stmt = this.#stmts.get(sql);
    if (stmt === undefined) {
      stmt = this.#db.prepare(sql);
      this.#stmts.set(sql, stmt);
    }
    return stmt;
  }
}

function withOwnEtag<T extends { readonly sha256: Sha256Hex; readonly etag?: CloudEtag }>(
  row: T,
): T {
  if (row.etag === undefined || row.etag !== wholeFileEtag(row.sha256)) return row;
  const { etag: _derived, ...rest } = row;
  return rest as T;
}

function spelledFor<T extends { readonly relPath: RelPath; readonly cloudPath?: RelPath }>(
  row: T,
): T {
  if (row.cloudPath === undefined) return row;
  const { cloudPath, ...rest } = row;
  return { ...rest, ...cloudSpelledAs(row.relPath, cloudPath) } as T;
}

function subjectKey(subject: HoldSubject): string {
  return subject.kind === 'path' ? `path:${subject.fold}` : `asset:${subject.assetId}`;
}

function parseSubject(key: string): HoldSubject {
  if (key.startsWith('path:')) return { kind: 'path', fold: key.slice(5) as PathFold };
  if (key.startsWith('asset:')) return { kind: 'asset', assetId: key.slice(6) as AssetId };
  throw new TypeError('asset custody: unknown hold subject');
}

function toSettlement(row: Row): AssetSettlement {
  const ino = optFileId(row.inode);
  const size = optNumber(row.size);
  const mtimeMs = optNumber(row.file_modified_at);
  return {
    assetId: reqString(row.asset_id) as AssetId,
    relPath: reqString(row.rel_path) as RelPath,
    relPathFold: reqString(row.rel_path_fold) as PathFold,
    sha256: reqSha(row.sha256),
    byteLength: reqNumber(row.byte_length),
    hints: ino === null || size === null || mtimeMs === null ? null : { ino, size, mtimeMs },
    seq: reqNumber(row.seq),
    ...optEtag(row.etag),
    ...optCloudPath(row.cloud_path),
  };
}

function optCloudPath(value: SQLOutputValue): {
  readonly cloudPath?: RelPath;
  readonly cloudSpellingUnknown?: true;
} {
  if (value === null || value === undefined) return {};
  const cloudPath = reqString(value);
  if (cloudPath === UNKNOWN_CLOUD_SPELLING) return { cloudSpellingUnknown: true };
  return { cloudPath: cloudPath as RelPath };
}

function optEtag(value: SQLOutputValue): { readonly etag?: CloudEtag } {
  if (value === null || value === undefined) return {};
  const etag = parseCloudEtag(reqString(value));
  if (etag === null) throw new TypeError('asset custody: malformed etag column');
  return { etag };
}

function toUpload(row: Row): AssetUploadRow {
  const replaceAssetId = optString(row.replace_asset_id);
  const ifMatch = optString(row.if_match);
  let intent: UploadIntent;
  if (replaceAssetId === null) {
    intent = { kind: 'mint', supersedes: optString(row.supersedes) as AssetId | null };
  } else {
    const etag = parseCloudEtag(ifMatch);
    if (etag === null) throw new TypeError('asset custody: a replace upload has no If-Match');
    intent = { kind: 'replace', assetId: replaceAssetId as AssetId, ifMatch: etag };
  }
  const uploadId = optString(row.upload_id);
  const mode = optString(row.mode);
  let server: UploadServerPlan | null = null;
  if (uploadId !== null) {
    if (mode === null || !Object.hasOwn(UPLOAD_MODES, mode)) {
      throw new TypeError('asset custody: unknown upload mode');
    }
    server = {
      uploadId,
      mode: mode as UploadMode,
      partSize: reqNumber(row.part_size),
      partCount: reqNumber(row.part_count),
    };
  }
  return {
    relPath: reqString(row.rel_path) as RelPath,
    relPathFold: reqString(row.rel_path_fold) as PathFold,
    cloudName: reqString(row.cloud_name) as RelPath,
    intent,
    idempotencyKey: reqString(row.idempotency_key),
    sha256: reqSha(row.sha256),
    hints: {
      ino: reqFileId(row.inode),
      size: reqNumber(row.size),
      mtimeMs: reqNumber(row.file_modified_at),
    },
    server,
    partSha256s: parsePartSha256s(reqString(row.part_sha256s)),
    createdMs: reqNumber(row.created_at),
    ...optOwner(row.owner),
  };
}

function optOwner(value: SQLOutputValue): { readonly owner?: string } {
  const owner = optString(value);
  return owner === null ? {} : { owner };
}

function parsePartSha256s(json: string): ReadonlyMap<number, Sha256Hex> {
  const raw: unknown = JSON.parse(json);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new TypeError('asset custody: unreadable part digests');
  }
  const parts = new Map<number, Sha256Hex>();
  for (const [key, value] of Object.entries(raw)) {
    const partNumber = Number(key);
    const sha = typeof value === 'string' ? parseSha256Hex(value) : null;
    if (!Number.isSafeInteger(partNumber) || partNumber < 1 || sha === null) {
      throw new TypeError('asset custody: unreadable part digests');
    }
    parts.set(partNumber, sha);
  }
  return parts;
}

function optString(value: SQLOutputValue): string | null {
  return value === null ? null : reqString(value);
}

const LINK_FIX_TRIGGER_SET: ReadonlySet<string> = new Set(LINK_FIX_TRIGGERS);

function parseLinkFix(to: SQLOutputValue, trigger: SQLOutputValue): LinkFix | null {
  const target = optString(to);
  const cause = optString(trigger);
  if (target === null && cause === null) return null;
  if (target === null || cause === null || !LINK_FIX_TRIGGER_SET.has(cause)) {
    throw new TypeError('asset custody: malformed link fix');
  }
  return { to: target as RelPath, trigger: cause as LinkFixTrigger };
}

function toLink(row: Row): AssetLink {
  const ino = optFileId(row.local_inode);
  const size = optNumber(row.local_size);
  const mtimeMs = optNumber(row.local_file_modified_at);
  return {
    relPath: reqString(row.rel_path) as RelPath,
    relPathFold: reqString(row.rel_path_fold) as PathFold,
    localFold: reqString(row.local_fold) as PathFold,
    localPath: reqString(row.local_path) as RelPath,
    localHints: ino === null || size === null || mtimeMs === null ? null : { ino, size, mtimeMs },
    sha256: reqSha(row.sha256),
    documentPath: reqString(row.doc_name),
    createdMs: reqNumber(row.created_at),
    fix: parseLinkFix(row.fix_to, row.fix_trigger),
    removing: reqNumber(row.removing) === 1,
    ...optPageId(row.page_id),
    ...optNotLinkedSince(row.not_linked_since),
  };
}

function optPageId(value: SQLOutputValue): { readonly pageId?: string } {
  const pageId = optString(value);
  return pageId === null ? {} : { pageId };
}

function optNotLinkedSince(value: SQLOutputValue): { readonly notLinkedSinceMs?: number } {
  const since = optNumber(value);
  return since === null ? {} : { notLinkedSinceMs: since };
}

function toDrainMark(row: Row): AssetDrainMark {
  return {
    relPath: reqString(row.rel_path) as RelPath,
    relPathFold: reqString(row.rel_path_fold) as PathFold,
    hints: {
      ino: reqFileId(row.inode),
      size: reqNumber(row.size),
      mtimeMs: reqNumber(row.file_modified_at),
    },
    markedMs: reqNumber(row.marked_at),
  };
}

function toOwedEnd(row: Row): AssetOwedEnd {
  return {
    uploadId: reqString(row.upload_id),
    owner: reqString(row.owner),
    mode: parseEndMode(reqString(row.mode)),
    recordedMs: reqNumber(row.recorded_at),
  };
}

function parseEndMode(raw: string): UploadEndMode {
  if (!UPLOAD_END_MODE_SET.has(raw)) throw new TypeError('asset custody: unknown upload end mode');
  return raw as UploadEndMode;
}

function toHold(row: Row): AssetHold {
  const reason = reqString(row.reason);
  if (!Object.hasOwn(HOLD_REASONS, reason)) {
    throw new TypeError('asset custody: unknown hold reason');
  }
  return {
    subject: parseSubject(reqString(row.subject)),
    relPath: reqString(row.rel_path) as RelPath,
    reason: reason as HoldReason,
    fingerprint: parseFingerprint(reqString(row.fingerprint)),
    firstSeenMs: reqNumber(row.first_seen_at),
  };
}

function toUploadLimits(row: Row): UploadLimits {
  return {
    maxSize: reqNumber(row.max_size),
    singlePartMaxSize: reqNumber(row.single_part_max_size),
    partSize: reqNumber(row.part_size),
    maxConcurrentParts: reqNumber(row.max_concurrent_parts),
  };
}

function toDivergence(row: Row): AssetDivergence {
  const cause = reqString(row.cause);
  if (!Object.hasOwn(DIVERGENCE_CAUSES, cause)) {
    throw new TypeError('asset custody: unknown divergence cause');
  }
  return {
    assetId: reqString(row.asset_id) as AssetId,
    localSha256: reqSha(row.local_sha256),
    siblingRelPath: reqString(row.sibling_rel_path) as RelPath,
    cloudSha256: reqSha(row.cloud_sha256),
    cause: cause as DivergenceCause,
    createdMs: reqNumber(row.created_at),
  };
}

function parseFingerprint(json: string): Fingerprint {
  const raw: unknown = JSON.parse(json);
  if (typeof raw === 'object' && raw !== null && 'kind' in raw) {
    const value = raw as Record<string, unknown>;
    switch (value.kind) {
      case 'bytes':
        return { kind: 'bytes', sha256: shaField(value.sha256) };
      case 'stat':
        return { kind: 'stat', hints: hintsField(value.hints) };
      case 'name':
        return {
          kind: 'name',
          path: stringField(value.path) as RelPath,
          ...failedCheckField(value.failedCheck),
        };
      case 'clash':
        return {
          kind: 'clash',
          path: stringField(value.path) as RelPath,
          clashesWith: stringField(value.clashesWith) as RelPath,
        };
      case 'record':
        return {
          kind: 'record',
          sha256: value.sha256 === null ? null : shaField(value.sha256),
          path: stringField(value.path) as RelPath,
          ...(value.etag === undefined ? {} : { etag: etagField(value.etag) }),
          ...failedCheckField(value.failedCheck),
        };
      case 'rename':
        return {
          kind: 'rename',
          sha256: value.sha256 === null ? null : shaField(value.sha256),
          path: stringField(value.path) as RelPath,
          ...(value.etag === undefined ? {} : { etag: etagField(value.etag) }),
        };
      case 'uploader':
        return { kind: 'uploader' };
      case 'churn':
        return {
          kind: 'churn',
          lastSyncedMs: value.lastSyncedMs === null ? null : numberField(value.lastSyncedMs),
          attempts:
            value.attempts === undefined ? DEFAULT_CHURN_ATTEMPTS : numberField(value.attempts),
        };
      case 'spelling':
        return { kind: 'spelling' };
    }
  }
  throw new TypeError('asset custody: unreadable hold fingerprint');
}

function stringField(value: unknown): string {
  if (typeof value === 'string') return value;
  throw new TypeError('asset custody: unreadable hold fingerprint');
}

function numberField(value: unknown): number {
  if (typeof value === 'number') return value;
  throw new TypeError('asset custody: unreadable hold fingerprint');
}

function shaField(value: unknown): Sha256Hex {
  const sha = parseSha256Hex(stringField(value));
  if (sha === null) throw new TypeError('asset custody: unreadable hold fingerprint');
  return sha;
}

function etagField(value: unknown): CloudEtag {
  const etag = parseCloudEtag(stringField(value));
  if (etag === null) throw new TypeError('asset custody: unreadable hold fingerprint');
  return etag;
}

function failedCheckField(value: unknown): { failedCheck?: CloudCopyCheck } {
  if (value === undefined) return {};
  const check = stringField(value);
  if (!Object.hasOwn(CLOUD_COPY_CHECKS, check)) {
    throw new TypeError('asset custody: unreadable hold fingerprint');
  }
  return { failedCheck: check as CloudCopyCheck };
}

function hintsField(value: unknown): StatHints {
  if (typeof value !== 'object' || value === null) {
    throw new TypeError('asset custody: unreadable hold fingerprint');
  }
  const hints = value as Record<string, unknown>;
  return {
    ino: fileIdField(hints.ino),
    size: numberField(hints.size),
    mtimeMs: numberField(hints.mtimeMs),
  };
}

function fileIdField(value: unknown): FileId {
  const ino = parseFileId(value);
  if (ino === null) throw new TypeError('asset custody: unreadable hold fingerprint');
  return ino;
}

function reqNumber(value: SQLOutputValue): number {
  if (typeof value === 'number') return value;
  if (typeof value === 'bigint') return Number(value);
  throw new TypeError(`asset custody: expected a numeric column, got ${typeof value}`);
}

function optNumber(value: SQLOutputValue): number | null {
  return value === null ? null : reqNumber(value);
}

function reqString(value: SQLOutputValue): string {
  if (typeof value === 'string') return value;
  throw new TypeError(`asset custody: expected a text column, got ${typeof value}`);
}

function reqSha(value: SQLOutputValue): Sha256Hex {
  const sha = parseSha256Hex(reqString(value));
  if (sha === null) throw new TypeError('asset custody: malformed sha256 column');
  return sha;
}
