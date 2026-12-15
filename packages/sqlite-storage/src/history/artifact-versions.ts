import { Buffer } from 'node:buffer';
import { createHash } from 'node:crypto';
import { ARTIFACT_VERSION_MAX_BYTES } from '@inkeep/openknowledge-core';
import type { BrainTransaction } from '../db/contract.ts';
import {
  assembleBinaryPayload,
  StoredPayloadIntegrityError,
  validateBinaryParent,
} from '../persistence/payloads.ts';
import {
  type CaptureRows,
  insertHistoryCapture,
  nextCaptureTime,
  pruneLiveCapturesBeyond,
  readCaptureChunks,
} from './captures.ts';

export const ARTIFACT_HISTORY_RETENTION_LIMIT = 50;

const SKILL_BASELINE_OP = 'skill-baseline';

export interface ArtifactTreeFile {
  readonly path: string;
  readonly bytes: Uint8Array;
}

export interface DecodedArtifactTreeFile {
  readonly path: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
}

export interface ArtifactVersionRecord {
  readonly brainId: string;
  readonly subjectKey: string;
  readonly path: string;
  readonly bytes: Uint8Array;
  readonly createdBy: string;
  readonly onBehalfOf?: string;
}

export interface ArtifactVersionMetadata {
  readonly subjectKey: string;
  readonly path: string;
  readonly sha256: string;
  readonly onBehalfOf?: string;
}

type ArtifactCaptureRow = ArtifactVersionMetadata & {
  readonly captureId: string;
  readonly totalBytes: number;
  readonly createdBy: string;
  readonly createdAt: number;
};

const TREE_MAGIC = Buffer.from('ok-tree-v1\n', 'utf8');

export function encodeArtifactTree(files: readonly ArtifactTreeFile[]): Uint8Array {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const parts: Buffer[] = [TREE_MAGIC];
  let previous: string | undefined;
  for (const file of sorted) {
    if (file.path === previous) throw new Error(`An artifact tree names ${file.path} twice`);
    previous = file.path;
    const path = Buffer.from(file.path, 'utf8');
    const header = Buffer.alloc(8);
    header.writeUInt32BE(path.byteLength, 0);
    header.writeUInt32BE(file.bytes.byteLength, 4);
    parts.push(header, path, Buffer.from(file.bytes));
  }
  return Buffer.concat(parts);
}

export function decodeArtifactTree(bytes: Uint8Array): DecodedArtifactTreeFile[] {
  const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!buffer.subarray(0, TREE_MAGIC.byteLength).equals(TREE_MAGIC))
    throw new StoredPayloadIntegrityError('Stored artifact tree has an unknown header');
  const files: DecodedArtifactTreeFile[] = [];
  let offset = TREE_MAGIC.byteLength;
  while (offset < buffer.byteLength) {
    if (offset + 8 > buffer.byteLength)
      throw new StoredPayloadIntegrityError('Stored artifact tree is truncated');
    const pathLength = buffer.readUInt32BE(offset);
    const byteLength = buffer.readUInt32BE(offset + 4);
    const pathEnd = offset + 8 + pathLength;
    const end = pathEnd + byteLength;
    if (end > buffer.byteLength)
      throw new StoredPayloadIntegrityError('Stored artifact tree is truncated');
    const path = buffer.subarray(offset + 8, pathEnd).toString('utf8');
    const previous = files.at(-1)?.path;
    if (path === '' || (previous !== undefined && previous >= path))
      throw new StoredPayloadIntegrityError('Stored artifact tree paths are out of order');
    files.push({ path, bytes: new Uint8Array(buffer.subarray(pathEnd, end)) });
    offset = end;
  }
  return files;
}

function sha256Of(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function artifactVersionMetadata(record: ArtifactVersionRecord, sha256: string): string {
  const metadata: ArtifactVersionMetadata & { readonly op: typeof SKILL_BASELINE_OP } = {
    op: SKILL_BASELINE_OP,
    subjectKey: record.subjectKey,
    path: record.path,
    sha256,
    ...(record.onBehalfOf === undefined ? {} : { onBehalfOf: record.onBehalfOf }),
  };
  return JSON.stringify(metadata);
}

function parseArtifactVersionMetadata(
  row: { readonly metadata: string; readonly path: string },
  subjectKey: string,
): ArtifactVersionMetadata | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.metadata);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as {
    readonly op?: unknown;
    readonly subjectKey?: unknown;
    readonly path?: unknown;
    readonly sha256?: unknown;
    readonly onBehalfOf?: unknown;
  };
  if (
    record.op !== SKILL_BASELINE_OP ||
    record.subjectKey !== subjectKey ||
    record.path !== row.path ||
    typeof record.sha256 !== 'string'
  )
    return null;
  if (record.onBehalfOf !== undefined && typeof record.onBehalfOf !== 'string') return null;
  return {
    subjectKey,
    path: row.path,
    sha256: record.sha256,
    ...(record.onBehalfOf === undefined ? {} : { onBehalfOf: record.onBehalfOf }),
  };
}

const ARTIFACT_ROWS = 'brain_id = ? AND subject_key = ?';

function artifactRows(brainId: string, subjectKey: string): CaptureRows {
  return { rows: ARTIFACT_ROWS, parameters: [brainId, subjectKey] };
}

export function recordArtifactVersion(
  tx: BrainTransaction,
  record: ArtifactVersionRecord,
): { captureId: string; recorded: boolean } | { refused: 'too-large' } {
  if (record.bytes.byteLength > ARTIFACT_VERSION_MAX_BYTES) return { refused: 'too-large' };
  const sha256 = sha256Of(record.bytes);
  const [newest] = listArtifactCaptures(tx, record);
  if (newest !== undefined && newest.sha256 === sha256)
    return { captureId: newest.captureId, recorded: false };
  const captureId = insertHistoryCapture(tx, record.brainId, {
    subjectKey: record.subjectKey,
    path: record.path,
    metadata: artifactVersionMetadata(record, sha256),
    bytes: record.bytes,
    createdBy: record.createdBy,
    createdAt: nextCaptureTime(tx, artifactRows(record.brainId, record.subjectKey), Date.now()),
  });
  pruneArtifactVersions(tx, {
    brainId: record.brainId,
    subjectKey: record.subjectKey,
    keepCaptureId: captureId,
  });
  return { captureId, recorded: true };
}

function pruneArtifactVersions(
  tx: BrainTransaction,
  input: {
    readonly brainId: string;
    readonly subjectKey: string;
    readonly keepCaptureId: string;
  },
): number {
  return pruneLiveCapturesBeyond(tx, artifactRows(input.brainId, input.subjectKey), {
    keepCaptureId: input.keepCaptureId,
    limit: ARTIFACT_HISTORY_RETENTION_LIMIT,
  });
}

function listArtifactCaptures(
  tx: BrainTransaction,
  input: { readonly brainId: string; readonly subjectKey: string },
): ArtifactCaptureRow[] {
  return tx
    .query<{
      capture_id: string;
      path: string;
      metadata: string;
      total_bytes: number;
      created_by: string;
      created_at: number;
    }>(
      `SELECT capture_id, path, metadata, total_bytes, created_by, created_at
       FROM skill_baselines
       WHERE ${ARTIFACT_ROWS}
       ORDER BY created_at DESC, capture_id DESC`,
      [input.brainId, input.subjectKey],
    )
    .rows.flatMap((row) => {
      const parsed = parseArtifactVersionMetadata(row, input.subjectKey);
      if (parsed === null) return [];
      return [
        {
          ...parsed,
          captureId: row.capture_id,
          totalBytes: Number(row.total_bytes),
          createdBy: row.created_by,
          createdAt: Number(row.created_at),
        },
      ];
    });
}

export function existingArtifactCaptures(
  tx: BrainTransaction,
  input: {
    readonly brainId: string;
    readonly captureIds: readonly string[];
  },
): Set<string> {
  if (input.captureIds.length === 0) return new Set();
  const rows = tx.query<{ capture_id: string }>(
    `SELECT capture_id FROM skill_baselines
     WHERE brain_id = ? AND capture_id IN (${input.captureIds.map(() => '?').join(', ')})`,
    [input.brainId, ...input.captureIds],
  ).rows;
  return new Set(rows.map((row) => row.capture_id));
}

export function readArtifactCaptureById(
  tx: BrainTransaction,
  input: { readonly brainId: string; readonly captureId: string },
): { readonly metadata: ArtifactVersionMetadata; readonly bytes: Uint8Array } | undefined {
  const subjectKey = tx.query<{ subject_key: string }>(
    'SELECT subject_key FROM skill_baselines WHERE capture_id = ? AND brain_id = ?',
    [input.captureId, input.brainId],
  ).rows[0]?.subject_key;
  return subjectKey === undefined ? undefined : readArtifactCapture(tx, { ...input, subjectKey });
}

function readArtifactCapture(
  tx: BrainTransaction,
  input: { readonly brainId: string; readonly subjectKey: string; readonly captureId: string },
): { readonly metadata: ArtifactVersionMetadata; readonly bytes: Uint8Array } | undefined {
  const parent = tx.query<{
    capture_id: string;
    path: string;
    metadata: string;
    bytes0: Uint8Array;
    total_bytes: number;
    chunk_count: number;
  }>(
    `SELECT capture_id, path, metadata, bytes0, total_bytes, chunk_count
     FROM skill_baselines
     WHERE capture_id = ? AND ${ARTIFACT_ROWS}`,
    [input.captureId, input.brainId, input.subjectKey],
  ).rows[0];
  if (parent === undefined) return undefined;
  const metadata = parseArtifactVersionMetadata(parent, input.subjectKey);
  if (metadata === null) return undefined;
  validateBinaryParent(parent);
  if (Number(parent.total_bytes) > ARTIFACT_VERSION_MAX_BYTES)
    throw new StoredPayloadIntegrityError(
      'Stored artifact version exceeds the maximum recorded size',
    );
  const bytes = assembleBinaryPayload(
    parent,
    readCaptureChunks(tx, input.captureId, parent.chunk_count),
  );
  if (sha256Of(bytes) !== metadata.sha256)
    throw new StoredPayloadIntegrityError('Stored artifact version does not match its digest');
  return { metadata, bytes: new Uint8Array(bytes) };
}
