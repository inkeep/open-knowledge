import { namespaceSortExtension } from '@inkeep/openknowledge-core/namespace/order';
import {
  knownUploadChannel,
  storedUploadChannel,
  type UploadDigest,
} from '@inkeep/openknowledge-core/uploads';
import { z } from 'zod';
import type { BrainTransaction } from '../../db/contract.ts';
import { releaseUnusedFile } from '../../doclog/erase-assets.ts';
import {
  recordNamespaceContentChange,
  recordNamespaceCreate,
  recordNamespaceDelete,
} from '../../namespace/revisions.ts';
import { namespaceSortMetadata } from '../../namespace/sort-key.ts';
import { storedDigestKind } from '../asset-records.ts';
import { sqlRecordStoredObject } from '../catalog/statements.ts';
import type { UploadRowInput } from '../namespace-replica.ts';
import { assembledResultText, type UploadAssembledResult } from './assembled-marker.ts';
import { decideUploadEvent, type UploadEventKind, uploadEffects } from './transitions.ts';
import type {
  UploadAssembledObject,
  UploadEventResult,
  UploadHeldObject,
  UploadObjectSettlement,
  UploadPageImportWrite,
  UploadPagePosition,
  UploadPartRecord,
  UploadPartTokenRecord,
  UploadPrincipalDisplay,
  UploadRecord,
  UploadStorageUsage,
  UploadsStartedByPage,
  UploadsStartedByQuery,
} from './upload-records.ts';

interface UploadRow {
  readonly upload_id: string;
  readonly asset_id: string;
  readonly replace_expected_etag: string | null;
  readonly state: UploadRecord['state'];
  readonly reason: UploadRecord['reason'];
  readonly end_cause: UploadRecord['endCause'];
  readonly mode: UploadRecord['mode'];
  readonly declared_size: number;
  readonly declared_content_type: string;
  readonly declared_ext: string;
  readonly demoted_from_doc_id: string | null;
  readonly admitted_ext: string | null;
  readonly admitted_content_type: string | null;
  readonly parent_folder_id: string | null;
  readonly name: string;
  readonly name_fold: string;
  readonly sha256_claim: string | null;
  readonly stored_key: string | null;
  readonly r2_upload_id: string | null;
  readonly part_size: number;
  readonly part_count: number;
  readonly uploaded_by: string;
  readonly uploaded_via: string | null;
  readonly idempotency_key: string | null;
  readonly request_hash: string | null;
  readonly result: string | null;
  readonly created_at: number;
  readonly last_progress_at: number;
  readonly expires_at: number;
  readonly hard_expires_at: number;
  readonly ended_at: number | null;
  readonly abort_after: number | null;
  readonly usage_before_committed_bytes: number | null;
  readonly usage_before_reserved_bytes: number | null;
  readonly channel: string | null;
  readonly request_id: string | null;
  readonly agent_hold: number | null;
  readonly part_sha256_claims: string | null;
  readonly part_token_hash: string | null;
  readonly part_token_expires_at: number | null;
  readonly part_token_subject: string | null;
  readonly part_token_grant_id: string | null;
  readonly part_token_owner_id: string | null;
  readonly superseded_part_token_hash: string | null;
  readonly sync_binding_id: string | null;
  readonly sync_batch_id: string | null;
  readonly sync_operation_id: string | null;
}

const PartSha256ClaimsSchema = z.array(z.string().regex(/^[0-9a-f]{64}$/)).min(1);

const UPLOAD_COLUMNS = `upload_id, asset_id, replace_expected_etag, state, reason, end_cause, mode, declared_size,
  declared_content_type, declared_ext, admitted_ext, admitted_content_type, parent_folder_id, name,
  name_fold, sha256_claim, stored_key, r2_upload_id, part_size, part_count, uploaded_by,
  uploaded_via, idempotency_key, request_hash, result, created_at, last_progress_at, expires_at,
  hard_expires_at, ended_at, abort_after, usage_before_committed_bytes,
  usage_before_reserved_bytes, demoted_from_doc_id, channel, request_id, agent_hold,
  part_sha256_claims, part_token_hash, part_token_expires_at, part_token_subject, part_token_grant_id,
  part_token_owner_id, superseded_part_token_hash, sync_binding_id, sync_batch_id, sync_operation_id`;

function toRecord(row: UploadRow): UploadRecord {
  return {
    uploadId: row.upload_id,
    assetId: row.asset_id,
    replaceExpectedEtag: row.replace_expected_etag,
    state: row.state,
    reason: row.reason,
    endCause: row.end_cause,
    mode: row.mode,
    declaredSize: Number(row.declared_size),
    declaredContentType: row.declared_content_type,
    declaredExt: row.declared_ext,
    demotedFromDocId: row.demoted_from_doc_id,
    admittedExt: row.admitted_ext,
    admittedContentType: row.admitted_content_type,
    parentFolderId: row.parent_folder_id,
    name: row.name,
    nameFold: row.name_fold,
    sha256Claim: row.sha256_claim,
    storedKey: row.stored_key,
    r2UploadId: row.r2_upload_id,
    partSize: Number(row.part_size),
    partCount: Number(row.part_count),
    uploadedBy: row.uploaded_by,
    uploadedVia: row.uploaded_via,
    idempotencyKey: row.idempotency_key,
    requestHash: row.request_hash,
    result: row.result,
    createdAt: Number(row.created_at),
    lastProgressAt: Number(row.last_progress_at),
    expiresAt: Number(row.expires_at),
    hardExpiresAt: Number(row.hard_expires_at),
    endedAt: row.ended_at === null ? null : Number(row.ended_at),
    abortAfter: row.abort_after === null ? null : Number(row.abort_after),
    usageBefore:
      row.usage_before_committed_bytes === null || row.usage_before_reserved_bytes === null
        ? null
        : {
            committedBytes: Number(row.usage_before_committed_bytes),
            reservedBytes: Number(row.usage_before_reserved_bytes),
          },
    channel: row.channel === null ? null : (knownUploadChannel(row.channel) ?? null),
    requestId: row.request_id,
    agentHold: row.agent_hold !== null && Number(row.agent_hold) === 1,
    partSha256Claims:
      row.part_sha256_claims === null
        ? null
        : PartSha256ClaimsSchema.parse(JSON.parse(row.part_sha256_claims)),
    partToken: partTokenOf(row),
    supersededPartTokenHash: row.superseded_part_token_hash,
    ...folderSyncOf(row),
  };
}

function folderSyncOf(row: UploadRow): Pick<UploadRecord, 'folderSync'> {
  if (row.sync_binding_id === null || row.sync_batch_id === null || row.sync_operation_id === null)
    return {};
  return {
    folderSync: {
      bindingId: row.sync_binding_id,
      batchId: row.sync_batch_id,
      operationId: row.sync_operation_id,
    },
  };
}

function partTokenOf(row: UploadRow): UploadPartTokenRecord | null {
  if (
    row.part_token_hash === null ||
    row.part_token_expires_at === null ||
    row.part_token_subject === null ||
    row.part_token_owner_id === null
  )
    return null;
  return {
    hash: row.part_token_hash,
    expiresAt: Number(row.part_token_expires_at),
    subject: row.part_token_subject,
    ...(row.part_token_grant_id === null ? {} : { grantId: row.part_token_grant_id }),
    ownerId: row.part_token_owner_id,
  };
}

function agentColumns(upload: UploadRecord): readonly (string | number | null)[] {
  return [
    upload.channel === null ? null : storedUploadChannel(upload.channel),
    upload.requestId,
    upload.agentHold ? 1 : null,
    upload.partSha256Claims === null ? null : JSON.stringify(upload.partSha256Claims),
    upload.partToken?.hash ?? null,
    upload.partToken?.expiresAt ?? null,
    upload.partToken?.subject ?? null,
    upload.partToken?.grantId ?? null,
    upload.partToken?.ownerId ?? null,
  ];
}

export function isHeldEntry(upload: UploadRecord): boolean {
  return (
    upload.replaceExpectedEtag === null &&
    upload.folderSync === undefined &&
    (upload.state === 'uploading' || upload.state === 'unfinished')
  );
}

export function sqlReadUpload(
  conn: BrainTransaction,
  brainId: string,
  uploadId: string,
): UploadRecord | undefined {
  const row = conn.query<UploadRow>(
    `SELECT ${UPLOAD_COLUMNS} FROM uploads WHERE upload_id = $1 AND brain_id = $2`,
    [uploadId, brainId],
  ).rows[0];
  return row === undefined ? undefined : toRecord(row);
}

export function sqlReadUploadByKey(
  conn: BrainTransaction,
  brainId: string,
  uploadedBy: string,
  idempotencyKey: string,
): UploadRecord | undefined {
  const row = conn.query<UploadRow>(
    `SELECT ${UPLOAD_COLUMNS} FROM uploads
      WHERE brain_id = $1 AND uploaded_by = $2 AND idempotency_key = $3`,
    [brainId, uploadedBy, idempotencyKey],
  ).rows[0];
  return row === undefined ? undefined : toRecord(row);
}

export function sqlRetireUploadKey(
  conn: BrainTransaction,
  brainId: string,
  uploadId: string,
): void {
  conn.wrote('upload');
  conn.query(
    `UPDATE uploads SET idempotency_key = NULL
     WHERE upload_id = $1 AND brain_id = $2 AND state = 'complete'`,
    [uploadId, brainId],
  );
}

export function sqlReadPrincipalDisplay(
  conn: BrainTransaction,
  principalId: string,
): UploadPrincipalDisplay | undefined {
  const row = conn.query<{ display_name: string | null; display_email: string | null }>(
    'SELECT display_name, display_email FROM principals WHERE principal_id = $1',
    [principalId],
  ).rows[0];
  return row === undefined
    ? undefined
    : { displayName: row.display_name, displayEmail: row.display_email };
}

const pageImportLanded = (row: string) => `json_valid(${row}.result)
  AND (json_extract(${row}.result, '$.page') = 1
    OR (json_extract(${row}.result, '$.pageImport') = 'stored-file'
      AND (json_extract(${row}.result, '$.file.etag') IS NOT NULL OR ${row}.sha256_claim IS NOT NULL)))`;

const requestPageReceipt = (row: string) => `${row}.state = 'complete'
  AND ${row}.asset_id = ${row}.upload_id AND ${row}.request_id IS NOT NULL
  AND json_valid(${row}.result) AND json_extract(${row}.result, '$.page') = 1`;

const RECEIPT_OF_STAGED_IMPORT = `${requestPageReceipt('uploads')}
  AND json_type(uploads.result, '$.deduped') IS NULL AND EXISTS (
  SELECT 1 FROM uploads staged
   WHERE staged.brain_id = uploads.brain_id AND staged.uploaded_by = uploads.uploaded_by
     AND staged.request_id = uploads.request_id AND staged.state = 'discarded'
     AND staged.end_cause = 'page-import' AND staged.sync_operation_id IS NULL
     AND ${pageImportLanded('staged')} AND staged.ended_at <= uploads.created_at
     AND coalesce(json_extract(staged.result, '$.path'), json_extract(staged.result, '$.file.path'))
       = json_extract(uploads.result, '$.path')
     AND json_extract(uploads.result, '$.digest.value') IS NOT NULL
     AND CASE
       WHEN json_extract(staged.result, '$.digest.value') IS NOT NULL
         THEN json_extract(staged.result, '$.digest.value') = json_extract(uploads.result, '$.digest.value')
       WHEN json_extract(staged.result, '$.file.etag') IS NOT NULL
         THEN json_extract(staged.result, '$.file.etag')
           = '"sha256-' || json_extract(uploads.result, '$.digest.value') || '"'
       ELSE lower(staged.sha256_claim) = json_extract(uploads.result, '$.digest.value')
     END
     AND NOT EXISTS (
       SELECT 1 FROM uploads earlier
        WHERE earlier.brain_id = uploads.brain_id AND earlier.uploaded_by = uploads.uploaded_by
          AND earlier.request_id = uploads.request_id AND ${requestPageReceipt('earlier')}
          AND json_extract(earlier.result, '$.path') = json_extract(uploads.result, '$.path')
          AND earlier.created_at >= staged.ended_at
          AND (earlier.created_at < uploads.created_at
            OR (earlier.created_at = uploads.created_at AND earlier.rowid < uploads.rowid))))`;

const LISTED_UPLOAD = `sync_operation_id IS NULL
  AND (state <> 'discarded' OR (end_cause = 'page-import' AND ${pageImportLanded('uploads')}))
  AND coalesce((${RECEIPT_OF_STAGED_IMPORT}), 0) = 0`;

function startedByFilter(
  projectId: string,
  { uploadedBy, requestId }: UploadsStartedByQuery,
): { readonly where: string; readonly params: unknown[] } {
  const params: unknown[] = [projectId, uploadedBy];
  const clauses = ['brain_id = $1', 'uploaded_by = $2', LISTED_UPLOAD];
  if (requestId !== undefined) {
    params.push(requestId);
    clauses.push(`request_id = $${params.length}`);
  }
  return { where: clauses.join(' AND '), params };
}

export function sqlListUploadsStartedBy(
  conn: BrainTransaction,
  projectId: string,
  query: UploadsStartedByQuery & {
    readonly after?: UploadPagePosition;
    readonly limit: number;
  },
): UploadsStartedByPage {
  const { where, params } = startedByFilter(projectId, query);
  let bounded = where;
  if (query.after !== undefined) {
    params.push(query.after.createdAt, query.after.uploadId);
    const createdAt = `$${params.length - 1}`;
    const uploadId = `$${params.length}`;
    bounded = `${where} AND (created_at < ${createdAt} OR (created_at = ${createdAt} AND upload_id < ${uploadId}))`;
  }
  params.push(query.limit + 1);
  const rows = conn.query<UploadRow>(
    `SELECT ${UPLOAD_COLUMNS} FROM uploads
      WHERE ${bounded}
      ORDER BY created_at DESC, upload_id DESC LIMIT $${params.length}`,
    params,
  ).rows;
  const page = rows.slice(0, query.limit);
  const last = page.at(-1);
  return {
    items: page.map(toRecord),
    next:
      rows.length > query.limit && last !== undefined
        ? { createdAt: last.created_at, uploadId: last.upload_id }
        : null,
  };
}

export function sqlCountUploadsStartedBy(
  conn: BrainTransaction,
  projectId: string,
  query: UploadsStartedByQuery,
): number {
  const { where, params } = startedByFilter(projectId, query);
  const row = conn.query<{ n: number }>(`SELECT count(*) AS n FROM uploads WHERE ${where}`, params)
    .rows[0];
  return Number(row?.n ?? 0);
}

export function sqlReadUploadByPartTokenHash(
  conn: BrainTransaction,
  brainId: string,
  hash: string,
): UploadRecord | undefined {
  const row = conn.query<UploadRow>(
    `SELECT ${UPLOAD_COLUMNS} FROM uploads
      WHERE brain_id = $1 AND (part_token_hash = $2 OR superseded_part_token_hash = $2)`,
    [brainId, hash],
  ).rows[0];
  return row === undefined ? undefined : toRecord(row);
}

export function sqlSetUploadPartToken(
  conn: BrainTransaction,
  brainId: string,
  uploadId: string,
  token: UploadPartTokenRecord,
): boolean {
  conn.wrote('upload');
  return (
    conn.query(
      `UPDATE uploads SET superseded_part_token_hash = part_token_hash, part_token_hash = $1,
         part_token_expires_at = $2, part_token_subject = $3, part_token_grant_id = $4, part_token_owner_id = $5
       WHERE upload_id = $6 AND brain_id = $7 AND state = 'uploading'`,
      [
        token.hash,
        token.expiresAt,
        token.subject,
        token.grantId ?? null,
        token.ownerId,
        uploadId,
        brainId,
      ],
    ).rowCount === 1
  );
}

export function sqlReadHeldUploads(conn: BrainTransaction, brainId: string): UploadRecord[] {
  return conn
    .query<UploadRow>(
      `SELECT ${UPLOAD_COLUMNS} FROM uploads
        WHERE brain_id = $1 AND state IN ('uploading', 'unfinished')
          AND replace_expected_etag IS NULL AND sync_operation_id IS NULL`,
      [brainId],
    )
    .rows.map(toRecord);
}

export function sqlCountOpenUploads(
  conn: BrainTransaction,
  brainId: string,
  uploadedBy: string,
): {
  readonly member: number;
  readonly memberAgentHolds: number;
  readonly brain: number;
} {
  const row = conn.query<{ member: number; member_agent_holds: number; brain: number }>(
    `SELECT
       coalesce(sum(CASE WHEN uploaded_by = $2 THEN 1 ELSE 0 END), 0) AS member,
       coalesce(sum(CASE WHEN uploaded_by = $2 AND state = 'uploading' AND agent_hold = 1
         THEN 1 ELSE 0 END), 0) AS member_agent_holds,
       count(*) AS brain
     FROM uploads WHERE brain_id = $1 AND state IN ('uploading', 'unfinished')`,
    [brainId, uploadedBy],
  ).rows[0];
  return {
    member: Number(row?.member ?? 0),
    memberAgentHolds: Number(row?.member_agent_holds ?? 0),
    brain: Number(row?.brain ?? 0),
  };
}

export function sqlDeletedDocumentAt(
  conn: BrainTransaction,
  brainId: string,
  parentFolderId: string | null,
  fileName: string,
): string | null {
  const row = conn.query<{ doc_id: string }>(
    `SELECT doc_id FROM docs
     WHERE brain_id = $1 AND parent_folder_id IS $2 AND name = $3 AND deleted_at IS NOT NULL
     ORDER BY deleted_at DESC, doc_id LIMIT 1`,
    [brainId, parentFolderId, fileName],
  ).rows[0];
  return row?.doc_id ?? null;
}

export function sqlReadStorageUsage(conn: BrainTransaction, brainId: string): UploadStorageUsage {
  const row = conn.query<{ committed: number | null; reserved: number }>(
    `SELECT
       (SELECT committed_asset_bytes FROM brains WHERE brain_id = $1) AS committed,
       (SELECT coalesce(sum(u.declared_size), 0) FROM uploads u
         WHERE u.brain_id = $1 AND u.state = 'uploading'
           AND NOT EXISTS (SELECT 1 FROM stored_objects o
             WHERE o.brain_id = u.brain_id AND o.stored_key = u.stored_key)) AS reserved`,
    [brainId],
  ).rows[0];
  return {
    committedBytes: Number(row?.committed ?? 0),
    reservedBytes: Number(row?.reserved ?? 0),
  };
}

export function sqlInsertUpload(
  conn: BrainTransaction,
  brainId: string,
  upload: UploadRecord,
): void {
  conn.wrote('upload');
  const sort = namespaceSortMetadata(upload.name);
  conn.query(
    `INSERT INTO uploads (${UPLOAD_COLUMNS}, brain_id, sort_key, sort_unicode_key,
       sort_upper_rank, sort_lower_rank, sort_extension)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19,
       $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33, $34, $35, $36, $37,
       $38, $39, $40, $41, $42, $43, $44, $45, $46, $47, $48, $49, $50, $51, $52, $53)`,
    [
      upload.uploadId,
      upload.assetId,
      upload.replaceExpectedEtag,
      upload.state,
      upload.reason,
      upload.endCause,
      upload.mode,
      upload.declaredSize,
      upload.declaredContentType,
      upload.declaredExt,
      upload.admittedExt,
      upload.admittedContentType,
      upload.parentFolderId,
      upload.name,
      upload.nameFold,
      upload.sha256Claim,
      upload.storedKey,
      upload.r2UploadId,
      upload.partSize,
      upload.partCount,
      upload.uploadedBy,
      upload.uploadedVia,
      upload.idempotencyKey,
      upload.requestHash,
      upload.result,
      upload.createdAt,
      upload.lastProgressAt,
      upload.expiresAt,
      upload.hardExpiresAt,
      upload.endedAt,
      upload.abortAfter,
      upload.usageBefore?.committedBytes ?? null,
      upload.usageBefore?.reservedBytes ?? null,
      upload.demotedFromDocId,
      ...agentColumns(upload),
      upload.supersededPartTokenHash,
      upload.folderSync?.bindingId ?? null,
      upload.folderSync?.batchId ?? null,
      upload.folderSync?.operationId ?? null,
      brainId,
      sort.defaultKey,
      sort.unicodeKey,
      sort.upperRank,
      sort.lowerRank,
      namespaceSortExtension(upload.name),
    ],
  );
  if (isHeldEntry(upload))
    recordNamespaceCreate(conn, {
      brainId,
      parentFolderId: upload.parentFolderId,
      timestamp: upload.createdAt,
    });
}

export function sqlRebindUpload(
  conn: BrainTransaction,
  brainId: string,
  previousUploadId: string,
  next: UploadRecord,
): void {
  conn.wrote('upload');
  conn.query('DELETE FROM upload_parts WHERE upload_id = $1', [previousUploadId]);
  conn.query(
    `UPDATE uploads SET upload_id = $1, state = $2, reason = NULL, end_cause = NULL, mode = $3,
       declared_size = $4,
       declared_content_type = $5, declared_ext = $6, admitted_ext = NULL,
       admitted_content_type = NULL, sha256_claim = $7,
       part_size = $8, part_count = $9, uploaded_by = $10, uploaded_via = $11,
       idempotency_key = $12, request_hash = $13, result = NULL, created_at = $14,
       last_progress_at = $14, expires_at = $15, hard_expires_at = $16, ended_at = NULL,
       abort_after = $31, usage_before_committed_bytes = $19, usage_before_reserved_bytes = $20,
       demoted_from_doc_id = $21, channel = $22, request_id = $23,
       agent_hold = $24, part_sha256_claims = $25, part_token_hash = $26,
       part_token_expires_at = $27, part_token_subject = $28, part_token_grant_id = $29,
       part_token_owner_id = $30, superseded_part_token_hash = NULL, stored_key = $32,
       r2_upload_id = $33
     WHERE upload_id = $17 AND brain_id = $18`,
    [
      next.uploadId,
      next.state,
      next.mode,
      next.declaredSize,
      next.declaredContentType,
      next.declaredExt,
      next.sha256Claim,
      next.partSize,
      next.partCount,
      next.uploadedBy,
      next.uploadedVia,
      next.idempotencyKey,
      next.requestHash,
      next.createdAt,
      next.expiresAt,
      next.hardExpiresAt,
      previousUploadId,
      brainId,
      next.usageBefore?.committedBytes ?? null,
      next.usageBefore?.reservedBytes ?? null,
      next.demotedFromDocId,
      ...agentColumns(next),
      next.abortAfter,
      next.storedKey,
      next.r2UploadId,
    ],
  );
  recordNamespaceContentChange(conn, {
    brainId,
    parentFolderId: next.parentFolderId,
    timestamp: next.createdAt,
  });
}

export function sqlMoveUpload(
  conn: BrainTransaction,
  brainId: string,
  before: UploadRecord,
  after: UploadRecord,
): void {
  conn.wrote('upload');
  conn.query(
    `UPDATE uploads SET state = $1, reason = $2, end_cause = $3, ended_at = $4, abort_after = $5,
       result = $6, last_progress_at = $7, part_token_hash = $11, part_token_expires_at = $12,
       part_token_subject = $13, part_token_grant_id = $14, part_token_owner_id = $15
     WHERE upload_id = $8 AND brain_id = $9 AND state = $10`,
    [
      after.state,
      after.reason,
      after.endCause,
      after.endedAt,
      after.abortAfter,
      after.result,
      after.lastProgressAt,
      after.uploadId,
      brainId,
      before.state,
      after.partToken?.hash ?? null,
      after.partToken?.expiresAt ?? null,
      after.partToken?.subject ?? null,
      after.partToken?.grantId ?? null,
      after.partToken?.ownerId ?? null,
    ],
  );
  if (!isHeldEntry(before)) return;
  if (isHeldEntry(after)) {
    recordNamespaceContentChange(conn, {
      brainId,
      parentFolderId: after.parentFolderId,
      timestamp: after.lastProgressAt,
    });
    return;
  }
  recordNamespaceDelete(conn, {
    brainId,
    parentFolderId: before.parentFolderId,
    timestamp: after.endedAt ?? after.lastProgressAt,
  });
}

export function sqlSlideUploadExpiry(
  conn: BrainTransaction,
  brainId: string,
  uploadId: string,
  now: number,
  expiresAt: number,
): void {
  conn.wrote('upload');
  conn.query(
    `UPDATE uploads SET last_progress_at = $1, expires_at = min($2, hard_expires_at)
     WHERE upload_id = $3 AND brain_id = $4`,
    [now, expiresAt, uploadId, brainId],
  );
}

export function sqlAdmitUpload(
  conn: BrainTransaction,
  brainId: string,
  uploadId: string,
  admitted: {
    readonly ext: string;
    readonly contentType: string;
    readonly storedKey: string | null;
  },
): void {
  conn.wrote('upload');
  conn.query(
    `UPDATE uploads SET admitted_ext = $1, admitted_content_type = $2,
       stored_key = coalesce($3, stored_key)
     WHERE upload_id = $4 AND brain_id = $5`,
    [admitted.ext, admitted.contentType, admitted.storedKey, uploadId, brainId],
  );
}

export function sqlSetUploadMultipart(
  conn: BrainTransaction,
  brainId: string,
  uploadId: string,
  r2UploadId: string,
  storedKey: string,
  now: number,
): boolean {
  conn.wrote('upload');
  return (
    conn.query<{ state: string }>(
      `UPDATE uploads SET r2_upload_id = $1, stored_key = $2,
         abort_after = CASE WHEN state = 'uploading' THEN abort_after ELSE $5 END
       WHERE upload_id = $3 AND brain_id = $4 AND r2_upload_id IS NULL
       RETURNING state`,
      [r2UploadId, storedKey, uploadId, brainId, now],
    ).rows[0]?.state === 'uploading'
  );
}

export function sqlSettleObjectRelease(
  conn: BrainTransaction,
  brainId: string,
  uploadId: string,
  held: UploadHeldObject,
  settlement: UploadObjectSettlement,
  now: number,
): void {
  conn.wrote('upload');
  const heldBy = 'upload_id = $1 AND brain_id = $2 AND r2_upload_id IS $3 AND stored_key IS $4';
  const keys = [uploadId, brainId, held.r2UploadId, held.storedKey];
  switch (settlement.kind) {
    case 'released':
      conn.query(
        `UPDATE uploads SET abort_after = NULL, r2_upload_id = NULL, stored_key = NULL WHERE ${heldBy}`,
        keys,
      );
      return;
    case 'key-handed-off': {
      const handed = conn.query<{ upload_id: string }>(
        `UPDATE uploads SET abort_after = NULL, r2_upload_id = NULL, stored_key = NULL WHERE ${heldBy}
         RETURNING upload_id`,
        keys,
      ).rows[0];
      if (handed !== undefined && held.storedKey !== null)
        releaseUnusedFile(conn, brainId, { storedKey: held.storedKey, byteLength: 0 }, now);
      return;
    }
    case 'multipart-forgotten':
      conn.query(`UPDATE uploads SET r2_upload_id = NULL WHERE ${heldBy}`, keys);
      return;
    case 'retry':
      conn.query(`UPDATE uploads SET abort_after = $5 WHERE ${heldBy}`, [...keys, settlement.at]);
      return;
    default:
      settlement satisfies never;
  }
}

interface PartRow {
  readonly part_number: number;
  readonly size: number | null;
  readonly sha256: string | null;
  readonly r2_etag: string | null;
  readonly received_at: number | null;
  readonly lease_token: string | null;
  readonly lease_expires_at: number | null;
}

const numberOrNull = (value: number | null) => (value === null ? null : Number(value));

export function sqlReadParts(conn: BrainTransaction, uploadId: string): UploadPartRecord[] {
  return conn
    .query<PartRow>(
      `SELECT part_number, size, sha256, r2_etag, received_at, lease_token, lease_expires_at
         FROM upload_parts WHERE upload_id = $1 ORDER BY part_number`,
      [uploadId],
    )
    .rows.map((row) => ({
      partNumber: Number(row.part_number),
      size: numberOrNull(row.size),
      sha256: row.sha256,
      r2Etag: row.r2_etag,
      receivedAt: numberOrNull(row.received_at),
      leaseToken: row.lease_token,
      leaseExpiresAt: numberOrNull(row.lease_expires_at),
    }));
}

export function sqlLeasePart(
  conn: BrainTransaction,
  uploadId: string,
  partNumber: number,
  token: string,
  leaseExpiresAt: number,
): void {
  conn.query(
    `INSERT INTO upload_parts (upload_id, part_number, lease_token, lease_expires_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT(upload_id, part_number) DO UPDATE SET
       size = NULL, sha256 = NULL, r2_etag = NULL, received_at = NULL,
       lease_token = excluded.lease_token, lease_expires_at = excluded.lease_expires_at`,
    [uploadId, partNumber, token, leaseExpiresAt],
  );
}

export function sqlReleasePart(
  conn: BrainTransaction,
  uploadId: string,
  partNumber: number,
  token: string,
): boolean {
  return (
    conn.query(
      `UPDATE upload_parts SET lease_token = NULL, lease_expires_at = NULL
       WHERE upload_id = $1 AND part_number = $2 AND lease_token = $3`,
      [uploadId, partNumber, token],
    ).rowCount === 1
  );
}

export function sqlHoldReturnedObject(
  conn: BrainTransaction,
  brainId: string,
  uploadId: string,
  storedKey: string,
): void {
  conn.wrote('upload');
  conn.query(
    `UPDATE uploads SET stored_key = $1
     WHERE upload_id = $2 AND brain_id = $3 AND state = 'uploading' AND stored_key IS NULL
       AND EXISTS (SELECT 1 FROM stored_objects WHERE brain_id = $3 AND stored_key = $1)`,
    [storedKey, uploadId, brainId],
  );
}

export function sqlRestorePart(
  conn: BrainTransaction,
  uploadId: string,
  partNumber: number,
  token: string,
  restore: PartReceipt,
): void {
  writePartReceipt(conn, uploadId, partNumber, token, restore);
}

export function sqlReceivePart(
  conn: BrainTransaction,
  receipt: {
    readonly uploadId: string;
    readonly partNumber: number;
    readonly token: string;
    readonly size: number;
    readonly sha256: string;
    readonly r2Etag: string | null;
    readonly now: number;
  },
): boolean {
  return writePartReceipt(conn, receipt.uploadId, receipt.partNumber, receipt.token, {
    size: receipt.size,
    sha256: receipt.sha256,
    r2Etag: receipt.r2Etag,
    receivedAt: receipt.now,
  });
}

interface PartReceipt {
  readonly size: number;
  readonly sha256: string;
  readonly r2Etag: string | null;
  readonly receivedAt: number;
}

function writePartReceipt(
  conn: BrainTransaction,
  uploadId: string,
  partNumber: number,
  token: string,
  receipt: PartReceipt,
): boolean {
  const written =
    conn.query(
      `UPDATE upload_parts SET size = $1, sha256 = $2, r2_etag = $3, received_at = $4,
         lease_token = NULL, lease_expires_at = NULL
       WHERE upload_id = $5 AND part_number = $6 AND lease_token = $7`,
      [
        receipt.size,
        receipt.sha256,
        receipt.r2Etag,
        receipt.receivedAt,
        uploadId,
        partNumber,
        token,
      ],
    ).rowCount === 1;
  if (written) conn.wrote('upload-part-receipt');
  return written;
}

export function sqlForgetParts(
  conn: BrainTransaction,
  uploadId: string,
  partNumbers: readonly number[],
): void {
  for (const partNumber of partNumbers)
    conn.query(
      `UPDATE upload_parts SET size = NULL, sha256 = NULL, r2_etag = NULL, received_at = NULL
       WHERE upload_id = $1 AND part_number = $2`,
      [uploadId, partNumber],
    );
}

export function sqlReclassifyUpload(
  conn: BrainTransaction,
  brainId: string,
  uploadId: string,
  reclassified: { readonly ext: string; readonly contentType: string },
): void {
  conn.wrote('upload');
  conn.query(
    `UPDATE uploads SET declared_ext = $1, declared_content_type = $2, admitted_ext = NULL,
       admitted_content_type = NULL, r2_upload_id = NULL, stored_key = NULL
     WHERE upload_id = $3 AND brain_id = $4`,
    [reclassified.ext, reclassified.contentType, uploadId, brainId],
  );
}

export function sqlDropParts(conn: BrainTransaction, uploadId: string): void {
  conn.query('DELETE FROM upload_parts WHERE upload_id = $1', [uploadId]);
}

export function sqlHeldUploadsUnder(
  conn: BrainTransaction,
  brainId: string,
  folderId: string,
): UploadRecord[] {
  return conn
    .query<UploadRow>(
      `WITH RECURSIVE subtree(folder_id) AS (
         SELECT folder_id FROM folders WHERE folder_id = $1 AND brain_id = $2 AND deleted_at IS NULL
         UNION ALL
         SELECT f.folder_id FROM folders f JOIN subtree s ON f.parent_folder_id = s.folder_id
          WHERE f.brain_id = $2 AND f.deleted_at IS NULL
       )
       SELECT ${UPLOAD_COLUMNS} FROM uploads
        WHERE brain_id = $2 AND state IN ('uploading', 'unfinished')
          AND parent_folder_id IN (SELECT folder_id FROM subtree)`,
      [folderId, brainId],
    )
    .rows.map(toRecord);
}

export function uploadRowOf(upload: UploadRecord): UploadRowInput {
  return {
    uploadId: upload.uploadId,
    assetId: upload.assetId,
    parentFolderId: upload.parentFolderId,
    name: upload.name,
    nameFold: upload.nameFold,
    ext: upload.declaredExt,
    byteLength: upload.declaredSize,
    state: upload.state === 'unfinished' ? 'unfinished' : 'uploading',
    createdAt: upload.createdAt,
    updatedAt: upload.lastProgressAt,
  };
}

export function sqlDueExpiries(
  conn: BrainTransaction,
  brainId: string,
  now: number,
  limit: number,
): string[] {
  return conn
    .query<{ upload_id: string }>(
      `SELECT upload_id FROM uploads
        WHERE brain_id = $1 AND state = 'uploading' AND min(expires_at, hard_expires_at) <= $2
        ORDER BY expires_at LIMIT $3`,
      [brainId, now, limit],
    )
    .rows.map((row) => row.upload_id);
}

export function sqlDueExpiriesStartedBy(
  conn: BrainTransaction,
  projectId: string,
  { uploadedBy, requestId }: UploadsStartedByQuery,
  now: number,
): string[] {
  const params: unknown[] = [projectId, uploadedBy, now];
  const byRequest = requestId === undefined ? '' : ` AND request_id = $${params.push(requestId)}`;
  return conn
    .query<{ upload_id: string }>(
      `SELECT upload_id FROM uploads
        WHERE brain_id = $1 AND uploaded_by = $2 AND state = 'uploading'
          AND min(expires_at, hard_expires_at) <= $3${byRequest}
        ORDER BY expires_at`,
      params,
    )
    .rows.map((row) => row.upload_id);
}

export function sqlDueAborts(
  conn: BrainTransaction,
  brainId: string,
  now: number,
  limit: number,
): UploadRecord[] {
  return conn
    .query<UploadRow>(
      `SELECT ${UPLOAD_COLUMNS} FROM uploads
        WHERE brain_id = $1 AND abort_after IS NOT NULL AND abort_after <= $2
          AND (r2_upload_id IS NOT NULL OR (sync_operation_id IS NOT NULL AND stored_key IS NOT NULL))
        ORDER BY abort_after LIMIT $3`,
      [brainId, now, limit],
    )
    .rows.map(toRecord);
}

export function sqlApplyUploadEvent(
  conn: BrainTransaction,
  brainId: string,
  before: UploadRecord,
  event: UploadEventKind,
  now: number,
): UploadEventResult {
  const step = decideUploadEvent(before.state, event);
  if (step.kind === 'refuse') return { kind: 'refused', refusal: step.refusal, upload: before };
  if (step.kind === 'stay') return { kind: 'unchanged', upload: before };
  const effects = uploadEffects(before.state, step);
  const ended = step.to === 'unfinished' || step.to === 'discarded';
  const assembled = effects.abortParts ? assembledObjectOf(before) : null;
  const after: UploadRecord = {
    ...before,
    state: step.to,
    reason: step.reason ?? null,
    endCause: step.cause ?? null,
    endedAt: ended ? (before.endedAt ?? now) : before.endedAt,
    abortAfter: effects.abortParts && holdsObjectToRelease(before) ? now : before.abortAfter,
    storedKey: assembled === null ? before.storedKey : null,
  };
  sqlMoveUpload(conn, brainId, before, after);
  if (ended) sqlDropParts(conn, before.uploadId);
  if (assembled !== null) releaseAssembledObject(conn, brainId, before, assembled, now);
  return { kind: 'moved', event, before, after, effects };
}

function assembledObjectOf(upload: UploadRecord): string | null {
  return upload.mode === 'parts' && upload.folderSync === undefined && upload.r2UploadId === null
    ? upload.storedKey
    : null;
}

export function sqlReleaseAssembledObjectNotKept(
  conn: BrainTransaction,
  brainId: string,
  upload: UploadRecord,
  keptKey: string,
  now: number,
): void {
  const assembled = assembledObjectOf(upload);
  if (assembled !== null && assembled !== keptKey)
    releaseAssembledObject(conn, brainId, upload, assembled, now);
}

function releaseAssembledObject(
  conn: BrainTransaction,
  brainId: string,
  upload: UploadRecord,
  storedKey: string,
  now: number,
): void {
  conn.query(
    'UPDATE uploads SET stored_key = NULL WHERE upload_id = $1 AND brain_id = $2 AND stored_key = $3',
    [upload.uploadId, brainId, storedKey],
  );
  releaseUnusedFile(conn, brainId, { storedKey, byteLength: upload.declaredSize }, now);
}

function holdsObjectToRelease(upload: UploadRecord): boolean {
  return (
    upload.r2UploadId !== null || (upload.folderSync !== undefined && upload.storedKey !== null)
  );
}

export function sqlStoredObjectRecorded(
  conn: BrainTransaction,
  brainId: string,
  storedKey: string,
): boolean {
  return (
    conn.query('SELECT 1 FROM stored_objects WHERE brain_id = $1 AND stored_key = $2', [
      brainId,
      storedKey,
    ]).rows.length > 0
  );
}

export function sqlStoredKeyReferenced(
  conn: BrainTransaction,
  brainId: string,
  storedKey: string,
): boolean {
  const row = conn.query<{ referenced: number }>(
    `SELECT EXISTS (SELECT 1 FROM assets WHERE brain_id = $1 AND stored_key = $2)
        OR EXISTS (SELECT 1 FROM asset_versions v JOIN assets a ON a.asset_id = v.asset_id
                    WHERE a.brain_id = $1 AND v.stored_key = $2)
        OR EXISTS (SELECT 1 FROM stored_objects WHERE brain_id = $1 AND stored_key = $2)
        AS referenced`,
    [brainId, storedKey],
  ).rows[0];
  return Number(row?.referenced ?? 0) === 1;
}

export function sqlSettleAssembledObject(
  conn: BrainTransaction,
  brainId: string,
  uploadId: string,
  held: UploadAssembledObject,
  byteLength: number,
  now: number,
): 'charged' | 'released' {
  const holds =
    held.r2UploadId === null &&
    conn.query(
      `SELECT 1 FROM uploads WHERE upload_id = $1 AND brain_id = $2 AND state = 'uploading'
         AND stored_key = $3 AND r2_upload_id IS NULL`,
      [uploadId, brainId, held.storedKey],
    ).rows.length > 0;
  if (holds) {
    sqlRecordStoredObject(conn, brainId, held.storedKey, byteLength);
    return 'charged';
  }
  conn.wrote('upload');
  conn.query(
    `UPDATE uploads SET r2_upload_id = NULL, stored_key = NULL, abort_after = NULL
     WHERE upload_id = $1 AND brain_id = $2 AND state IN ('unfinished', 'discarded')
       AND r2_upload_id IS $3 AND stored_key = $4`,
    [uploadId, brainId, held.r2UploadId, held.storedKey],
  );
  releaseUnusedFile(conn, brainId, { storedKey: held.storedKey, byteLength }, now);
  return 'released';
}

export function sqlMarkUploadAssembled(
  conn: BrainTransaction,
  brainId: string,
  uploadId: string,
  r2UploadId: string,
  result: UploadAssembledResult,
): boolean {
  conn.wrote('upload');
  return (
    conn.query(
      `UPDATE uploads SET r2_upload_id = NULL, result = coalesce($4, result)
       WHERE upload_id = $1 AND brain_id = $2 AND state = 'uploading' AND r2_upload_id = $3`,
      [uploadId, brainId, r2UploadId, assembledResultText(result)],
    ).rowCount === 1
  );
}

export function sqlRecordPageImport(
  conn: BrainTransaction,
  brainId: string,
  uploadId: string,
  phase: UploadPageImportWrite,
): boolean {
  conn.wrote('upload');
  return (
    conn.query(
      `UPDATE uploads SET result = $1
       WHERE upload_id = $2 AND brain_id = $3 AND state = 'discarded'
         AND end_cause = 'page-import' AND result IS $4`,
      [phase.to, uploadId, brainId, phase.from],
    ).rowCount === 1
  );
}

export function uploadExpiryEvent(upload: UploadRecord): 'expire' | 'agent-hold-expire' {
  return upload.agentHold ? 'agent-hold-expire' : 'expire';
}

export function sqlExpireDueUploads(
  conn: BrainTransaction,
  brainId: string,
  now: number,
  limit: number,
): Extract<UploadEventResult, { kind: 'moved' }>[] {
  const moved: Extract<UploadEventResult, { kind: 'moved' }>[] = [];
  for (const uploadId of sqlDueExpiries(conn, brainId, now, limit)) {
    const before = sqlReadUpload(conn, brainId, uploadId);
    if (before === undefined) continue;
    const result = sqlApplyUploadEvent(conn, brainId, before, uploadExpiryEvent(before), now);
    if (result.kind === 'moved') moved.push(result);
  }
  return moved;
}

export function sqlStoredKeyForDigest(
  conn: BrainTransaction,
  brainId: string,
  digest: UploadDigest,
  ext: string,
): string | undefined {
  const row = conn.query<{ stored_key: string }>(
    `SELECT stored_key FROM assets
      WHERE brain_id = $1 AND digest_kind = $2 AND sha256 = $3 AND part_size IS $4
        AND ext = $5 AND stored_key <> ''
      ORDER BY created_at LIMIT 1`,
    [
      brainId,
      storedDigestKind(digest),
      digest.value,
      digest.kind === 'sha256_parts' ? digest.partSize : null,
      ext,
    ],
  ).rows[0];
  return row?.stored_key;
}
