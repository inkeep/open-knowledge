import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import {
  foldAssetName,
  foldCatalogName,
  isStorableAssetName,
  personActor,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainTransaction } from '../db/contract.ts';
import { NEW_ASSET_FILE_FIELDS } from '../db/schema.ts';
import {
  appendAssetVersion,
  type RecordedAssetVersion,
} from '../registry/catalog/asset-versions.ts';
import { isReservedDocName } from '../registry/catalog/names.ts';
import {
  type CatalogContext,
  insertCatalogEvent,
  insertFolderRows,
  sqlCreateAsset,
} from '../registry/catalog/statements.ts';
import type { FolderRowInput } from '../registry/namespace-replica.ts';

export const IMPORTED_ASSET_SESSION = 'local-import';

const MAX_PATH_BYTES = 4096;

export type ImportedAssetPathRefusal = 'invalid-path' | 'reserved-path';

export type ImportedAssetPath =
  | {
      readonly ok: true;
      readonly path: string;
      readonly folders: readonly string[];
      readonly leaf: string;
      readonly foldKey: string;
    }
  | { readonly ok: false; readonly reason: ImportedAssetPathRefusal };

const encoder = new TextEncoder();

export function parseImportedAssetPath(path: string): ImportedAssetPath {
  if (path === '' || path.startsWith('/') || encoder.encode(path).byteLength > MAX_PATH_BYTES)
    return { ok: false, reason: 'invalid-path' };
  const segments = path.split('/');
  if (!segments.every(isStorableAssetName)) return { ok: false, reason: 'invalid-path' };
  const leaf = segments.at(-1) ?? '';
  if (isReservedDocName(path)) return { ok: false, reason: 'reserved-path' };
  const folders = segments.slice(0, -1);
  return {
    ok: true,
    path,
    folders,
    leaf,
    foldKey: [...folders.map(foldCatalogName), foldAssetName(leaf)].join('/'),
  };
}

export interface ImportedAssetRecordInput {
  readonly path: string;
  readonly sha256: string;
  readonly ext: string;
  readonly byteLength: number;
  readonly contentType: string;
  readonly uploadedBy: string;
}

export type ImportedAssetRecordResult =
  | {
      readonly ok: true;
      readonly assetId: string;
      readonly path: string;
      readonly created: false;
    }
  | {
      readonly ok: true;
      readonly assetId: string;
      readonly path: string;
      readonly created: true;
      readonly version: RecordedAssetVersion;
    }
  | { readonly ok: false; readonly reason: ImportedAssetPathRefusal | 'name-taken' };

function liveFolderChild(
  tx: BrainTransaction,
  brainId: string,
  parentFolderId: string | null,
  name: string,
): { readonly folderId: string; readonly name: string } | undefined {
  const row = tx.query<{ folder_id: string; name: string }>(
    `SELECT folder_id, name FROM folders
      WHERE brain_id = ? AND parent_folder_id IS ? AND deleted_at IS NULL
        AND (name = ? OR name_fold = ?)
      ORDER BY name = ? DESC, folder_id LIMIT 1`,
    [brainId, parentFolderId, name, foldCatalogName(name), name],
  ).rows[0];
  return row === undefined ? undefined : { folderId: row.folder_id, name: row.name };
}

export function insertImportedAsset(
  tx: BrainTransaction,
  input: ImportedAssetRecordInput,
  context: { readonly brainId: string; readonly now: () => number },
): ImportedAssetRecordResult {
  const parsed = parseImportedAssetPath(input.path);
  if (!parsed.ok) return parsed;
  const catalog: CatalogContext = { brainId: context.brainId, now: context.now };
  const missingFolders: FolderRowInput[] = [];
  const spelled: string[] = [];
  let parentFolderId: string | null = null;
  for (const segment of parsed.folders) {
    const existing: { readonly folderId: string; readonly name: string } | undefined =
      missingFolders.length === 0
        ? liveFolderChild(tx, context.brainId, parentFolderId, segment)
        : undefined;
    if (existing) {
      parentFolderId = existing.folderId;
      spelled.push(existing.name);
      continue;
    }
    const folderId = generateResourceId('folder');
    missingFolders.push({ folderId, parentFolderId, name: segment, createdAt: context.now() });
    parentFolderId = folderId;
    spelled.push(segment);
  }
  const path = [...spelled, parsed.leaf].join('/');
  const nameFold = foldAssetName(parsed.leaf);
  if (missingFolders.length === 0) {
    const occupant = tx.query<{ asset_id: string; sha256: string }>(
      `SELECT asset_id, sha256 FROM assets
        WHERE brain_id = ? AND parent_folder_id IS ? AND name_fold = ? AND deleted_at IS NULL`,
      [context.brainId, parentFolderId, nameFold],
    ).rows[0];
    if (occupant !== undefined)
      return occupant.sha256 === input.sha256
        ? { ok: true, assetId: occupant.asset_id, path, created: false }
        : { ok: false, reason: 'name-taken' };
  }
  insertFolderRows(catalog, tx, missingFolders);
  const assetId = generateResourceId('asset');
  const timestamp = context.now();
  // oxlint-disable-next-line ok/no-unchecked-executable-bit-write -- an imported file is never executable
  sqlCreateAsset(catalog, tx, {
    assetId,
    parentFolderId,
    name: parsed.leaf,
    nameFold,
    ext: input.ext,
    sha256: input.sha256,
    byteLength: input.byteLength,
    contentType: input.contentType,
    ...NEW_ASSET_FILE_FIELDS,
    uploadedBy: input.uploadedBy,
    uploadedVia: IMPORTED_ASSET_SESSION,
    timestamp,
  });
  const importer = personActor(input.uploadedBy);
  insertCatalogEvent(catalog, tx, {
    docId: null,
    folderId: null,
    assetId,
    op: 'create',
    fromName: null,
    toName: path,
    attribution: {
      actor: input.uploadedBy,
      session: IMPORTED_ASSET_SESSION,
      summary: undefined,
      writer: importer,
    },
  });
  const version = appendAssetVersion(tx, {
    assetId,
    sha256: input.sha256,
    digestKind: 'sha256',
    partSize: null,
    storedKey: '',
    ext: input.ext,
    byteLength: input.byteLength,
    contentType: input.contentType,
    name: parsed.leaf,
    ...NEW_ASSET_FILE_FIELDS,
    source: 'upload',
    session: IMPORTED_ASSET_SESSION,
    writer: importer,
    createdAt: timestamp,
  });
  return { ok: true, assetId, path, created: true, version };
}
