import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { textSiblingOfPage } from '@inkeep/openknowledge-core';
import type {
  FolderSyncOperation,
  FolderSyncOperationKind,
  FolderSyncReceipt,
} from '@inkeep/openknowledge-core/public-api';
import * as Y from 'yjs';
import {
  type AssetId,
  type AssetUploadRow,
  type CloudEtag,
  etagOf,
  parseAssetId,
  pathFold,
  type RelPath,
  type Sha256Hex,
  type StatHints,
  settledEtag,
  wholeFileEtag,
} from '../asset-model.ts';
import { contentHash } from '../content-hash.ts';
import type { CustodyStore, DocKey } from '../custody-store.ts';
import type { FileId } from '../file-id.ts';
import { fileStatHints } from '../fs-identity.ts';
import type { DaemonLogger } from '../logger.ts';
import { serverDocName } from '../rename-sync.ts';
import type { LocalPhase } from './journal.ts';

const EMPTY_REPLICA_UPDATE = Y.encodeStateAsUpdate(new Y.Doc());
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const ASSET_KINDS = [
  'asset_create',
  'asset_update',
  'asset_rename',
  'asset_delete',
] as const satisfies readonly FolderSyncOperationKind[];

export const ASSET_OPERATION_KINDS: ReadonlySet<FolderSyncOperationKind> = new Set(ASSET_KINDS);

export type AssetOperation = Extract<FolderSyncOperation, { kind: (typeof ASSET_KINDS)[number] }>;

type PublishedAssetOperation = Extract<AssetOperation, { kind: 'asset_create' | 'asset_update' }>;

export function isAssetOperation(operation: FolderSyncOperation): operation is AssetOperation {
  return ASSET_OPERATION_KINDS.has(operation.kind);
}

export interface SettledOperation {
  readonly origin: 'approved' | 'automatic';
  readonly operation: FolderSyncOperation;
  readonly receipt: FolderSyncReceipt;
  readonly localPath: string | null;
  readonly source: string | null;
  readonly localSource: string | null;
  readonly assetEtag: CloudEtag | null;
  readonly assetByteLength: number | null;
}

export interface ApprovedLocalState {
  documentBase(relPath: string): string | null;
  assetBase(relPath: string): CloudEtag | null;
  assetCreateApplied(relPath: string): void;
  settle(settled: SettledOperation): Promise<LocalPhase>;
  settleAutomatic(
    operation: Exclude<FolderSyncOperation, AssetOperation>,
    receipt: FolderSyncReceipt,
  ): Promise<LocalPhase>;
}

export type CreatedPageSettlement = 'settled' | 'identity-unconfirmed';

export interface RecoveredAsset {
  readonly assetId: AssetId;
  readonly path: RelPath;
  readonly etag: CloudEtag;
}

export interface LocalPhaseHost {
  readonly custody: CustodyStore;
  readonly workspaceId: string;
  readonly boundFolder: string;
  readonly assertAdmitted: (relPath: string) => void;
  readonly logger: DaemonLogger;
  nextSeq(key: DocKey): number;
  noteAssetCloudChange(assetId: AssetId): void;
  settleRecoveredAsset(upload: AssetUploadRow, applied: RecoveredAsset): Promise<void>;
  dropBinding(docId: string): void;
  clearStuck(docId: string): void;
  relocateStuck(docId: string, relPath: string): void;
  completePageCreate(
    key: DocKey,
    relPath: string,
    committedSource: string,
    localSource: string,
  ): Promise<void>;
  documentKey(docName: string): string;
  settleCreatedPage(relPath: string, cloudIdentity: string): Promise<CreatedPageSettlement>;
  settleDiskLink(relPath: string, target: string | null): void;
}

function statHints(absPath: string): {
  readonly inode: FileId | null;
  readonly fileBirth: string | null;
  readonly size: number | null;
  readonly mtimeMs: number | null;
} {
  try {
    const { inode, fileBirth, size, mtimeMs } = fileStatHints(absPath);
    return { inode, fileBirth, size, mtimeMs };
  } catch {
    return { inode: null, fileBirth: null, size: null, mtimeMs: null };
  }
}

function hexOf(digest: string): string {
  return digest.startsWith('sha256:') ? digest.slice('sha256:'.length) : digest;
}

export class CustodyLocalPhases implements ApprovedLocalState {
  readonly #host: LocalPhaseHost;

  constructor(host: LocalPhaseHost) {
    this.#host = host;
  }

  documentBase(relPath: string): string | null {
    const { custody, workspaceId } = this.#host;
    const mapping = custody.findMappingByPath(workspaceId, relPath);
    if (mapping === null) return null;
    const base = custody.readBase({ workspaceId, docId: mapping.docId });
    return base === null ? null : createHash('sha256').update(base.baseBytes).digest('hex');
  }

  assetBase(relPath: string): CloudEtag | null {
    const settlement = this.#host.custody.assets.byFold(this.#host.workspaceId, pathFold(relPath));
    return settlement === null ? null : settledEtag(settlement);
  }

  assetCreateApplied(relPath: string): void {
    this.#host.custody.assets.forgetPageDemotion(this.#host.workspaceId, pathFold(relPath));
  }

  async settle(settled: SettledOperation): Promise<LocalPhase> {
    const { operation, receipt, localPath } = settled;
    const paths =
      'fromPath' in operation ? [operation.fromPath, operation.toPath] : [operation.path];
    if (localPath !== null) paths.push(localPath);
    for (const path of paths) this.#host.assertAdmitted(path);
    switch (operation.kind) {
      case 'document_create':
        return receipt.item.kind === 'asset'
          ? this.#pageOverTextSibling(settled)
          : this.#documentWritten(operation.path, settled.source, null, settled.localSource);
      case 'document_update':
        return this.#documentWritten(
          operation.path,
          settled.source,
          operation.path,
          settled.localSource,
        );
      case 'document_rename':
        return this.#documentRenamed(operation.fromPath, operation.toPath, 'approved');
      case 'document_delete':
        return this.#documentDeleted(localPath ?? operation.path);
      case 'asset_create':
      case 'asset_update':
        return settled.origin === 'approved'
          ? this.#assetPublished(
              receipt,
              operation,
              settled.assetEtag,
              this.#diskWitness(operation.path),
            )
          : this.#assetRecovered(
              receipt,
              operation,
              localPath ?? operation.path,
              settled.assetEtag,
            );
      case 'asset_rename':
        return this.#assetMoved(receipt, operation.toPath);
      case 'asset_delete':
        return this.#assetDeleted(receipt);
      case 'document_mode':
      case 'symlink_create':
      case 'symlink_delete':
      case 'folder_delete':
        return 'not-required';
    }
  }

  async settleAutomatic(
    operation: Exclude<FolderSyncOperation, AssetOperation>,
    receipt: FolderSyncReceipt,
  ): Promise<LocalPhase> {
    const { assertAdmitted } = this.#host;
    switch (operation.kind) {
      case 'document_create':
        assertAdmitted(operation.path);
        return (await this.#host.settleCreatedPage(operation.path, receipt.item.itemId)) ===
          'settled'
          ? 'done'
          : 'retained';
      case 'document_rename':
        assertAdmitted(operation.fromPath);
        assertAdmitted(operation.toPath);
        return this.#documentRenamed(operation.fromPath, operation.toPath, 'recovered');
      case 'document_delete':
        assertAdmitted(operation.path);
        return this.#documentDeleted(operation.path);
      case 'symlink_create':
        assertAdmitted(operation.path);
        this.#host.settleDiskLink(operation.path, operation.target);
        return 'done';
      case 'symlink_delete':
        assertAdmitted(operation.path);
        this.#host.settleDiskLink(operation.path, null);
        return 'done';
      case 'document_update':
      case 'document_mode':
      case 'folder_delete':
        return 'not-required';
    }
  }

  async #pageOverTextSibling(settled: SettledOperation): Promise<LocalPhase> {
    const { operation, receipt, source, localSource } = settled;
    if (operation.kind !== 'document_create' || source === null || localSource === null)
      return 'retained';
    const textPath = textSiblingOfPage(operation.path);
    const assetId = parseAssetId(receipt.item.itemId);
    if (
      textPath === undefined ||
      assetId === null ||
      receipt.result.state !== 'present' ||
      receipt.result.path !== textPath
    )
      return this.#retained('asset');
    const retired = receipt.produced.find(({ resource }) => resource.kind === 'document')?.resource;
    if (retired?.kind !== 'document') return this.#retained('document');
    const guardedSibling = operation.guards.find(
      ({ resource }) => resource.kind === 'document',
    )?.resource;
    if (
      guardedSibling?.kind !== 'document' ||
      guardedSibling.itemId !== retired.itemId ||
      !receipt.produced.some(
        ({ resource }) => resource.kind === 'path' && resource.path === textPath,
      ) ||
      !receipt.produced.some(
        ({ resource }) => resource.kind === 'path' && resource.path === operation.path,
      )
    )
      return this.#retained('document');
    const { custody, workspaceId, boundFolder } = this.#host;
    const localSibling = custody.findMappingByPath(workspaceId, textPath);
    const textKey: DocKey | null =
      localSibling === null ? null : { workspaceId, docId: localSibling.docId };
    const settledAsset = custody.assets.byAssetId(workspaceId, assetId);
    const base = textKey === null ? null : custody.readBase(textKey);
    const sha256 =
      base === null
        ? settledAsset?.sha256
        : (createHash('sha256').update(base.baseBytes).digest('hex') as Sha256Hex);
    const byteLength = base === null ? settledAsset?.byteLength : base.baseBytes.byteLength;
    if (sha256 === undefined || byteLength === undefined) return this.#retained('asset');
    const assetHints =
      localSibling === null ||
      typeof localSibling.inode !== 'string' ||
      typeof localSibling.size !== 'number' ||
      typeof localSibling.mtimeMs !== 'number'
        ? null
        : {
            ino: localSibling.inode,
            size: localSibling.size,
            mtimeMs: localSibling.mtimeMs,
          };
    const pageKey: DocKey = {
      workspaceId,
      docId: this.#host.documentKey(serverDocName(operation.path)),
    };
    custody.replaceTextDocumentWithAssetAndPage(
      textKey,
      textPath,
      {
        assetId,
        relPath: textPath as RelPath,
        sha256,
        byteLength,
        hints: assetHints,
        etag: etagOf({ kind: 'sha256', value: sha256 }),
      },
      {
        key: pageKey,
        seq: this.#host.nextSeq(pageKey),
        replicaUpdate: EMPTY_REPLICA_UPDATE,
        baseBytes: encoder.encode(source),
        mapping: {
          relPath: operation.path,
          contentHash: contentHash(source),
          ...statHints(join(boundFolder, operation.path)),
        },
      },
    );
    this.#host.noteAssetCloudChange(assetId);
    if (localSibling !== null) {
      this.#host.dropBinding(localSibling.docId);
      this.#host.clearStuck(localSibling.docId);
    }
    await this.#host.completePageCreate(pageKey, operation.path, source, localSource);
    return 'done';
  }

  #documentWritten(
    path: string,
    source: string | null,
    mappedAt: string | null,
    localSource: string | null,
  ): LocalPhase {
    if (source === null) return 'retained';
    const { custody, workspaceId, boundFolder } = this.#host;
    const mapping = mappedAt === null ? null : custody.findMappingByPath(workspaceId, mappedAt);
    if (mappedAt !== null && mapping === null) return this.#retained('document');
    const key: DocKey = {
      workspaceId,
      docId: mapping?.docId ?? this.#host.documentKey(serverDocName(path)),
    };
    custody.commit({
      key,
      seq: this.#host.nextSeq(key),
      replicaUpdate: custody.readReplica(key)?.updateBytes ?? EMPTY_REPLICA_UPDATE,
      baseBytes: encoder.encode(source),
      mapping: {
        relPath: path,
        contentHash: contentHash(localSource ?? source),
        ...statHints(join(boundFolder, path)),
      },
    });
    return 'done';
  }

  #documentRenamed(
    fromPath: string,
    toPath: string,
    settlement: 'approved' | 'recovered',
  ): LocalPhase {
    const { custody, workspaceId, boundFolder } = this.#host;
    const mapping = custody.findMappingByPath(workspaceId, fromPath);
    if (mapping === null) return this.#retained('document');
    const key: DocKey = { workspaceId, docId: mapping.docId };
    this.#host.dropBinding(mapping.docId);
    custody.commitMapping(key, this.#host.nextSeq(key), {
      relPath: toPath,
      contentHash: mapping.contentHash ?? null,
      ...(settlement === 'approved'
        ? statHints(join(boundFolder, toPath))
        : {
            inode: mapping.inode ?? null,
            fileBirth: mapping.fileBirth ?? null,
            size: null,
            mtimeMs: null,
          }),
    });
    if (settlement === 'recovered') this.#host.relocateStuck(mapping.docId, toPath);
    return 'done';
  }

  #documentDeleted(path: string): LocalPhase {
    const { custody, workspaceId } = this.#host;
    const mapping = custody.findMappingByPath(workspaceId, path);
    if (mapping === null) return 'done';
    const key: DocKey = { workspaceId, docId: mapping.docId };
    const base = custody.readBase(key);
    this.#host.dropBinding(mapping.docId);
    custody.commitDeletion(
      key,
      {
        relPath: path,
        contentHash: contentHash(base === null ? '' : decoder.decode(base.baseBytes)),
      },
      this.#host.nextSeq(key),
    );
    return 'done';
  }

  #diskWitness(path: string): StatHints | null {
    const hints = statHints(join(this.#host.boundFolder, path));
    return hints.inode === null || hints.size === null || hints.mtimeMs === null
      ? null
      : { ino: hints.inode, size: hints.size, mtimeMs: hints.mtimeMs };
  }

  async #assetRecovered(
    receipt: FolderSyncReceipt,
    operation: PublishedAssetOperation,
    localPath: string,
    uploadEtag: CloudEtag | null,
  ): Promise<LocalPhase> {
    const { custody, workspaceId } = this.#host;
    const sha256 = hexOf(operation.content.digest);
    const assetId = parseAssetId(receipt.item.itemId);
    if (assetId === null) return this.#retained('asset');
    if (custody.assets.byAssetId(workspaceId, assetId)?.sha256 === sha256) return 'done';
    const upload = custody.assets.uploadAt(workspaceId, pathFold(localPath));
    if (upload?.sha256 !== sha256) return this.#retained('asset');
    await this.#host.settleRecoveredAsset(upload, {
      assetId,
      path: operation.path as RelPath,
      etag: uploadEtag ?? wholeFileEtag(upload.sha256),
    });
    return 'done';
  }

  #assetPublished(
    receipt: FolderSyncReceipt,
    operation: PublishedAssetOperation,
    etag: CloudEtag | null,
    hints: StatHints | null,
  ): LocalPhase {
    const assetId = parseAssetId(receipt.item.itemId);
    if (assetId === null) return this.#retained('asset');
    this.#host.custody.assets.settle(this.#host.workspaceId, {
      assetId,
      relPath: operation.path as RelPath,
      sha256: hexOf(operation.content.digest) as Sha256Hex,
      byteLength: operation.content.length,
      hints,
      ...(etag === null ? {} : { etag }),
    });
    this.#host.noteAssetCloudChange(assetId);
    return 'done';
  }

  #assetMoved(receipt: FolderSyncReceipt, toPath: string): LocalPhase {
    const assetId = parseAssetId(receipt.item.itemId);
    if (assetId === null) return this.#retained('asset');
    this.#host.custody.assets.move(this.#host.workspaceId, assetId, toPath as RelPath);
    this.#host.noteAssetCloudChange(assetId);
    return 'done';
  }

  #assetDeleted(receipt: FolderSyncReceipt): LocalPhase {
    const assetId = parseAssetId(receipt.item.itemId);
    if (assetId === null) return 'retained';
    this.#host.custody.assets.forget(this.#host.workspaceId, assetId);
    this.#host.noteAssetCloudChange(assetId);
    return 'done';
  }

  #retained(lane: 'document' | 'asset'): LocalPhase {
    this.#host.logger.warn(
      { lane },
      'a folder sync change applied in the cloud but its local record was not found',
    );
    return 'retained';
  }
}
