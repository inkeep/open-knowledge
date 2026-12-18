import type { StoredAssetScanVerdict } from '@inkeep/openknowledge-core';
import type { StoredUploadListingState } from '@inkeep/openknowledge-core/uploads';
import {
  type DocId,
  foldAssetName,
  foldCatalogName,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { FoldCollision } from '../db/catalog-name-folds.ts';
import type { AssetDigestKind, SymlinkTargetKind } from '../db/schema.ts';
import { splitDocFileName } from './catalog/names.ts';
import { portableNameKey } from './catalog/portable-name.ts';

export interface ReplicaFolderNode {
  readonly kind: 'folder';
  readonly folderId: string;
  readonly parentFolderId: string | null;
  readonly name: string;
  readonly createdAt?: number;
}

export interface ReplicaDocNode {
  readonly kind: 'doc';
  readonly id: DocId;
  readonly parentFolderId: string | null;
  readonly name: string;
  readonly currentEpoch: string;
  readonly executable: boolean;
  readonly createdAt?: number;
}

export interface ReplicaAssetNode {
  readonly kind: 'asset';
  readonly assetId: string;
  readonly parentFolderId: string | null;
  readonly name: string;
  readonly nameFold: string;
  readonly ext: string;
  readonly sha256: string;
  readonly digestKind: AssetDigestKind;
  readonly partSize: number | null;
  readonly storedKey: string;
  readonly byteLength: number;
  readonly contentType: string;
  readonly executable: boolean;
  readonly scanVerdict: StoredAssetScanVerdict;
  readonly createdAt?: number;
  readonly updatedAt: number;
  readonly contentModifiedAt: number;
}

export interface ReplicaUploadNode {
  readonly kind: 'upload';
  readonly uploadId: string;
  readonly assetId: string;
  readonly parentFolderId: string | null;
  readonly name: string;
  readonly nameFold: string;
  readonly ext: string;
  readonly byteLength: number;
  readonly state: StoredUploadListingState;
  readonly createdAt?: number;
  readonly updatedAt: number;
}

export interface ReplicaSymlinkNode {
  readonly kind: 'symlink';
  readonly symlinkId: string;
  readonly parentFolderId: string | null;
  readonly name: string;
  readonly nameFold: string;
  readonly target: string;
  readonly targetKind: SymlinkTargetKind;
  readonly createdAt?: number;
}

export type ReplicaNode = ReplicaFolderNode | ReplicaDocNode;

export interface FolderRowInput {
  readonly folderId: string;
  readonly parentFolderId: string | null;
  readonly name: string;
  readonly createdAt?: number;
  readonly holdsFold?: boolean;
}

export interface DocRowInput {
  readonly id: DocId;
  readonly parentFolderId: string | null;
  readonly name: string;
  readonly currentEpoch: string;
  readonly createdAt?: number;
  readonly executable?: boolean;
  readonly holdsFold?: boolean;
}

export type AssetRowInput = Omit<ReplicaAssetNode, 'kind'>;

export type UploadRowInput = Omit<ReplicaUploadNode, 'kind'>;

export type SymlinkRowInput = Omit<ReplicaSymlinkNode, 'kind'>;

interface ChildBucket {
  readonly folders: Map<string, ReplicaFolderNode>;
  readonly docs: Map<string, ReplicaDocNode>;
  readonly folderFolds: Map<string, ReplicaFolderNode[]>;
  readonly docFolds: Map<string, ReplicaDocNode[]>;
  readonly assets: Map<string, ReplicaAssetNode>;
  readonly uploads: Map<string, ReplicaUploadNode>;
  readonly symlinks: Map<string, ReplicaSymlinkNode>;
}

function enlist<T>(index: Map<string, T[]>, name: string, node: T, owner: boolean): void {
  const fold = foldCatalogName(name);
  const group = index.get(fold);
  if (!group) index.set(fold, [node]);
  else if (owner) group.unshift(node);
  else group.push(node);
}

function stemOf(fileName: string): string {
  return splitDocFileName(fileName).leaf;
}

function delist<T>(index: Map<string, T[]> | undefined, name: string, node: T): void {
  const fold = foldCatalogName(name);
  const rest = index?.get(fold)?.filter((entry) => entry !== node);
  if (rest === undefined) return;
  if (rest.length === 0) index?.delete(fold);
  else index?.set(fold, rest);
}

export class NamespaceReplica {
  private readonly nodeById = new Map<string, ReplicaNode>();
  private readonly assetById = new Map<string, ReplicaAssetNode>();
  private readonly uploadByAssetId = new Map<string, ReplicaUploadNode>();
  private readonly symlinkById = new Map<string, ReplicaSymlinkNode>();
  private readonly childrenByParent = new Map<string | null, ChildBucket>();

  static fromRows(
    folderRows: readonly FolderRowInput[],
    docRows: readonly DocRowInput[],
    assetRows: readonly AssetRowInput[] = [],
    uploadRows: readonly UploadRowInput[] = [],
    symlinkRows: readonly SymlinkRowInput[] = [],
  ): NamespaceReplica {
    const replica = new NamespaceReplica();
    const rowsByParent = new Map<string | null, FolderRowInput[]>();
    for (const row of folderRows) {
      const siblings = rowsByParent.get(row.parentFolderId);
      if (siblings) {
        siblings.push(row);
      } else {
        rowsByParent.set(row.parentFolderId, [row]);
      }
    }
    const queue: FolderRowInput[] = [...(rowsByParent.get(null) ?? [])];
    for (let i = 0; i < queue.length; i++) {
      const row = queue[i];
      replica.addFolder(row);
      for (const child of rowsByParent.get(row.folderId) ?? []) queue.push(child);
    }
    if (queue.length !== folderRows.length) {
      throw new Error(
        `folder hierarchy corrupt: ${folderRows.length - queue.length} live folder row(s) unreachable from the content root (parent-link cycle or live child of a deleted parent)`,
      );
    }
    for (const row of docRows) {
      if (row.parentFolderId !== null && !replica.folderById(row.parentFolderId)) {
        throw new Error(
          `folder hierarchy corrupt: live doc ${row.id} references folder ${row.parentFolderId}, which is not a live folder`,
        );
      }
      replica.addDoc(row);
    }
    for (const row of assetRows) {
      if (row.parentFolderId !== null && !replica.folderById(row.parentFolderId)) {
        throw new Error(
          `folder hierarchy corrupt: live asset ${row.assetId} references folder ${row.parentFolderId}, which is not a live folder`,
        );
      }
      replica.addAsset(row);
    }
    for (const row of uploadRows) {
      if (row.parentFolderId !== null && !replica.folderById(row.parentFolderId)) {
        throw new Error(
          `folder hierarchy corrupt: held upload ${row.uploadId} references folder ${row.parentFolderId}, which is not a live folder`,
        );
      }
      replica.addUpload(row);
    }
    for (const row of symlinkRows) {
      if (row.parentFolderId !== null && !replica.folderById(row.parentFolderId)) {
        throw new Error(
          `folder hierarchy corrupt: live symlink ${row.symlinkId} references folder ${row.parentFolderId}, which is not a live folder`,
        );
      }
      replica.addSymlink(row);
    }
    return replica;
  }

  addFolder(row: FolderRowInput): void {
    if (row.parentFolderId !== null) this.requireFolder(row.parentFolderId);
    const bucket = this.bucketFor(row.parentFolderId);
    if (bucket.folders.has(row.name)) {
      throw new Error(
        `namespace replica: folder name ${row.name} is already taken under its parent`,
      );
    }
    const node: ReplicaFolderNode = {
      kind: 'folder',
      folderId: row.folderId,
      parentFolderId: row.parentFolderId,
      name: row.name,
      createdAt: row.createdAt,
    };
    this.nodeById.set(node.folderId, node);
    bucket.folders.set(node.name, node);
    enlist(bucket.folderFolds, node.name, node, row.holdsFold !== false);
  }

  addDoc(row: DocRowInput): void {
    if (row.parentFolderId !== null) this.requireFolder(row.parentFolderId);
    const bucket = this.bucketFor(row.parentFolderId);
    if (bucket.docs.has(row.name)) {
      throw new Error(`namespace replica: doc name ${row.name} is already taken under its parent`);
    }
    const node: ReplicaDocNode = {
      kind: 'doc',
      id: row.id,
      parentFolderId: row.parentFolderId,
      name: row.name,
      currentEpoch: row.currentEpoch,
      executable: row.executable ?? false,
      createdAt: row.createdAt,
    };
    this.nodeById.set(node.id, node);
    bucket.docs.set(node.name, node);
    enlist(bucket.docFolds, stemOf(node.name), node, row.holdsFold !== false);
  }

  setDocExecutable(id: DocId, executable: boolean): void {
    const node = this.nodeById.get(id);
    if (node?.kind !== 'doc') throw new Error(`namespace replica: cannot mark unknown doc ${id}`);
    const bucket = this.bucketFor(node.parentFolderId);
    const marked: ReplicaDocNode = { ...node, executable };
    bucket.docs.set(marked.name, marked);
    const group = bucket.docFolds.get(foldCatalogName(stemOf(marked.name)));
    const slot = group?.indexOf(node) ?? -1;
    if (group !== undefined && slot !== -1) group[slot] = marked;
    this.nodeById.set(marked.id, marked);
  }

  addAsset(row: AssetRowInput): void {
    if (row.parentFolderId !== null) this.requireFolder(row.parentFolderId);
    const bucket = this.bucketFor(row.parentFolderId);
    if (bucket.assets.has(row.nameFold)) {
      throw new Error(
        `namespace replica: asset name ${row.name} is already taken under its parent`,
      );
    }
    const node: ReplicaAssetNode = { kind: 'asset', ...row };
    this.assetById.set(node.assetId, node);
    bucket.assets.set(node.nameFold, node);
  }

  moveAsset(
    assetId: string,
    destination: {
      readonly parentFolderId: string | null;
      readonly name: string;
      readonly nameFold: string;
      readonly updatedAt: number;
    },
  ): void {
    const node = this.assetById.get(assetId);
    if (!node) throw new Error(`namespace replica: cannot move unknown asset ${assetId}`);
    if (destination.parentFolderId !== null) this.requireFolder(destination.parentFolderId);
    const target = this.bucketFor(destination.parentFolderId);
    const occupant = target.assets.get(destination.nameFold);
    if (occupant && occupant.assetId !== assetId) {
      throw new Error(
        `namespace replica: asset name ${destination.name} is already taken under the destination parent`,
      );
    }
    this.childrenByParent.get(node.parentFolderId)?.assets.delete(node.nameFold);
    const moved: ReplicaAssetNode = {
      ...node,
      parentFolderId: destination.parentFolderId,
      name: destination.name,
      nameFold: destination.nameFold,
      updatedAt: destination.updatedAt,
    };
    target.assets.set(moved.nameFold, moved);
    this.assetById.set(assetId, moved);
  }

  removeAsset(assetId: string): void {
    const node = this.assetById.get(assetId);
    if (!node) return;
    this.childrenByParent.get(node.parentFolderId)?.assets.delete(node.nameFold);
    this.assetById.delete(assetId);
  }

  addUpload(row: UploadRowInput): void {
    if (row.parentFolderId !== null) this.requireFolder(row.parentFolderId);
    const bucket = this.bucketFor(row.parentFolderId);
    if (bucket.uploads.has(row.nameFold) || bucket.assets.has(row.nameFold)) {
      throw new Error(
        `namespace replica: upload name ${row.name} is already taken under its parent`,
      );
    }
    const node: ReplicaUploadNode = { kind: 'upload', ...row };
    this.uploadByAssetId.set(node.assetId, node);
    bucket.uploads.set(node.nameFold, node);
  }

  removeUpload(assetId: string): void {
    const node = this.uploadByAssetId.get(assetId);
    if (!node) return;
    this.childrenByParent.get(node.parentFolderId)?.uploads.delete(node.nameFold);
    this.uploadByAssetId.delete(assetId);
  }

  addSymlink(row: SymlinkRowInput): void {
    if (row.parentFolderId !== null) this.requireFolder(row.parentFolderId);
    const bucket = this.bucketFor(row.parentFolderId);
    if (bucket.symlinks.has(row.nameFold)) {
      throw new Error(
        `namespace replica: symlink name ${row.name} is already taken under its parent`,
      );
    }
    const node: ReplicaSymlinkNode = { kind: 'symlink', ...row };
    this.symlinkById.set(node.symlinkId, node);
    bucket.symlinks.set(node.nameFold, node);
  }

  moveSymlink(
    symlinkId: string,
    destination: {
      readonly parentFolderId: string | null;
      readonly name: string;
      readonly nameFold: string;
    },
  ): void {
    const node = this.symlinkById.get(symlinkId);
    if (!node) throw new Error(`namespace replica: cannot move unknown symlink ${symlinkId}`);
    if (destination.parentFolderId !== null) this.requireFolder(destination.parentFolderId);
    const target = this.bucketFor(destination.parentFolderId);
    const occupant = target.symlinks.get(destination.nameFold);
    if (occupant && occupant.symlinkId !== symlinkId) {
      throw new Error(
        `namespace replica: symlink name ${destination.name} is already taken under the destination parent`,
      );
    }
    this.childrenByParent.get(node.parentFolderId)?.symlinks.delete(node.nameFold);
    const moved: ReplicaSymlinkNode = { ...node, ...destination };
    target.symlinks.set(moved.nameFold, moved);
    this.symlinkById.set(symlinkId, moved);
  }

  repointSymlink(symlinkId: string, target: string, targetKind: SymlinkTargetKind): void {
    const node = this.symlinkById.get(symlinkId);
    if (!node) throw new Error(`namespace replica: cannot repoint unknown symlink ${symlinkId}`);
    const repointed: ReplicaSymlinkNode = { ...node, target, targetKind };
    this.childrenByParent.get(node.parentFolderId)?.symlinks.set(node.nameFold, repointed);
    this.symlinkById.set(symlinkId, repointed);
  }

  removeSymlink(symlinkId: string): void {
    const node = this.symlinkById.get(symlinkId);
    if (!node) return;
    this.childrenByParent.get(node.parentFolderId)?.symlinks.delete(node.nameFold);
    this.symlinkById.delete(symlinkId);
  }

  symlinkByFold(parentFolderId: string | null, nameFold: string): ReplicaSymlinkNode | undefined {
    return this.childrenByParent.get(parentFolderId)?.symlinks.get(nameFold);
  }

  symlinks(): ReplicaSymlinkNode[] {
    return [...this.symlinkById.values()];
  }

  uploadByFold(parentFolderId: string | null, nameFold: string): ReplicaUploadNode | undefined {
    return this.childrenByParent.get(parentFolderId)?.uploads.get(nameFold);
  }

  uploadByAsset(assetId: string): ReplicaUploadNode | undefined {
    return this.uploadByAssetId.get(assetId);
  }

  heldUploads(): readonly ReplicaUploadNode[] {
    return [...this.uploadByAssetId.values()];
  }

  uploadsIn(parentFolderId: string | null): readonly ReplicaUploadNode[] {
    return [...(this.childrenByParent.get(parentFolderId)?.uploads.values() ?? [])];
  }

  uploadsUnder(
    folderId: string,
    skip: (folderId: string) => boolean = () => false,
  ): readonly ReplicaUploadNode[] {
    const held: ReplicaUploadNode[] = [];
    const queue: string[] = [folderId];
    for (let i = 0; i < queue.length; i++) {
      const children = this.childrenByParent.get(queue[i]);
      if (!children) continue;
      for (const child of children.folders.values())
        if (!skip(child.folderId)) queue.push(child.folderId);
      held.push(...children.uploads.values());
    }
    return held;
  }

  docsUnder(
    folderId: string,
    skip: (folderId: string) => boolean,
  ): readonly { readonly doc: ReplicaDocNode; readonly relPath: string }[] {
    const found: { readonly doc: ReplicaDocNode; readonly relPath: string }[] = [];
    const queue: { readonly folderId: string; readonly prefix: string }[] = [
      { folderId, prefix: '' },
    ];
    for (let i = 0; i < queue.length; i++) {
      const { folderId: parent, prefix } = queue[i];
      const children = this.childrenByParent.get(parent);
      if (!children) continue;
      for (const child of children.folders.values())
        if (!skip(child.folderId))
          queue.push({ folderId: child.folderId, prefix: `${prefix}${child.name}/` });
      for (const doc of children.docs.values())
        found.push({ doc, relPath: `${prefix}${doc.name}` });
    }
    return found;
  }

  filePathsUnder(folderId: string): readonly string[] {
    const found: string[] = [];
    const queue: { readonly folderId: string; readonly prefix: string }[] = [
      { folderId, prefix: '' },
    ];
    for (let i = 0; i < queue.length; i++) {
      const { folderId: parent, prefix } = queue[i];
      const children = this.childrenByParent.get(parent);
      if (!children) continue;
      for (const child of children.folders.values())
        queue.push({ folderId: child.folderId, prefix: `${prefix}${child.name}/` });
      for (const doc of children.docs.values()) found.push(`${prefix}${doc.name}`);
      for (const asset of children.assets.values()) found.push(`${prefix}${asset.name}`);
      for (const upload of children.uploads.values()) found.push(`${prefix}${upload.name}`);
    }
    return found;
  }

  docsIn(parentFolderId: string | null): readonly ReplicaDocNode[] {
    return [...(this.childrenByParent.get(parentFolderId)?.docs.values() ?? [])];
  }

  foldersIn(parentFolderId: string | null): readonly ReplicaFolderNode[] {
    return [...(this.childrenByParent.get(parentFolderId)?.folders.values() ?? [])];
  }

  assetByFold(parentFolderId: string | null, nameFold: string): ReplicaAssetNode | undefined {
    return this.childrenByParent.get(parentFolderId)?.assets.get(nameFold);
  }

  assetByIdentity(assetId: string): ReplicaAssetNode | undefined {
    return this.assetById.get(assetId);
  }

  assetsIn(parentFolderId: string | null): readonly ReplicaAssetNode[] {
    return [...(this.childrenByParent.get(parentFolderId)?.assets.values() ?? [])];
  }

  occupiedFolds(parentFolderId: string | null, fold: (name: string) => string): Set<string> {
    const bucket = this.childrenByParent.get(parentFolderId);
    const taken = new Set<string>();
    for (const nameFold of bucket?.assets.keys() ?? []) taken.add(nameFold);
    for (const nameFold of bucket?.uploads.keys() ?? []) taken.add(nameFold);
    for (const nameFold of bucket?.symlinks.keys() ?? []) taken.add(nameFold);
    for (const doc of bucket?.docs.values() ?? []) taken.add(fold(doc.name));
    for (const folder of bucket?.folders.values() ?? []) taken.add(fold(folder.name));
    return taken;
  }

  clashingSibling(parentFolderId: string | null, name: string, self?: string): string | undefined {
    const bucket = this.childrenByParent.get(parentFolderId);
    if (!bucket) return undefined;
    const link = bucket.symlinks.get(foldAssetName(name));
    if (link !== undefined && link.symlinkId !== self) return this.pathOf(link);
    const key = portableNameKey(name);
    let clash: string | undefined;
    const holdsExactly = (spelling: string, id: string, path: () => string): boolean => {
      if (id === self) return false;
      if (spelling === name) return true;
      if (clash === undefined && portableNameKey(spelling) === key) clash = path();
      return false;
    };
    for (const node of [...bucket.assets.values(), ...bucket.uploads.values()])
      if (holdsExactly(node.name, node.assetId, () => this.pathOf(node))) return undefined;
    for (const doc of bucket.docs.values())
      if (holdsExactly(doc.name, doc.id, () => this.pathOf(doc))) return undefined;
    for (const folder of bucket.folders.values())
      if (holdsExactly(folder.name, folder.folderId, () => this.pathOf(folder))) return undefined;
    return clash;
  }

  moveNode(
    id: string,
    destination: {
      readonly parentFolderId: string | null;
      readonly name: string;
    },
  ): void {
    const node = this.nodeById.get(id);
    if (!node) throw new Error(`namespace replica: cannot move unknown node ${id}`);
    if (destination.parentFolderId !== null) {
      let ancestor: ReplicaFolderNode | null = this.requireFolder(destination.parentFolderId);
      while (ancestor !== null && node.kind === 'folder') {
        if (ancestor.folderId === node.folderId) {
          throw new Error(`namespace replica: cannot move folder ${id} under its own subtree`);
        }
        ancestor =
          ancestor.parentFolderId === null ? null : this.requireFolder(ancestor.parentFolderId);
      }
    }
    const source = this.childrenByParent.get(node.parentFolderId);
    const target = this.bucketFor(destination.parentFolderId);
    if (node.kind === 'folder') {
      const occupant = target.folders.get(destination.name);
      if (occupant && occupant !== node) {
        throw new Error(
          `namespace replica: folder name ${destination.name} is already taken under the destination parent`,
        );
      }
      source?.folders.delete(node.name);
      delist(source?.folderFolds, node.name, node);
      const moved: ReplicaFolderNode = {
        ...node,
        parentFolderId: destination.parentFolderId,
        name: destination.name,
      };
      target.folders.set(moved.name, moved);
      enlist(target.folderFolds, moved.name, moved, true);
      this.nodeById.set(moved.folderId, moved);
    } else {
      const occupant = target.docs.get(destination.name);
      if (occupant && occupant !== node) {
        throw new Error(
          `namespace replica: doc name ${destination.name} is already taken under the destination parent`,
        );
      }
      source?.docs.delete(node.name);
      delist(source?.docFolds, stemOf(node.name), node);
      const moved: ReplicaDocNode = {
        ...node,
        parentFolderId: destination.parentFolderId,
        name: destination.name,
      };
      target.docs.set(moved.name, moved);
      enlist(target.docFolds, stemOf(moved.name), moved, true);
      this.nodeById.set(moved.id, moved);
    }
  }

  removeNode(id: string): void {
    const node = this.nodeById.get(id);
    if (!node) throw new Error(`namespace replica: cannot remove unknown node ${id}`);
    const siblings = this.childrenByParent.get(node.parentFolderId);
    if (node.kind === 'doc') {
      siblings?.docs.delete(node.name);
      delist(siblings?.docFolds, stemOf(node.name), node);
      this.nodeById.delete(node.id);
      return;
    }
    siblings?.folders.delete(node.name);
    delist(siblings?.folderFolds, node.name, node);
    const queue: string[] = [node.folderId];
    for (let i = 0; i < queue.length; i++) {
      const folderId = queue[i];
      const children = this.childrenByParent.get(folderId);
      if (children) {
        for (const child of children.folders.values()) queue.push(child.folderId);
        for (const doc of children.docs.values()) this.nodeById.delete(doc.id);
        for (const asset of children.assets.values()) this.assetById.delete(asset.assetId);
        for (const upload of children.uploads.values()) this.uploadByAssetId.delete(upload.assetId);
        for (const link of children.symlinks.values()) this.symlinkById.delete(link.symlinkId);
        this.childrenByParent.delete(folderId);
      }
      this.nodeById.delete(folderId);
    }
  }

  resolveFolder(path: string): ReplicaFolderNode | undefined {
    if (path === '') return undefined;
    let parentFolderId: string | null = null;
    let node: ReplicaFolderNode | undefined;
    for (const segment of path.split('/')) {
      node = this.childrenByParent.get(parentFolderId)?.folders.get(segment);
      if (!node) return undefined;
      parentFolderId = node.folderId;
    }
    return node;
  }

  resolveDoc(path: string): ReplicaDocNode | undefined {
    const slash = path.lastIndexOf('/');
    let parentFolderId: string | null = null;
    if (slash >= 0) {
      const parent = this.resolveFolder(path.slice(0, slash));
      if (!parent) return undefined;
      parentFolderId = parent.folderId;
    }
    const fileName = slash < 0 ? path : path.slice(slash + 1);
    return this.childrenByParent.get(parentFolderId)?.docs.get(fileName);
  }

  resolveDocSpelling(path: string): ReplicaDocNode | undefined {
    const exact = this.resolveDoc(path);
    if (exact) return exact;
    const slash = path.lastIndexOf('/');
    let parentFolderId: string | null = null;
    if (slash >= 0) {
      const parent = this.resolveFolderByFold(path.slice(0, slash));
      if (!parent) return undefined;
      parentFolderId = parent.folderId;
    }
    const fileName = slash < 0 ? path : path.slice(slash + 1);
    const fold = foldCatalogName(fileName);
    return (
      this.childrenByParent.get(parentFolderId)?.docs.get(fileName) ??
      this.stemOccupants(parentFolderId, fileName).find((doc) => foldCatalogName(doc.name) === fold)
    );
  }

  resolveNode(path: string): ReplicaNode | undefined {
    return this.resolveFolder(path) ?? this.resolveDoc(path);
  }

  folderOccupants(parentFolderId: string | null, name: string): readonly ReplicaFolderNode[] {
    return this.childrenByParent.get(parentFolderId)?.folderFolds.get(foldCatalogName(name)) ?? [];
  }

  stemOccupants(parentFolderId: string | null, fileName: string): readonly ReplicaDocNode[] {
    return (
      this.childrenByParent.get(parentFolderId)?.docFolds.get(foldCatalogName(stemOf(fileName))) ??
      []
    );
  }

  folderNamed(parentFolderId: string | null, name: string): ReplicaFolderNode | undefined {
    return (
      this.childrenByParent.get(parentFolderId)?.folders.get(name) ??
      this.folderOccupants(parentFolderId, name)[0]
    );
  }

  folderChild(parentFolderId: string | null, name: string): ReplicaFolderNode | undefined {
    return this.childrenByParent.get(parentFolderId)?.folders.get(name);
  }

  resolveFolderByFold(path: string): ReplicaFolderNode | undefined {
    if (path === '') return undefined;
    let parentFolderId: string | null = null;
    let node: ReplicaFolderNode | undefined;
    for (const segment of path.split('/')) {
      node = this.folderNamed(parentFolderId, segment);
      if (!node) return undefined;
      parentFolderId = node.folderId;
    }
    return node;
  }

  foldCollisions(): readonly FoldCollision[] {
    const collisions: FoldCollision[] = [];
    for (const [parentFolderId, bucket] of this.childrenByParent) {
      for (const [kind, index] of [
        ['folder', bucket.folderFolds],
        ['doc', bucket.docFolds],
      ] as const) {
        for (const group of index.values()) {
          if (group.length < 2) continue;
          collisions.push({
            kind,
            parentFolderId,
            ids: group.map((node) => (node.kind === 'folder' ? node.folderId : node.id)),
          });
        }
      }
    }
    return collisions;
  }

  docById(id: DocId): ReplicaDocNode | undefined {
    const node = this.nodeById.get(id);
    return node?.kind === 'doc' ? node : undefined;
  }

  folderById(id: string): ReplicaFolderNode | undefined {
    const node = this.nodeById.get(id);
    return node?.kind === 'folder' ? node : undefined;
  }

  pathOf(node: { readonly name: string; readonly parentFolderId: string | null }): string {
    const segments = [node.name];
    let parentFolderId = node.parentFolderId;
    while (parentFolderId !== null) {
      const parent = this.requireFolder(parentFolderId);
      segments.push(parent.name);
      parentFolderId = parent.parentFolderId;
    }
    return segments.reverse().join('/');
  }

  *walk(): IterableIterator<{ readonly node: ReplicaNode; readonly path: string }> {
    const queue: Array<{ parentFolderId: string | null; prefix: string }> = [
      { parentFolderId: null, prefix: '' },
    ];
    for (let i = 0; i < queue.length; i++) {
      const { parentFolderId, prefix } = queue[i];
      const bucket = this.childrenByParent.get(parentFolderId);
      if (!bucket) continue;
      for (const node of bucket.folders.values()) {
        const path = prefix === '' ? node.name : `${prefix}/${node.name}`;
        yield { node, path };
        queue.push({ parentFolderId: node.folderId, prefix: path });
      }
      for (const node of bucket.docs.values()) {
        yield { node, path: prefix === '' ? node.name : `${prefix}/${node.name}` };
      }
    }
  }

  private bucketFor(parentFolderId: string | null): ChildBucket {
    let bucket = this.childrenByParent.get(parentFolderId);
    if (!bucket) {
      bucket = {
        folders: new Map(),
        docs: new Map(),
        folderFolds: new Map(),
        docFolds: new Map(),
        assets: new Map(),
        uploads: new Map(),
        symlinks: new Map(),
      };
      this.childrenByParent.set(parentFolderId, bucket);
    }
    return bucket;
  }

  private requireFolder(id: string): ReplicaFolderNode {
    const node = this.nodeById.get(id);
    if (node?.kind !== 'folder') {
      throw new Error(`namespace replica: ${id} is not a live folder`);
    }
    return node;
  }
}
