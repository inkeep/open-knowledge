import type { StoredAssetScanVerdict } from '@inkeep/openknowledge-core';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { formatUploadEtag, parseUploadEtag } from '@inkeep/openknowledge-core/uploads';
import { isAgentWriterId } from '@inkeep/openknowledge-core/utils/identity';
import type {
  DocMutationAttribution,
  WriterActor,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainTransaction } from '../../db/open.ts';
import type { AssetDigestKind, AssetVersionSource } from '../../db/schema.ts';
import {
  WRITER_ATTRIBUTION_SQL_COLUMNS,
  type WriterAttributionRow,
} from '../../db/writer-attribution.ts';
import { writerColumns } from '../../doclog/writer-columns.ts';
import { type AssetRecordRef, assetStoredLeafOf } from '../asset-records.ts';

export interface AssetVersionContent {
  readonly sha256: string;
  readonly digestKind: AssetDigestKind;
  readonly partSize: number | null;
  readonly storedKey: string;
  readonly ext: string;
  readonly contentType: string;
  readonly byteLength: number;
  readonly name: string;
  readonly executable: boolean;
  readonly scanVerdict: StoredAssetScanVerdict;
}

export type AssetVersionOrigin =
  | { readonly source: 'restored'; readonly restoredFromSeq: number }
  | {
      readonly source: Exclude<AssetVersionSource, 'restored'>;
      readonly restoredFromSeq?: never;
    };

export type AssetVersionAppend = AssetVersionContent &
  AssetVersionOrigin & {
    readonly assetId: string;
    readonly session: string;
    readonly writer: WriterActor | undefined;
    readonly createdAt: number;
  };

export interface AssetVersionRow extends AssetVersionContent {
  readonly assetId: string;
  readonly seq: number;
  readonly versionId: string;
  readonly source: AssetVersionSource;
  readonly restoredFromSeq: number | null;
  readonly session: string;
  readonly createdAt: number;
}

export type RecordedAssetVersion = Pick<AssetVersionRow, 'source' | 'ext'>;

export type AssetVersionRecorded = (versions: readonly RecordedAssetVersion[]) => void;

export interface AssetVersionWriterColumns {
  readonly principalId: string | null;
  readonly actorClientId: string | null;
  readonly actorConnectionType: string | null;
  readonly actorSessionName: string | null;
}

export interface AssetVersionHistoryEntry extends AssetVersionRow, AssetVersionWriterColumns {
  readonly restoredFromVersionId: string | null;
  readonly creditedName: string | null;
  readonly creditedEmail: string | null;
}

export interface AssetVersionLookup extends AssetVersionHistoryEntry {
  readonly current: boolean;
}

export interface AssetVersionHistoryPage {
  readonly items: readonly AssetVersionHistoryEntry[];
  readonly nextBeforeSeq: number | null;
  readonly totalCount?: number;
}

export interface AssetVersionHistoryRequest {
  readonly assetId: string;
  readonly limit: number;
  readonly beforeSeq?: number;
  readonly includeTotalCount?: boolean;
}

export interface AssetVersionRestoreRequest {
  readonly assetId: string;
  readonly versionId: string;
  readonly ifMatch: string;
  readonly attribution: DocMutationAttribution;
  readonly assertCurrent: (restoring: { readonly path: string; readonly ext: string }) => void;
}

export type AssetVersionRestoreResult =
  | {
      readonly kind: 'restored';
      readonly record: AssetRecordRef;
      readonly version: AssetVersionRow;
      readonly restoredFrom: AssetVersionRow;
    }
  | { readonly kind: 'unchanged'; readonly record: AssetRecordRef }
  | { readonly kind: 'precondition-failed'; readonly current: AssetRecordRef }
  | { readonly kind: 'file-not-found' }
  | { readonly kind: 'version-not-found' };

interface StoredVersionRow extends Omit<AssetVersionRow, 'executable'> {
  readonly executable: number;
}

const VERSION_COLUMNS = `asset_id AS "assetId", seq, version_id AS "versionId", sha256,
  digest_kind AS "digestKind", part_size AS "partSize", stored_key AS "storedKey", ext,
  content_type AS "contentType", byte_length AS "byteLength", name, executable,
  scan_verdict AS "scanVerdict", source, session,
  created_at AS "createdAt",
  restored_from_seq AS "restoredFromSeq"`;

export type DeclaredAssetVersionSource = Extract<
  AssetVersionSource,
  'upload' | 'synced-folder' | 'editor-save'
>;

export function writtenAssetVersionSource(
  writer: { readonly actor: string; readonly onBehalfOf?: string | null },
  declared: DeclaredAssetVersionSource,
): DeclaredAssetVersionSource | 'agent' {
  return isAgentWriterId(writer.actor) || (writer.onBehalfOf ?? null) !== null ? 'agent' : declared;
}

function rowOf(stored: StoredVersionRow): AssetVersionRow {
  return { ...stored, executable: stored.executable === 1 };
}

export function appendAssetVersion(
  conn: BrainTransaction,
  version: AssetVersionAppend,
): AssetVersionRow {
  const inserted = conn.query<StoredVersionRow>(
    `INSERT INTO asset_versions
       (asset_id, seq, version_id, sha256, digest_kind, part_size, stored_key, ext,
        content_type, byte_length, name, executable, scan_verdict, source,
        session, created_at, restored_from_seq, principal_id, actor_client_id,
        actor_connection_type, actor_session_id, actor_session_name)
     SELECT $1, coalesce(max(seq), 0) + 1, $2, $3, $4, $5, $6, $7, $8,
       $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21
       FROM asset_versions WHERE asset_id = $1
     RETURNING ${VERSION_COLUMNS}`,
    [
      version.assetId,
      generateResourceId('assetVersion'),
      version.sha256,
      version.digestKind,
      version.partSize,
      assetStoredLeafOf(version),
      version.ext,
      version.contentType,
      version.byteLength,
      version.name,
      version.executable ? 1 : 0,
      version.scanVerdict,
      version.source,
      version.session,
      version.createdAt,
      version.restoredFromSeq ?? null,
      ...writerColumns(version.writer),
    ],
  ).rows[0];
  if (inserted === undefined) throw new Error(`Version was not recorded: ${version.assetId}`);
  return rowOf(inserted);
}

export function appendRevivedAssetVersion(
  conn: BrainTransaction,
  revived: AssetVersionContent & { readonly assetId: string; readonly contentModifiedAt: number },
): AssetVersionRow | undefined {
  const recorded = conn.query<{ readonly seq: number }>(
    'SELECT seq FROM asset_versions WHERE asset_id = $1 LIMIT 1',
    [revived.assetId],
  ).rows[0];
  if (recorded !== undefined) return undefined;
  const writer = conn.query<
    {
      readonly session: string;
    } & WriterAttributionRow
  >(
    `SELECT coalesce(e.session, a.uploaded_via, 'upload') AS session,
       e.principal_id, e.actor_client_id, e.actor_connection_type, e.actor_session_id,
       e.actor_session_name
       FROM assets a
       LEFT JOIN (SELECT session, ${WRITER_ATTRIBUTION_SQL_COLUMNS}
                   FROM catalog_events
                   WHERE asset_id = $1 AND op IN ('create', 'replace')
                   ORDER BY actor_timestamp DESC, rowid DESC LIMIT 1) e ON 1 = 1
      WHERE a.asset_id = $1`,
    [revived.assetId],
  ).rows[0];
  if (writer === undefined) throw new Error(`Revived file is missing: ${revived.assetId}`);
  return appendAssetVersion(conn, {
    assetId: revived.assetId,
    sha256: revived.sha256,
    digestKind: revived.digestKind,
    partSize: revived.partSize,
    storedKey: revived.storedKey,
    ext: revived.ext,
    contentType: revived.contentType,
    byteLength: revived.byteLength,
    name: revived.name,
    executable: revived.executable,
    scanVerdict: revived.scanVerdict,
    source: 'existing',
    session: writer.session,
    writer:
      writer.principal_id === null
        ? undefined
        : {
            principalId: writer.principal_id,
            clientId: writer.actor_client_id,
            connectionType: writer.actor_connection_type as WriterActor['connectionType'],
            sessionId: writer.actor_session_id,
            sessionName: writer.actor_session_name,
          },
    createdAt: revived.contentModifiedAt,
  });
}

export function readAssetVersion(
  conn: BrainTransaction,
  request: { readonly assetId: string; readonly versionId: string },
): AssetVersionRow | undefined {
  const stored = conn.query<StoredVersionRow>(
    `SELECT ${VERSION_COLUMNS} FROM asset_versions WHERE version_id = $1 AND asset_id = $2`,
    [request.versionId, request.assetId],
  ).rows[0];
  return stored === undefined ? undefined : rowOf(stored);
}

interface StoredHistoryRow extends StoredVersionRow, AssetVersionWriterColumns {
  readonly restoredFromVersionId: string | null;
  readonly creditedName: string | null;
  readonly creditedEmail: string | null;
}

const RESTORED_FROM_VERSION_ID = `(SELECT restored.version_id FROM asset_versions AS restored
         WHERE restored.asset_id = asset_versions.asset_id
           AND restored.seq = asset_versions.restored_from_seq) AS "restoredFromVersionId"`;

const CREDITED_PROFILE = `(SELECT credited.display_name FROM principals AS credited
         WHERE credited.principal_id = asset_versions.principal_id) AS "creditedName",
       (SELECT credited.display_email FROM principals AS credited
         WHERE credited.principal_id = asset_versions.principal_id) AS "creditedEmail"`;

const WRITER_COLUMNS = `principal_id AS "principalId", actor_client_id AS "actorClientId",
  actor_connection_type AS "actorConnectionType", actor_session_name AS "actorSessionName"`;

const HISTORY_COLUMNS = `${VERSION_COLUMNS}, ${WRITER_COLUMNS}, ${RESTORED_FROM_VERSION_ID}, ${CREDITED_PROFILE}`;

function historyEntryOf({
  restoredFromVersionId,
  creditedName,
  creditedEmail,
  principalId,
  actorClientId,
  actorConnectionType,
  actorSessionName,
  ...row
}: StoredHistoryRow): AssetVersionHistoryEntry {
  return {
    ...rowOf(row),
    principalId,
    actorClientId,
    actorConnectionType,
    actorSessionName,
    restoredFromVersionId,
    creditedName,
    creditedEmail,
  };
}

function lookupOf({
  current,
  ...stored
}: StoredHistoryRow & { readonly current: number }): AssetVersionLookup {
  return { ...historyEntryOf(stored), current: current === 1 };
}

export function readAssetVersionEntry(
  conn: BrainTransaction,
  request: { readonly assetId: string; readonly versionId: string },
): AssetVersionLookup | undefined {
  const stored = conn.query<StoredHistoryRow & { readonly current: number }>(
    `SELECT ${HISTORY_COLUMNS},
       seq = (SELECT max(newest.seq) FROM asset_versions AS newest
               WHERE newest.asset_id = asset_versions.asset_id) AS current
       FROM asset_versions WHERE version_id = $1 AND asset_id = $2`,
    [request.versionId, request.assetId],
  ).rows[0];
  return stored === undefined ? undefined : lookupOf(stored);
}

export function readAssetVersionEntryByEtag(
  conn: BrainTransaction,
  request: { readonly assetId: string; readonly etag: string },
): AssetVersionLookup | undefined {
  const digest = parseUploadEtag(request.etag);
  if (digest === undefined || formatUploadEtag(digest) !== request.etag) return undefined;
  const stored = conn.query<StoredHistoryRow & { readonly current: number }>(
    `SELECT ${HISTORY_COLUMNS},
       seq = (SELECT max(newest.seq) FROM asset_versions AS newest
               WHERE newest.asset_id = asset_versions.asset_id) AS current
       FROM asset_versions WHERE asset_id = $1 AND sha256 = $2
        AND (CASE WHEN digest_kind = 'sha256-parts' THEN part_size END) IS $3
      ORDER BY seq DESC LIMIT 1`,
    [request.assetId, digest.value, digest.kind === 'sha256_parts' ? digest.partSize : null],
  ).rows[0];
  return stored === undefined ? undefined : lookupOf(stored);
}

export function listAssetVersionHistory(
  conn: BrainTransaction,
  request: AssetVersionHistoryRequest,
): AssetVersionHistoryPage {
  const stored = conn.query<StoredHistoryRow>(
    `SELECT ${HISTORY_COLUMNS}
       FROM asset_versions
      WHERE asset_id = $1 AND seq < $2 ORDER BY seq DESC LIMIT $3`,
    [request.assetId, request.beforeSeq ?? Number.MAX_SAFE_INTEGER, request.limit + 1],
  ).rows;
  const items = stored.slice(0, request.limit).map(historyEntryOf);
  const last = items.at(-1);
  const page = {
    items,
    nextBeforeSeq: stored.length > request.limit && last !== undefined ? last.seq : null,
  };
  if (request.includeTotalCount !== true) return page;
  const counted = conn.query<{ readonly count: number }>(
    'SELECT count(*) AS count FROM asset_versions WHERE asset_id = $1',
    [request.assetId],
  ).rows[0];
  if (counted === undefined) throw new Error(`Versions were not counted: ${request.assetId}`);
  return { ...page, totalCount: Number(counted.count) };
}
