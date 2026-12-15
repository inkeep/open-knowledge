import { randomUUID } from 'node:crypto';
import { isTextDocumentName } from '@inkeep/openknowledge-core';
import { localDiskNameHazard } from '@inkeep/openknowledge-core/asset-naming';
import { SKILL_FILE_ASSET_EXT } from '@inkeep/openknowledge-core/asset-type';
import { generateResourceId } from '@inkeep/openknowledge-core/resource-ids';
import { fileRouteOfName } from '@inkeep/openknowledge-core/route-admit';
import { skillCompanionDocumentPaths } from '@inkeep/openknowledge-core/skills-catalog/served-skill';
import type { DocDeleteEntry } from '@inkeep/openknowledge-server/storage-runtime';
import {
  type DocFileSuffix,
  type DocId,
  type DocName,
  type ExecCatalogMovedDoc,
  type ExecCatalogPlan,
  type ExecCatalogRefusal,
  type ExecCatalogRequest,
  foldAssetName,
  foldCatalogName,
  type HostNameRules,
  parseDocId,
} from '@inkeep/openknowledge-server/storage-runtime';
import type { BrainTransaction } from '../../db/open.ts';
import { NEW_ASSET_FILE_FIELDS, NEW_ASSET_SCAN_VERDICT } from '../../db/schema.ts';
import { assetEtagOf } from '../asset-records.ts';
import type {
  FolderRowInput,
  NamespaceReplica,
  ReplicaFolderNode,
  ReplicaSymlinkNode,
  ReplicaUploadNode,
} from '../namespace-replica.ts';
import { isReservedLinkPath, symlinkRecordRefusal } from '../symlink-records.ts';
import type { UploadMove } from '../uploads/upload-records.ts';
import { traceAssetMutation } from './asset-telemetry.ts';
import {
  type AssetVersionContent,
  type AssetVersionRecorded,
  type AssetVersionRow,
  appendAssetVersion,
  writtenAssetVersionSource,
} from './asset-versions.ts';
import { filenameOf, isReservedDocName, splitPath } from './names.ts';
import { portableNameKey } from './portable-name.ts';
import {
  type CarriedDocMove,
  type CatalogContext,
  insertCatalogEvent,
  insertFolderRows,
  sqlCreateAsset,
  sqlCreateDoc,
  sqlCreateSymlink,
  sqlDeleteAsset,
  sqlDeleteDoc,
  sqlDeleteSubtree,
  sqlDeleteSymlink,
  sqlLiveAssetsUnder,
  sqlRecordSubtreeDocRenames,
  sqlRenameAsset,
  sqlRenameDoc,
  sqlRenameFolder,
  sqlRenameSymlink,
  sqlReplaceAssetContent,
  sqlRewriteCommentFileLinks,
  sqlSetDocExecutable,
} from './statements.ts';
import { traceSymlinkMutation } from './symlink-telemetry.ts';
import { sqlJoinFolderTombstone } from './trash.ts';

const TWIN = Symbol('normalization twin');

interface FolderTwin {
  readonly twinOf: string;
}

function isTwin(planned: string | null | FolderTwin): planned is FolderTwin {
  return planned !== null && typeof planned === 'object';
}

type AssetSlotOccupant =
  | { readonly kind: 'asset'; readonly assetId: string; readonly slot: string }
  | { readonly kind: 'held'; readonly upload: ReplicaUploadNode; readonly slot: string }
  | { readonly kind: 'missing' };

export interface CatalogPlannerDeps {
  readonly ctx: CatalogContext;
  readonly replica: NamespaceReplica;
  readonly bump: () => void;
  readonly storedSuffix: (suffix: DocFileSuffix, name: DocName) => DocFileSuffix;
  readonly discardUploadsUnder: (conn: BrainTransaction, folderId: string) => UploadMove[];
  readonly discardUploadEntry: (conn: BrainTransaction, uploadId: string) => UploadMove;
  readonly notifyDiscards: (discards: readonly UploadMove[]) => void;
  readonly replicaApplied?: () => void;
  readonly replicaDiverged: (error: unknown) => void;
  readonly projectsOntoLocalDisk: boolean;
  readonly localDiskNameRules: HostNameRules;
  readonly recordsAssetVersions: boolean;
  readonly onAssetVersionRecorded?: AssetVersionRecorded;
  readonly trashLifetimeMs: number | null;
}

export function planExecCatalog(
  deps: CatalogPlannerDeps,
  request: ExecCatalogRequest,
): ExecCatalogPlan {
  const { ctx, replica, bump } = deps;
  const { attribution } = request;
  const trashLifetimeMs = request.deletes === 'none' ? null : deps.trashLifetimeMs;
  const convertedDocs = new Set(
    (request.importedAssets ?? []).flatMap((asset) =>
      asset.replacesDocument === undefined ? [] : [asset.replacesDocument],
    ),
  );
  const trashedAssets: { readonly assetId: string; readonly path: string }[] = [];
  const recordedVersions: AssetVersionRow[] = [];
  const recordVersion = (
    conn: BrainTransaction,
    assetId: string,
    content: AssetVersionContent,
    createdAt: number,
  ) => {
    if (!deps.recordsAssetVersions) return;
    recordedVersions.push(
      appendAssetVersion(conn, {
        assetId,
        ...content,
        source: writtenAssetVersionSource(attribution, 'upload'),
        session: attribution.session,
        writer: attribution.writer,
        createdAt,
      }),
    );
  };
  const docIds = new Map<DocName, { readonly id: DocId; readonly epoch: string }>();
  const steps: ((conn: BrainTransaction) => void)[] = [];
  const commentMoves = new Map<
    DocId,
    { readonly from: string; readonly fromFile: string; to: string; toFile: string }
  >();
  const recordCommentMove = (
    id: DocId,
    from: string,
    fromFile: string,
    to: string,
    toFile: string,
  ) => {
    const earlier = commentMoves.get(id);
    if (earlier) {
      earlier.to = to;
      earlier.toFile = toFile;
    } else commentMoves.set(id, { from, fromFile, to, toFile });
  };
  const settlers: (() => void)[] = [];
  const removedDocs: DocDeleteEntry[] = [];
  const deletedDocs: DocDeleteEntry[] = [];
  const discards: UploadMove[] = [];
  const deletedAssets: string[] = [];
  const discardedUploads: string[] = [];
  const renamedAssetIds = new Set<string>();
  const refusedAsset = (
    op: 'rename' | 'delete' | 'copy' | 'import' | 'replace',
    reason: ExecCatalogRefusal,
    subject: string,
  ): ExecCatalogPlan => {
    traceAssetMutation(request.origin, op, { outcome: 'refused', refusal: reason });
    return { ok: false, reason, subject };
  };
  const clashed = (subject: string, clashesWith: string): ExecCatalogPlan => ({
    ok: false,
    reason: 'case-clash',
    subject,
    clashesWith,
  });
  const clashedAsset = (
    op: 'rename' | 'copy' | 'import',
    subject: string,
    clashesWith: string,
  ): ExecCatalogPlan => {
    traceAssetMutation(request.origin, op, { outcome: 'refused', refusal: 'case-clash' });
    return clashed(subject, clashesWith);
  };

  const assetSlot = (parentFolderId: string | null, nameFold: string) =>
    `${parentFolderId ?? ''}\u0000${nameFold}`;
  const foldSlot = (parentFolderId: string | null, name: string) =>
    assetSlot(parentFolderId, foldCatalogName(name));
  const plannedFolders = new Map<
    string,
    {
      readonly folderId: string;
      readonly parentFolderId: string | null;
      readonly name: string;
      readonly path: string;
    }
  >();
  const relocated = new Set<string>();
  const childFolder = (
    parentFolderId: string | null,
    segment: string,
    spelling: 'exact' | 'folded',
    view: 'source' | 'destination' = 'destination',
  ): string | typeof TWIN | undefined => {
    const planned = plannedFolders.get(foldSlot(parentFolderId, segment));
    const plannedMatch =
      planned && (spelling === 'folded' || planned.name === segment) ? planned.folderId : undefined;
    if (view === 'destination' && plannedMatch !== undefined) return plannedMatch;
    const occupants = replica
      .folderOccupants(parentFolderId, segment)
      .filter((node) => view === 'source' || !relocated.has(node.folderId));
    const settled =
      occupants.find((node) => node.name === segment) ??
      (spelling === 'folded' ? occupants[0] : undefined);
    if (settled) return settled.folderId;
    if (plannedMatch !== undefined) return plannedMatch;
    return planned || occupants.length > 0 ? TWIN : undefined;
  };
  const underRelocated = (folderId: string | null): boolean => {
    for (let current = folderId; current !== null; ) {
      if (relocated.has(current)) return true;
      current = replica.folderById(current)?.parentFolderId ?? null;
    }
    return false;
  };
  const settledDocAt = (name: string) => {
    const doc = replica.resolveDoc(name);
    return doc && !underRelocated(doc.parentFolderId) ? doc : undefined;
  };
  const folderAt = (path: string): string | typeof TWIN | undefined => {
    let parentFolderId: string | null = null;
    for (const segment of path.split('/')) {
      const next = childFolder(parentFolderId, segment, 'exact');
      if (next === undefined || next === TWIN) return next;
      parentFolderId = next;
    }
    return parentFolderId ?? undefined;
  };
  const planFolders = (
    path: string,
    spelling: 'exact' | 'folded' = 'exact',
  ): string | null | FolderTwin => {
    if (path === '') return null;
    let parentFolderId: string | null = null;
    const missingFolders: FolderRowInput[] = [];
    const segments = path.split('/');
    for (const [depth, segment] of segments.entries()) {
      const existing: string | typeof TWIN | undefined =
        missingFolders.length === 0 ? childFolder(parentFolderId, segment, spelling) : undefined;
      if (existing === TWIN) return { twinOf: twinPath(parentFolderId, segment) };
      if (existing !== undefined) {
        parentFolderId = existing;
        continue;
      }
      if (missingFolders.length === 0) {
        const clash = clashIn(parentFolderId, segment);
        if (clash !== undefined) return { twinOf: clash };
      }
      const folderId = generateResourceId('folder');
      missingFolders.push({ folderId, parentFolderId, name: segment, createdAt: ctx.now() });
      plannedFolders.set(foldSlot(parentFolderId, segment), {
        folderId,
        parentFolderId,
        name: segment,
        path: segments.slice(0, depth + 1).join('/'),
      });
      parentFolderId = folderId;
    }
    if (missingFolders.length > 0) {
      steps.push((conn) => insertFolderRows(ctx, conn, missingFolders));
      settlers.push(() => {
        for (const folder of missingFolders) replica.addFolder(folder);
      });
    }
    return parentFolderId;
  };

  const moved = new Map<
    string,
    {
      readonly id: DocId;
      readonly suffix: DocFileSuffix;
      readonly epoch: string;
      readonly executable: boolean;
    }
  >();
  const vacated = new Set<string>();
  const liveDoc = (name: string) => {
    const planned = moved.get(name);
    if (planned) return planned;
    if (vacated.has(name)) return undefined;
    const existing = replica.resolveDoc(name);
    return existing
      ? {
          id: existing.id,
          suffix: existing.suffix,
          epoch: existing.currentEpoch,
          executable: existing.executable,
        }
      : undefined;
  };
  const departed = new Set<DocId>();
  const plannedDocs = new Map<
    string,
    { readonly id: DocId; readonly suffix: DocFileSuffix; readonly leaf: string }
  >();
  const plannedSlotOf = new Map<DocId, string>();
  const plannedPageFolds = new Map<
    DocId,
    { readonly parentFolderId: string | null; readonly name: DocName; readonly file: string }
  >();
  const releaseSlot = (id: DocId) => {
    const held = plannedSlotOf.get(id);
    if (held !== undefined) plannedDocs.delete(held);
    plannedSlotOf.delete(id);
    plannedPageFolds.delete(id);
  };
  const claimSlot = (
    parentFolderId: string | null,
    name: DocName,
    id: DocId,
    suffix: DocFileSuffix,
  ) => {
    const { leaf } = splitPath(name);
    const slot = foldSlot(parentFolderId, leaf);
    releaseSlot(id);
    plannedDocs.set(slot, { id, suffix, leaf });
    plannedSlotOf.set(id, slot);
    plannedPageFolds.set(id, { parentFolderId, name, file: `${leaf}${suffix}` });
  };
  const foldOccupant = (parentFolderId: string | null, leaf: string, self?: DocId) => {
    const planned = plannedDocs.get(foldSlot(parentFolderId, leaf));
    if (planned && planned.id !== self) return planned;
    const settled = replica
      .docOccupants(parentFolderId, leaf)
      .find((node) => node.id !== self && !departed.has(node.id));
    return settled ? { id: settled.id, suffix: settled.suffix, leaf: settled.name } : undefined;
  };

  for (const written of request.writtenDocs ?? []) {
    const source = liveDoc(written.name);
    if (!source || source.epoch !== written.epoch)
      return { ok: false, reason: 'not-found', subject: written.name };
  }

  const { removedSymlinks = [], renamedSymlinks = [], createdSymlinks = [] } = request;
  const refusedLink = (
    op: 'create' | 'remove' | 'rename',
    reason: ExecCatalogRefusal,
    subject: string,
  ): ExecCatalogPlan => {
    traceSymlinkMutation(request.origin, op, { outcome: 'refused', refusal: reason });
    return { ok: false, reason, subject };
  };
  const settledLinkAt = (path: string) => {
    const { parentPath, leaf } = splitPath(path);
    const parentFolderId = parentPath === '' ? null : replica.resolveFolder(parentPath)?.folderId;
    return parentFolderId === undefined
      ? undefined
      : replica.symlinkByFold(parentFolderId, foldAssetName(leaf));
  };
  const departingLinks = new Set<string>();
  const linkTraces: (() => void)[] = [];
  for (const path of removedSymlinks) {
    const source = settledLinkAt(path);
    if (!source) return refusedLink('remove', 'not-found', path);
    departingLinks.add(source.symlinkId);
    steps.push((conn) => {
      sqlDeleteSymlink(ctx, conn, source.symlinkId);
      insertCatalogEvent(ctx, conn, {
        docId: null,
        folderId: null,
        symlinkId: source.symlinkId,
        op: 'delete',
        fromName: path,
        toName: null,
        attribution,
      });
    });
    settlers.push(() => replica.removeSymlink(source.symlinkId));
    linkTraces.push(() =>
      traceSymlinkMutation(request.origin, 'remove', {
        outcome: 'ok',
        target_kind: source.targetKind,
      }),
    );
  }
  const linkRenames: {
    readonly source: ReplicaSymlinkNode;
    readonly from: string;
    readonly to: string;
  }[] = [];
  for (const rename of renamedSymlinks) {
    const source = settledLinkAt(rename.from);
    if (!source) return refusedLink('rename', 'not-found', rename.from);
    departingLinks.add(source.symlinkId);
    linkRenames.push({ source, ...rename });
  }

  const deletedDocBits = new Map<string, boolean>();
  const takeDeletedDocBit = (name: string): boolean => {
    const executable = deletedDocBits.get(name);
    if (executable === undefined)
      throw new Error('a stored file names a replaced document this request does not delete');
    deletedDocBits.delete(name);
    return executable;
  };
  for (const name of request.deletedDocs) {
    const source = liveDoc(name);
    if (!source) return { ok: false, reason: 'not-found', subject: name };
    deletedDocBits.set(name, source.executable);
    const lifetime = convertedDocs.has(name) ? null : trashLifetimeMs;
    steps.push((conn) => sqlDeleteDoc(ctx, conn, source.id, name, attribution, lifetime));
    settlers.push(() => replica.removeNode(source.id));
    deletedDocs.push({ id: source.id, name, epoch: source.epoch });
    vacated.add(name);
    moved.delete(name);
    departed.add(source.id);
    releaseSlot(source.id);
  }

  const deletedFolderIds = new Set<string>();
  for (const path of request.deletedFolders) {
    const folder = replica.resolveFolder(path);
    if (folder) deletedFolderIds.add(folder.folderId);
  }
  const assetClaims = new Map<string, string | null>();
  const claimedSpellings = new Map<string, string>();
  const claimAsset = (slot: string, assetId: string, spelling: string) => {
    assetClaims.set(slot, assetId);
    claimedSpellings.set(slot, spelling);
  };
  const vacatedUploads = new Set<string>();
  const assetIn = (parentFolderId: string | null, nameFold: string): string | undefined => {
    const slot = assetSlot(parentFolderId, nameFold);
    return assetClaims.has(slot)
      ? (assetClaims.get(slot) ?? undefined)
      : replica.assetByFold(parentFolderId, nameFold)?.assetId;
  };
  const heldIn = (parentFolderId: string | null, nameFold: string) =>
    vacatedUploads.has(assetSlot(parentFolderId, nameFold))
      ? undefined
      : replica.uploadByFold(parentFolderId, nameFold);
  const foldersIn = (parentFolderId: string | null) => [
    ...replica
      .foldersIn(parentFolderId)
      .filter((node) => !relocated.has(node.folderId) && !deletedFolderIds.has(node.folderId)),
    ...[...plannedFolders.values()].filter((node) => node.parentFolderId === parentFolderId),
  ];
  function* siblingSpellings(
    parentFolderId: string | null,
    except: string | undefined,
    kinds: 'any' | 'files',
  ): Generator<string> {
    const prefix = assetSlot(parentFolderId, '');
    for (const [slot, spelling] of claimedSpellings) {
      const claimed = assetClaims.get(slot) ?? null;
      if (slot.startsWith(prefix) && claimed !== null && claimed !== except) yield spelling;
    }
    for (const asset of replica.assetsIn(parentFolderId))
      if (asset.assetId !== except && !assetClaims.has(assetSlot(parentFolderId, asset.nameFold)))
        yield asset.name;
    for (const upload of replica.uploadsIn(parentFolderId))
      if (!vacatedUploads.has(assetSlot(parentFolderId, upload.nameFold))) yield upload.name;
    if (kinds === 'files') return;
    for (const [id, claimed] of plannedPageFolds)
      if (id !== except && claimed.parentFolderId === parentFolderId) yield claimed.file;
    for (const node of replica.docsIn(parentFolderId))
      if (node.id !== except && !departed.has(node.id)) yield `${node.name}${node.suffix}`;
    for (const node of foldersIn(parentFolderId)) if (node.folderId !== except) yield node.name;
  }
  const siblingAt = (
    parentFolderId: string | null,
    name: string,
    except?: string,
    kinds: 'any' | 'files' = 'any',
  ): { readonly exact: boolean; readonly spelling: string } | undefined => {
    const key = portableNameKey(name);
    let clash: string | undefined;
    for (const spelling of siblingSpellings(parentFolderId, except, kinds)) {
      if (spelling === name) return { exact: true, spelling };
      if (clash === undefined && portableNameKey(spelling) === key) clash = spelling;
    }
    return clash === undefined ? undefined : { exact: false, spelling: clash };
  };
  const folderPathOf = (folderId: string | null): string => {
    if (folderId === null) return '';
    for (const planned of plannedFolders.values())
      if (planned.folderId === folderId) return planned.path;
    const node = replica.folderById(folderId);
    return node === undefined ? '' : replica.pathOf(node);
  };
  const pathIn = (folderId: string | null, name: string): string => {
    const parent = folderPathOf(folderId);
    return parent === '' ? name : `${parent}/${name}`;
  };
  const clashIn = (
    parentFolderId: string | null,
    name: string,
    except?: string,
  ): string | undefined => {
    const link = replica.symlinkByFold(parentFolderId, foldAssetName(name));
    if (link !== undefined && !departingLinks.has(link.symlinkId))
      return pathIn(parentFolderId, link.name);
    const sibling = siblingAt(parentFolderId, name, except);
    return sibling === undefined || sibling.exact
      ? undefined
      : pathIn(parentFolderId, sibling.spelling);
  };
  const twinPath = (parentFolderId: string | null, segment: string): string => {
    const planned = plannedFolders.get(foldSlot(parentFolderId, segment));
    if (planned !== undefined) return planned.path;
    const occupant = replica
      .folderOccupants(parentFolderId, segment)
      .find((node) => !relocated.has(node.folderId));
    return occupant === undefined ? pathIn(parentFolderId, segment) : replica.pathOf(occupant);
  };
  const folderMoves: {
    readonly source: ReplicaFolderNode;
    readonly from: string;
    readonly to: string;
  }[] = [];
  for (const rename of request.renamedFolders ?? []) {
    for (const path of [rename.from, rename.to])
      if (isReservedDocName(path)) return { ok: false, reason: 'reserved-name', subject: path };
    const source = replica.resolveFolder(rename.from);
    if (!source || relocated.has(source.folderId))
      return { ok: false, reason: 'not-found', subject: rename.from };
    relocated.add(source.folderId);
    folderMoves.push({ source, ...rename });
  }
  folderMoves.sort((a, b) => a.to.split('/').length - b.to.split('/').length);
  const parked = new Set<string>();
  const park = (folder: ReplicaFolderNode) => {
    if (parked.has(folder.folderId)) return;
    parked.add(folder.folderId);
    const parking = {
      folderId: folder.folderId,
      parentFolderId: folder.parentFolderId,
      name: `${folder.name}.${randomUUID()}`,
    };
    steps.push((conn) => sqlRenameFolder(ctx, conn, { ...parking, timestamp: ctx.now() }));
    settlers.push(() => replica.moveNode(parking.folderId, parking));
  };
  for (const { source } of folderMoves) park(source);
  const folderPlacements: {
    readonly folderId: string;
    readonly from: string;
    readonly to: string;
    readonly parentFolderId: string | null;
    readonly leaf: string;
  }[] = [];
  const carriedMoves = new Map<string, CarriedDocMove[]>();
  for (const { source, from, to } of folderMoves) {
    const { parentPath, leaf } = splitPath(to);
    const parentFolderId = planFolders(parentPath);
    if (isTwin(parentFolderId)) return clashed(to, parentFolderId.twinOf);
    const { folderId } = source;
    plannedFolders.set(foldSlot(parentFolderId, leaf), {
      folderId,
      parentFolderId,
      name: leaf,
      path: to,
    });
    for (const replaced of replica.folderOccupants(parentFolderId, leaf))
      if (deletedFolderIds.has(replaced.folderId) && !relocated.has(replaced.folderId))
        park(replaced);
    folderPlacements.push({ folderId, from, to, parentFolderId, leaf });
    steps.push((conn) => {
      sqlRenameFolder(ctx, conn, { folderId, parentFolderId, name: leaf, timestamp: ctx.now() });
      const moves = carriedMoves.get(folderId) ?? [];
      ctx.observer?.docsMoved?.(
        conn,
        moves.map((move) => move.docId),
      );
      insertCatalogEvent(ctx, conn, {
        docId: null,
        folderId,
        op: 'rename',
        fromName: from,
        toName: to,
        attribution,
      });
      sqlRecordSubtreeDocRenames(ctx, conn, { folderId, moves, attribution });
    });
    settlers.push(() => replica.moveNode(folderId, { parentFolderId, name: leaf }));
  }

  for (const rename of request.renamedDocs) {
    for (const path of [rename.from, rename.to])
      if (isReservedDocName(path)) return { ok: false, reason: 'reserved-name', subject: path };
    const source = liveDoc(rename.from);
    if (!source || (rename.expectedId !== undefined && source.id !== rename.expectedId))
      return { ok: false, reason: 'not-found', subject: rename.from };
    const occupant =
      moved.get(rename.to) ?? (vacated.has(rename.to) ? undefined : settledDocAt(rename.to));
    if (occupant && occupant.id !== source.id)
      return { ok: false, reason: 'duplicate', subject: rename.to };
    const { parentPath, leaf } = splitPath(rename.to);
    const parentFolderId = planFolders(parentPath);
    if (isTwin(parentFolderId)) return clashed(rename.to, parentFolderId.twinOf);
    const suffix = deps.storedSuffix(rename.suffix ?? source.suffix, rename.to);
    const twin = foldOccupant(parentFolderId, leaf, source.id);
    if (twin)
      return twin.leaf === leaf
        ? { ok: false, reason: 'duplicate', subject: rename.to }
        : clashed(rename.to, pathIn(parentFolderId, `${twin.leaf}${twin.suffix}`));
    const clash = clashIn(parentFolderId, `${leaf}${suffix}`, source.id);
    if (clash !== undefined) return clashed(rename.to, clash);
    recordCommentMove(
      source.id,
      rename.from,
      filenameOf(source, rename.from),
      rename.to,
      filenameOf({ suffix }, rename.to),
    );
    const { id, epoch } = source;
    departed.add(id);
    claimSlot(parentFolderId, rename.to, id, suffix);
    steps.push((conn) =>
      sqlRenameDoc(ctx, conn, id, {
        parentFolderId,
        leaf,
        suffix,
        from: rename.from,
        to: rename.to,
        attribution,
      }),
    );
    settlers.push(() => replica.moveNode(id, { parentFolderId, name: leaf, suffix }));
    moved.delete(rename.from);
    vacated.add(rename.from);
    moved.set(rename.to, { id, suffix, epoch, executable: source.executable });
    vacated.delete(rename.to);
    docIds.set(rename.to, { id, epoch });
  }

  const existingFolder = (path: string): string | null | undefined => {
    if (path === '') return null;
    let parentFolderId: string | null = null;
    for (const segment of path.split('/')) {
      const next = childFolder(parentFolderId, segment, 'folded', 'source');
      if (next === undefined || next === TWIN) return undefined;
      parentFolderId = next;
    }
    return parentFolderId;
  };
  const isSkillCompanion = (path: string, ext: string | undefined): boolean => {
    if (ext !== SKILL_FILE_ASSET_EXT) return false;
    return skillCompanionDocumentPaths(path).some((document) => {
      const skillPath = document.slice(0, -'/SKILL.md'.length);
      const folderId = folderAt(skillPath);
      if (folderId === undefined || folderId === TWIN) return false;
      for (let current: string | null = folderId; current !== null; ) {
        if (deletedFolderIds.has(current) && !relocated.has(current)) return false;
        if (relocated.has(current)) break;
        current = replica.folderById(current)?.parentFolderId ?? null;
      }
      const slot = foldSlot(folderId, 'SKILL');
      const planned = plannedDocs.get(slot);
      if (
        planned?.suffix === '.md' &&
        plannedPageFolds.get(planned.id)?.name === `${skillPath}/SKILL`
      )
        return true;
      return replica
        .docsIn(folderId)
        .some((doc) => doc.name === 'SKILL' && doc.suffix === '.md' && !departed.has(doc.id));
    });
  };
  const pageExtensionRefusal = (to: string, ext?: string) =>
    request.origin !== 'http' && fileRouteOfName(to) === 'page' && !isSkillCompanion(to, ext);
  const textDocumentNameRefusal = (to: string, ext?: string) =>
    request.origin !== 'http' && isTextDocumentName(to) && !isSkillCompanion(to, ext);
  const unshapedLeaf = (path: string) =>
    deps.projectsOntoLocalDisk && localDiskNameHazard(path, deps.localDiskNameRules) !== null;
  const assetSlotAt = (path: string): AssetSlotOccupant => {
    const { parentPath, leaf } = splitPath(path);
    const parentFolderId = existingFolder(parentPath);
    if (parentFolderId === undefined) return { kind: 'missing' };
    const nameFold = foldAssetName(leaf);
    const slot = assetSlot(parentFolderId, nameFold);
    const assetId = assetIn(parentFolderId, nameFold);
    if (assetId !== undefined) return { kind: 'asset', assetId, slot };
    const upload = heldIn(parentFolderId, nameFold);
    return upload === undefined ? { kind: 'missing' } : { kind: 'held', upload, slot };
  };

  const settledAssetAt = (path: string) => {
    const { parentPath, leaf } = splitPath(path);
    const folderId = parentPath === '' ? null : replica.resolveFolderByFold(parentPath)?.folderId;
    return folderId === undefined ? undefined : replica.assetByFold(folderId, foldAssetName(leaf));
  };

  const replacedAssetIds = new Set<string>();
  for (const replaced of request.replacedAssets ?? []) {
    const source = settledAssetAt(replaced.path);
    if (source === undefined || source.sha256 !== replaced.expectedSha256)
      return refusedAsset('replace', 'not-found', replaced.path);
    const { assetId } = source;
    replacedAssetIds.add(assetId);
    const content = {
      sha256: replaced.sha256,
      digestKind: 'sha256' as const,
      partSize: null,
      storedKey: '',
      ext: replaced.ext,
      byteLength: replaced.byteLength,
      contentType: replaced.contentType,
      executable: source.executable,
      scanVerdict: NEW_ASSET_SCAN_VERDICT,
    };
    const expected = {
      sha256: source.sha256,
      digestKind: source.digestKind,
      partSize: source.partSize,
    };
    const timestamp = ctx.now();
    steps.push((conn) => {
      if (
        // oxlint-disable-next-line ok/no-unchecked-executable-bit-write -- an exec overwrite keeps the replaced file's bit
        !sqlReplaceAssetContent(ctx, conn, {
          assetId,
          expected,
          ...content,
          uploadedBy: attribution.actor,
          uploadedVia: attribution.session,
          timestamp,
        })
      )
        throw new Error('the replaced file changed after the plan read it');
      insertCatalogEvent(ctx, conn, {
        docId: null,
        folderId: null,
        assetId,
        op: 'replace',
        fromName: replaced.path,
        toName: replaced.path,
        attribution,
      });
      if (assetEtagOf(expected) !== assetEtagOf(content))
        recordVersion(conn, assetId, { ...content, name: source.name }, timestamp);
    });
    settlers.push(() => {
      const live = replica.assetByIdentity(assetId);
      if (live === undefined) return;
      replica.removeAsset(assetId);
      replica.addAsset({
        ...live,
        ...content,
        updatedAt: timestamp,
        contentModifiedAt: timestamp,
      });
    });
  }

  for (const path of request.deletedAssets ?? []) {
    const occupant = assetSlotAt(path);
    if (occupant.kind === 'missing') return refusedAsset('delete', 'not-found', path);
    if (occupant.kind === 'held') {
      const { uploadId, assetId, state } = occupant.upload;
      if (state === 'uploading') return refusedAsset('delete', 'asset-uploading', path);
      vacatedUploads.add(occupant.slot);
      steps.push((conn) => {
        discards.push(deps.discardUploadEntry(conn, uploadId));
      });
      settlers.push(() => replica.removeUpload(assetId));
      discardedUploads.push(path);
      continue;
    }
    const { assetId } = occupant;
    assetClaims.set(occupant.slot, null);
    steps.push((conn) => {
      sqlDeleteAsset(ctx, conn, assetId, ctx.now(), trashLifetimeMs);
      insertCatalogEvent(ctx, conn, {
        docId: null,
        folderId: null,
        assetId,
        op: 'delete',
        fromName: path,
        toName: null,
        attribution,
      });
    });
    settlers.push(() => replica.removeAsset(assetId));
    deletedAssets.push(path);
    trashedAssets.push({ assetId, path });
  }

  for (const rename of request.renamedAssets ?? []) {
    for (const path of [rename.from, rename.to])
      if (isReservedDocName(path)) return refusedAsset('rename', 'reserved-name', path);
    if (unshapedLeaf(rename.to)) return refusedAsset('rename', 'invalid-name', rename.to);
    const source = assetSlotAt(rename.from);
    if (source.kind === 'missing') return refusedAsset('rename', 'not-found', rename.from);
    if (source.kind === 'held') return refusedAsset('rename', 'asset-uploading', rename.from);
    if (foldCatalogName(rename.from) === foldCatalogName(rename.to)) continue;
    const sourceAsset = replica.assetByIdentity(source.assetId);
    if (pageExtensionRefusal(rename.to, sourceAsset?.ext))
      return refusedAsset('rename', 'page-extension', rename.to);
    const target = splitPath(rename.to);
    const parentFolderId = planFolders(target.parentPath, 'folded');
    if (isTwin(parentFolderId)) return clashedAsset('rename', rename.to, parentFolderId.twinOf);
    const nameFold = foldAssetName(target.leaf);
    const { assetId } = source;
    assetClaims.set(source.slot, null);
    const holder = siblingAt(parentFolderId, target.leaf, assetId);
    if (holder !== undefined)
      return holder.exact
        ? refusedAsset('rename', 'name-collision', rename.to)
        : clashedAsset('rename', rename.to, pathIn(parentFolderId, holder.spelling));
    if (textDocumentNameRefusal(rename.to, sourceAsset?.ext))
      return refusedAsset('rename', 'page-extension', rename.to);
    renamedAssetIds.add(assetId);
    claimAsset(assetSlot(parentFolderId, nameFold), assetId, target.leaf);
    const destination = { parentFolderId, name: target.leaf, nameFold, updatedAt: ctx.now() };
    steps.push((conn) => {
      sqlRenameAsset(ctx, conn, { assetId, ...destination, timestamp: destination.updatedAt });
      insertCatalogEvent(ctx, conn, {
        docId: null,
        folderId: null,
        assetId,
        op: 'rename',
        fromName: rename.from,
        toName: rename.to,
        attribution,
      });
    });
    settlers.push(() => replica.moveAsset(assetId, destination));
  }

  for (const folder of request.deletedFolders) {
    const source = replica.resolveFolder(folder);
    if (!source) return { ok: false, reason: 'not-found', subject: folder };
    const { folderId } = source;
    const uploading = replica
      .uploadsUnder(folderId, (id) => relocated.has(id))
      .find((held) => held.state === 'uploading');
    if (uploading !== undefined)
      return refusedAsset('delete', 'asset-uploading', replica.pathOf(uploading));
    steps.push((conn) => {
      for (const asset of sqlLiveAssetsUnder(ctx, conn, folderId)) {
        const path = `${folder}/${asset.relPath}`;
        insertCatalogEvent(ctx, conn, {
          docId: null,
          folderId: null,
          assetId: asset.assetId,
          op: 'delete',
          fromName: path,
          toName: null,
          attribution,
        });
        deletedAssets.push(path);
      }
      for (const discard of deps.discardUploadsUnder(conn, folderId)) {
        discards.push(discard);
        discardedUploads.push(replica.pathOf(discard.before));
      }
      for (const row of sqlDeleteSubtree(ctx, conn, folderId, folder, attribution, trashLifetimeMs))
        removedDocs.push(row);
      if (trashLifetimeMs !== null) {
        const under = (path: string) => path.startsWith(`${folder}/`);
        sqlJoinFolderTombstone(ctx, conn, folderId, {
          docIds: [
            ...deletedDocs
              .filter((doc) => under(doc.name) && !convertedDocs.has(doc.name))
              .map((doc) => doc.id),
            ...(request.joinedRemovals?.docIds ?? []),
          ],
          assetIds: trashedAssets
            .filter((asset) => under(asset.path))
            .map((asset) => asset.assetId),
          folderIds: request.joinedRemovals?.folderIds ?? [],
        });
      }
    });
    settlers.push(() => replica.removeNode(folderId));
  }

  for (const name of request.createdFolders) {
    if (isReservedDocName(name)) return { ok: false, reason: 'reserved-name', subject: name };
    const existing = folderAt(name);
    if (existing !== undefined && existing !== TWIN) continue;
    const folderId = planFolders(name);
    if (isTwin(folderId)) return clashed(name, folderId.twinOf);
    if (folderId === null) throw new Error('folder create planned no rows for an unresolved path');
    steps.push((conn) =>
      insertCatalogEvent(ctx, conn, {
        docId: null,
        folderId,
        op: 'create',
        fromName: null,
        toName: name,
        attribution,
      }),
    );
  }

  for (const created of request.createdDocs) {
    const { name } = created;
    const suffix = deps.storedSuffix(created.suffix, name);
    if (isReservedDocName(name)) return { ok: false, reason: 'reserved-name', subject: name };
    const existing = moved.get(name) ?? (vacated.has(name) ? undefined : settledDocAt(name));
    if (existing)
      return {
        ok: false,
        reason: existing.suffix === suffix ? 'duplicate' : 'name-collision',
        subject: name,
      };
    const { parentPath, leaf } = splitPath(name);
    const parentFolderId = planFolders(parentPath);
    if (isTwin(parentFolderId)) return clashed(name, parentFolderId.twinOf);
    const occupant = foldOccupant(parentFolderId, leaf);
    if (occupant)
      return occupant.leaf === leaf
        ? {
            ok: false,
            reason: occupant.suffix === suffix ? 'duplicate' : 'name-collision',
            subject: name,
          }
        : clashed(name, pathIn(parentFolderId, `${occupant.leaf}${occupant.suffix}`));
    const clash = clashIn(parentFolderId, `${leaf}${suffix}`);
    if (clash !== undefined) return clashed(name, clash);
    const id = parseDocId(generateResourceId('document'));
    const currentEpoch = randomUUID();
    claimSlot(parentFolderId, name, id, suffix);
    docIds.set(name, { id, epoch: currentEpoch });
    const createdAt = ctx.now();
    steps.push((conn) =>
      sqlCreateDoc(ctx, conn, {
        id,
        currentEpoch,
        parentFolderId,
        leaf,
        suffix,
        name,
        createdAt,
        attribution,
      }),
    );
    settlers.push(() =>
      replica.addDoc({
        id,
        parentFolderId,
        name: leaf,
        suffix,
        currentEpoch,
        createdAt,
      }),
    );
  }

  for (const copy of request.createdAssets) {
    if (isReservedDocName(copy.to)) return refusedAsset('copy', 'reserved-name', copy.to);
    if (unshapedLeaf(copy.to)) return refusedAsset('copy', 'invalid-name', copy.to);
    const source = settledAssetAt(copy.from);
    if (source === undefined) return refusedAsset('copy', 'not-found', copy.from);
    if (pageExtensionRefusal(copy.to, source.ext))
      return refusedAsset('copy', 'page-extension', copy.to);

    const { parentPath, leaf } = splitPath(copy.to);
    const parentFolderId = planFolders(parentPath, 'folded');
    if (isTwin(parentFolderId)) return clashedAsset('copy', copy.to, parentFolderId.twinOf);
    const nameFold = foldAssetName(leaf);
    const holder = siblingAt(parentFolderId, leaf);
    if (holder !== undefined)
      return holder.exact
        ? refusedAsset('copy', 'name-collision', copy.to)
        : clashedAsset('copy', copy.to, pathIn(parentFolderId, holder.spelling));
    if (textDocumentNameRefusal(copy.to, source.ext))
      return refusedAsset('copy', 'page-extension', copy.to);

    const timestamp = ctx.now();
    const assetId = generateResourceId('asset');
    claimAsset(assetSlot(parentFolderId, nameFold), assetId, leaf);
    const row = {
      assetId,
      parentFolderId,
      name: leaf,
      nameFold,
      ext: source.ext,
      sha256: source.sha256,
      digestKind: source.digestKind,
      partSize: source.partSize,
      storedKey: source.storedKey,
      byteLength: source.byteLength,
      contentType: source.contentType,
      executable: NEW_ASSET_FILE_FIELDS.executable,
      scanVerdict: source.scanVerdict,
    };
    steps.push((conn) => {
      // oxlint-disable-next-line ok/no-unchecked-executable-bit-write -- an exec copy or duplicate is never executable
      sqlCreateAsset(ctx, conn, {
        ...row,
        uploadedBy: attribution.actor,
        uploadedVia: null,
        timestamp,
      });
      insertCatalogEvent(ctx, conn, {
        docId: null,
        folderId: null,
        assetId,
        op: 'create',
        fromName: null,
        toName: copy.to,
        attribution,
      });
      recordVersion(conn, assetId, row, timestamp);
    });
    settlers.push(() =>
      replica.addAsset({
        ...row,
        createdAt: timestamp,
        updatedAt: timestamp,
        contentModifiedAt: timestamp,
      }),
    );
  }

  for (const imported of request.importedAssets ?? []) {
    if (isReservedDocName(imported.path))
      return refusedAsset('import', 'reserved-name', imported.path);
    if (unshapedLeaf(imported.path)) return refusedAsset('import', 'invalid-name', imported.path);
    if (request.origin !== 'exec' && pageExtensionRefusal(imported.path))
      return refusedAsset('import', 'page-extension', imported.path);
    const { parentPath, leaf } = splitPath(imported.path);
    const parentFolderId = planFolders(parentPath);
    if (isTwin(parentFolderId)) return clashedAsset('import', imported.path, parentFolderId.twinOf);
    const nameFold = foldAssetName(leaf);
    const holder = siblingAt(parentFolderId, leaf);
    if (holder !== undefined)
      return holder.exact
        ? refusedAsset('import', 'name-collision', imported.path)
        : clashedAsset('import', imported.path, pathIn(parentFolderId, holder.spelling));
    if (request.origin !== 'exec' && textDocumentNameRefusal(imported.path, imported.ext))
      return refusedAsset('import', 'page-extension', imported.path);
    const executable =
      imported.replacesDocument === undefined
        ? NEW_ASSET_FILE_FIELDS.executable
        : takeDeletedDocBit(imported.replacesDocument);

    const timestamp = ctx.now();
    const assetId = generateResourceId('asset');
    claimAsset(assetSlot(parentFolderId, nameFold), assetId, leaf);
    const row = {
      assetId,
      parentFolderId,
      name: leaf,
      nameFold,
      ext: imported.ext,
      sha256: imported.sha256,
      digestKind: 'sha256' as const,
      partSize: null,
      storedKey: '',
      byteLength: imported.byteLength,
      contentType: imported.contentType,
      ...NEW_ASSET_FILE_FIELDS,
      executable,
    };
    steps.push((conn) => {
      // oxlint-disable-next-line ok/no-unchecked-executable-bit-write -- an exec import is never executable unless it replaces a document deleted in this request, whose catalog bit it keeps
      sqlCreateAsset(ctx, conn, {
        ...row,
        uploadedBy: attribution.actor,
        uploadedVia: attribution.session,
        timestamp,
      });
      insertCatalogEvent(ctx, conn, {
        docId: null,
        folderId: null,
        assetId,
        op: 'create',
        fromName: null,
        toName: imported.path,
        attribution,
      });
      recordVersion(conn, assetId, row, timestamp);
    });
    settlers.push(() =>
      replica.addAsset({
        ...row,
        createdAt: timestamp,
        updatedAt: timestamp,
        contentModifiedAt: timestamp,
      }),
    );
  }

  const plannedLinkSlots = new Set<string>();
  const linkSlot = (op: 'create' | 'rename', path: string) => {
    if (isReservedLinkPath(path)) return refusedLink(op, 'reserved-name', path);
    const { parentPath, leaf } = splitPath(path);
    const parentFolderId = planFolders(parentPath);
    if (isTwin(parentFolderId)) return clashed(path, parentFolderId.twinOf);
    const nameFold = foldAssetName(leaf);
    const slot = assetSlot(parentFolderId, nameFold);
    const settled = replica.symlinkByFold(parentFolderId, nameFold);
    if (
      plannedLinkSlots.has(slot) ||
      (settled !== undefined && !departingLinks.has(settled.symlinkId)) ||
      siblingAt(parentFolderId, leaf) !== undefined
    )
      return refusedLink(op, 'name-collision', path);
    plannedLinkSlots.add(slot);
    return { parentFolderId, name: leaf, nameFold };
  };
  for (const { source, from, to } of linkRenames) {
    const destination = linkSlot('rename', to);
    if ('ok' in destination) return destination;
    let copiesForgotten = 0;
    steps.push((conn) => {
      copiesForgotten = sqlRenameSymlink(ctx, conn, {
        symlinkId: source.symlinkId,
        ...destination,
      });
      insertCatalogEvent(ctx, conn, {
        docId: null,
        folderId: null,
        symlinkId: source.symlinkId,
        op: 'rename',
        fromName: from,
        toName: to,
        attribution,
      });
    });
    settlers.push(() => replica.moveSymlink(source.symlinkId, destination));
    linkTraces.push(() =>
      traceSymlinkMutation(request.origin, 'rename', {
        outcome: 'ok',
        target_kind: source.targetKind,
        ...(copiesForgotten > 0 ? { copies_forgotten: copiesForgotten } : {}),
      }),
    );
  }
  for (const created of createdSymlinks) {
    if (unshapedLeaf(created.path)) return refusedLink('create', 'invalid-name', created.path);
    const invalid = symlinkRecordRefusal(created.path, created.target);
    if (invalid !== undefined)
      return refusedLink(
        'create',
        invalid === 'reserved-path' ? 'reserved-name' : 'invalid-name',
        created.path,
      );
    const destination = linkSlot('create', created.path);
    if ('ok' in destination) return destination;
    const row = {
      symlinkId: generateResourceId('symlink'),
      ...destination,
      target: created.target,
      targetKind: created.targetKind,
      createdAt: ctx.now(),
    };
    let copiesForgotten = 0;
    steps.push((conn) => {
      copiesForgotten = sqlCreateSymlink(ctx, conn, row);
      insertCatalogEvent(ctx, conn, {
        docId: null,
        folderId: null,
        symlinkId: row.symlinkId,
        op: 'create',
        fromName: null,
        toName: created.path,
        attribution,
      });
    });
    settlers.push(() => replica.addSymlink(row));
    linkTraces.push(() =>
      traceSymlinkMutation(request.origin, 'create', {
        outcome: 'ok',
        target_kind: created.targetKind,
        dangling: created.targetKind === 'unknown',
        hops: created.hops,
        ...(copiesForgotten > 0 ? { copies_forgotten: copiesForgotten } : {}),
      }),
    );
  }

  for (const page of plannedPageFolds.values()) {
    const holder = siblingAt(page.parentFolderId, page.file, undefined, 'files');
    if (holder !== undefined)
      return holder.exact
        ? { ok: false, reason: 'name-collision', subject: page.name }
        : clashed(page.name, pathIn(page.parentFolderId, holder.spelling));
  }
  for (const folder of plannedFolders.values()) {
    const holder = siblingAt(folder.parentFolderId, folder.name, undefined, 'files');
    if (holder !== undefined)
      return holder.exact
        ? { ok: false, reason: 'name-collision', subject: folder.path }
        : clashed(folder.path, pathIn(folder.parentFolderId, holder.spelling));
  }

  const executableChanges: { readonly name: DocName; readonly executable: boolean }[] = [];
  for (const mode of request.executableDocs ?? []) {
    const target = liveDoc(mode.name);
    if (target === undefined || target.id !== mode.id)
      return { ok: false, reason: 'not-found', subject: mode.name };
    if (target.executable === mode.executable) continue;
    const { id } = target;
    executableChanges.push({ name: mode.name, executable: mode.executable });
    steps.push((conn) => {
      // oxlint-disable-next-line ok/no-unchecked-executable-bit-write -- a folder sync document_mode operation's bit, which the request carries only with the bound folder identity its execute request proved
      sqlSetDocExecutable(ctx, conn, id, mode.executable);
    });
    settlers.push(() => replica.setDocExecutable(id, mode.executable));
  }

  const movedDocs: ExecCatalogMovedDoc[] = [];
  for (const placement of folderPlacements) {
    const { folderId, parentFolderId } = placement;
    const holder = siblingAt(parentFolderId, placement.leaf, folderId);
    if (holder !== undefined)
      return holder.exact
        ? { ok: false, reason: 'name-collision', subject: placement.to }
        : clashed(placement.to, pathIn(parentFolderId, holder.spelling));
    const carried: CarriedDocMove[] = [];
    const skip = (id: string) => relocated.has(id) || deletedFolderIds.has(id);
    for (const { doc, relPath } of replica.docsUnder(folderId, skip)) {
      if (departed.has(doc.id)) continue;
      const to = `${placement.to}/${relPath}`;
      docIds.set(to, { id: doc.id, epoch: doc.currentEpoch });
      const from = `${placement.from}/${relPath}`;
      movedDocs.push({ from, to });
      recordCommentMove(doc.id, from, filenameOf(doc, from), to, filenameOf(doc, to));
      carried.push({ docId: doc.id, from, to });
    }
    carriedMoves.set(folderId, carried);
  }

  const commentRenames = new Map<string, string>();
  for (const move of commentMoves.values()) {
    if (move.from !== move.to) commentRenames.set(move.from, move.to);
    if (move.fromFile !== move.toFile) commentRenames.set(move.fromFile, move.toFile);
  }

  return {
    ok: true,
    docIds,
    executableChanges,
    sql: (conn) => {
      recordedVersions.length = 0;
      for (const step of steps) step(conn);
      if (commentRenames.size > 0) sqlRewriteCommentFileLinks(ctx, conn, commentRenames);
    },
    settle: () => {
      try {
        for (const settle of settlers) settle();
        deps.replicaApplied?.();
      } catch (error) {
        deps.replicaDiverged(error);
      }
      bump();
      deps.notifyDiscards(discards);
      if (recordedVersions.length > 0) deps.onAssetVersionRecorded?.(recordedVersions);
      const { origin, assetLinkRewrites, createdAssets, importedAssets = [] } = request;
      if (renamedAssetIds.size > 0)
        traceAssetMutation(origin, 'rename', {
          outcome: 'ok',
          affected: renamedAssetIds.size,
          ...(assetLinkRewrites === undefined ? {} : { rewrites: assetLinkRewrites }),
        });
      if (deletedAssets.length > 0)
        traceAssetMutation(origin, 'delete', { outcome: 'ok', affected: deletedAssets.length });
      if (createdAssets.length > 0)
        traceAssetMutation(origin, 'copy', { outcome: 'ok', affected: createdAssets.length });
      if (importedAssets.length > 0)
        traceAssetMutation(origin, 'import', { outcome: 'ok', affected: importedAssets.length });
      if (replacedAssetIds.size > 0)
        traceAssetMutation(origin, 'replace', { outcome: 'ok', affected: replacedAssetIds.size });
      for (const trace of linkTraces) trace();
      return { removedDocs, deletedDocs, deletedAssets, discardedUploads, movedDocs };
    },
  };
}
