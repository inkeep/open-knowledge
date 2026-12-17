import { textSiblingOfPage } from '@inkeep/openknowledge-core';
import type {
  FolderSyncGuardResource,
  FolderSyncOperation,
  FolderSyncOperationRefusalReason,
} from '@inkeep/openknowledge-core/public-api';
import type {
  FolderSyncCatalog,
  FolderSyncFence,
  FolderSyncPathOccupant,
} from '../storage/folder-sync-store.ts';
import { decodeFolderSyncVersion } from './item-version.ts';
import { namesSameDocument, parentPathOf } from './versions.ts';

export type FolderSyncGuardFailure = Extract<
  FolderSyncOperationRefusalReason,
  | 'stale_version'
  | 'identity_changed'
  | 'destination_conflict'
  | 'parent_changed'
  | 'dependency_changed'
  | 'folder_not_empty'
>;

export interface FolderSyncGuardContext {
  readonly projectId: string;
  readonly catalog: FolderSyncCatalog;
  readonly fence: FolderSyncFence;
  readonly bindingId: string;
  readonly batchId: string;
  readonly referenceDigests: ReadonlyMap<string, string>;
}

type Expectation = FolderSyncOperation['guards'][number]['expected'];
type ItemResource = Extract<FolderSyncGuardResource, { readonly kind: 'document' | 'asset' }>;
type PathResource = Extract<FolderSyncGuardResource, { readonly kind: 'path' }>;
type ReferencesResource = Extract<FolderSyncGuardResource, { readonly kind: 'references' }>;

export interface GuardedTextSibling {
  readonly item: ItemResource & { readonly kind: 'document' };
  readonly path: PathResource;
}

export function guardedTextSibling(operation: FolderSyncOperation): GuardedTextSibling | undefined {
  if (operation.kind !== 'document_create') return undefined;
  const siblingPath = textSiblingOfPage(operation.path);
  if (siblingPath === undefined) return undefined;
  const items = operation.guards
    .map(({ resource }) => resource)
    .filter(
      (resource): resource is ItemResource & { readonly kind: 'document' } =>
        resource.kind === 'document',
    );
  const paths = operation.guards
    .map(({ resource }) => resource)
    .filter(
      (resource): resource is PathResource =>
        resource.kind === 'path' && resource.path === siblingPath,
    );
  if (items.length !== 1 || paths.length !== 1) return undefined;
  const item = items[0];
  const path = paths[0];
  return item !== undefined && path !== undefined ? { item, path } : undefined;
}

export function referenceDigestKey(target: ReferencesResource['target']): string {
  return `${target.kind}:${target.itemId}`;
}

function expectedVersion(
  context: FolderSyncGuardContext,
  transaction: unknown,
  resource: FolderSyncGuardResource,
  expected: Expectation,
): string {
  if (expected.kind === 'snapshot') return expected.version;
  return context.fence.readPredecessorPostState(transaction, {
    bindingId: context.bindingId,
    batchId: context.batchId,
    predecessorId: expected.operationId,
    resource,
  });
}

export function expectedOccupantId(
  context: FolderSyncGuardContext,
  transaction: unknown,
  guard: PathGuard,
): string | undefined {
  const token = expectedVersion(context, transaction, guard.resource, guard.expected);
  const expected = decodeFolderSyncVersion(token, context.projectId);
  return expected?.resource === 'path' ? expected.occupant?.itemId : undefined;
}

type OccupantIdentity = Pick<NonNullable<FolderSyncPathOccupant>, 'kind' | 'itemId'> | null;

function sameOccupant(left: OccupantIdentity, right: OccupantIdentity): boolean {
  if (left === null || right === null) return left === right;
  return left.kind === right.kind && left.itemId === right.itemId;
}

function occupiedByAnother(
  context: FolderSyncGuardContext,
  transaction: unknown,
  path: string | undefined,
  itemId: string,
): boolean {
  if (path === undefined) return false;
  const occupant = context.catalog.path(transaction, path).occupant;
  return occupant !== null && occupant.itemId !== itemId;
}

function checkItem(
  context: FolderSyncGuardContext,
  transaction: unknown,
  resource: ItemResource,
  token: string,
  targetPath?: string,
): FolderSyncGuardFailure | undefined {
  const expected = decodeFolderSyncVersion(token, context.projectId);
  if (expected?.resource !== resource.kind || expected.itemId !== resource.itemId)
    return 'stale_version';
  if (targetPath !== undefined && expected.deleted) return 'stale_version';
  const vanished = (observed: { readonly deleted: boolean } | undefined) =>
    (observed === undefined || observed.deleted) &&
    occupiedByAnother(context, transaction, targetPath, resource.itemId);
  if (expected.resource === 'document') {
    const observed = context.catalog.document(transaction, resource.itemId);
    if (vanished(observed)) return 'identity_changed';
    if (
      observed === undefined ||
      observed.epoch !== expected.epoch ||
      observed.headSeq !== expected.seq ||
      observed.pathRevision !== expected.pathRevision ||
      observed.deleted !== expected.deleted ||
      (targetPath !== undefined && !namesSameDocument(observed.path, targetPath))
    )
      return 'stale_version';
    return undefined;
  }
  const observed = context.catalog.asset(transaction, resource.itemId);
  if (vanished(observed)) return 'identity_changed';
  if (
    observed === undefined ||
    observed.contentRevision !== expected.contentRevision ||
    observed.pathRevision !== expected.pathRevision ||
    observed.deleted !== expected.deleted ||
    (targetPath !== undefined && observed.path !== targetPath)
  )
    return 'stale_version';
  return undefined;
}

interface PathCheck {
  readonly occupant: 'absent' | 'unchanged' | 'any';
  readonly createsParent: boolean;
  readonly expectation: Expectation;
  readonly admittedSiblingId?: string;
  readonly renamedInPlace?: ItemResource;
}

function checkPath(
  context: FolderSyncGuardContext,
  transaction: unknown,
  resource: PathResource,
  token: string,
  check: PathCheck,
): FolderSyncGuardFailure | undefined {
  const observed = context.catalog.path(transaction, resource.path);
  const renamedItself = (candidate: OccupantIdentity): boolean =>
    candidate !== null &&
    candidate.kind === check.renamedInPlace?.kind &&
    candidate.itemId === check.renamedInPlace.itemId;
  const occupant =
    (observed.occupant?.kind === 'document' &&
      observed.occupant.itemId === check.admittedSiblingId) ||
    renamedItself(observed.occupant)
      ? null
      : observed.occupant;
  const expected = decodeFolderSyncVersion(token, context.projectId);
  if (expected?.resource !== 'path') return 'stale_version';
  if (check.occupant === 'absent') {
    if (occupant !== null || (expected.occupant !== null && !renamedItself(expected.occupant)))
      return 'destination_conflict';
  } else if (check.occupant === 'unchanged' && !sameOccupant(occupant, expected.occupant))
    return occupant !== null && expected.occupant === null
      ? 'destination_conflict'
      : 'identity_changed';
  const { parent } = resource;
  if (
    parent.kind === 'folder' &&
    (observed.parent.kind !== 'folder' || observed.parent.folderId !== parent.folderId)
  )
    return 'parent_changed';
  if (parent.kind === 'root' && observed.parent.kind !== 'root') return 'parent_changed';
  if (parent.kind === 'new_folder' && check.createsParent !== (observed.parent.kind === 'missing'))
    return 'parent_changed';
  if (parent.kind === 'new_folder' && check.expectation.kind === 'snapshot') return undefined;
  const parentId = observed.parent.kind === 'folder' ? observed.parent.folderId : null;
  return parentId === expected.parentId ? undefined : 'parent_changed';
}

function keepsName(operation: FolderSyncOperation): boolean {
  return operation.kind === 'asset_create' && operation.naming === 'keep';
}

function admittedTextSiblingId(
  context: FolderSyncGuardContext,
  transaction: unknown,
  operation: FolderSyncOperation,
): string | undefined {
  if (operation.kind !== 'document_create') return undefined;
  const siblingPath = textSiblingOfPage(operation.path);
  if (siblingPath === undefined) return undefined;
  const guarded = guardedTextSibling(operation);
  if (guarded === undefined) return undefined;
  const observed = context.catalog.document(transaction, guarded.item.itemId);
  if (observed === undefined || observed.deleted || observed.path !== siblingPath) return undefined;
  const occupant = context.catalog.path(transaction, siblingPath).occupant;
  return occupant?.kind === 'document' && occupant.itemId === guarded.item.itemId
    ? guarded.item.itemId
    : undefined;
}

function renamedInPlace(operation: FolderSyncOperation): ItemResource | undefined {
  if (operation.kind === 'asset_rename') return operation.item.resource;
  if (operation.kind !== 'document_rename') return undefined;
  return textSiblingOfPage(operation.fromPath) === operation.toPath ||
    textSiblingOfPage(operation.toPath) === operation.fromPath
    ? operation.item.resource
    : undefined;
}

function checkFolders(
  context: FolderSyncGuardContext,
  transaction: unknown,
  target: string,
  createsFolders: readonly string[],
): FolderSyncGuardFailure | undefined {
  for (const { path: folder, occupant } of context.catalog.ancestors(transaction, target)) {
    if (occupant !== null && occupant.kind !== 'folder') return 'destination_conflict';
    if (createsFolders.includes(folder) === (occupant !== null)) return 'parent_changed';
  }
  return undefined;
}

function checkReferences(
  context: FolderSyncGuardContext,
  resource: ReferencesResource,
  token: string,
): FolderSyncGuardFailure | undefined {
  const expected = decodeFolderSyncVersion(token, context.projectId);
  const observed = context.referenceDigests.get(referenceDigestKey(resource.target));
  return expected?.resource === 'references' &&
    expected.targetId === resource.target.itemId &&
    observed === expected.digest
    ? undefined
    : 'dependency_changed';
}

type CreatingOperation = Extract<
  FolderSyncOperation,
  {
    readonly kind:
      | 'document_create'
      | 'asset_create'
      | 'document_rename'
      | 'asset_rename'
      | 'symlink_create';
  }
>;

export type PathGuard = Extract<FolderSyncOperation, { readonly kind: 'folder_delete' }>['folder'];

interface RemovedPath {
  readonly guard: PathGuard;
  readonly remains: (
    context: FolderSyncGuardContext,
    transaction: unknown,
  ) => FolderSyncGuardFailure | undefined;
}

interface GuardedShape {
  readonly item?: {
    readonly guard: Extract<FolderSyncOperation, { readonly item: unknown }>['item'];
    readonly path: string;
  };
  readonly destination?: CreatingOperation;
  readonly removed?: RemovedPath;
}

function guardedShape(operation: FolderSyncOperation): GuardedShape {
  switch (operation.kind) {
    case 'document_create':
    case 'asset_create':
    case 'symlink_create':
      return { destination: operation };
    case 'document_update':
    case 'document_mode':
    case 'asset_update':
    case 'document_delete':
    case 'asset_delete':
      return { item: { guard: operation.item, path: operation.path } };
    case 'document_rename':
    case 'asset_rename':
      return { item: { guard: operation.item, path: operation.fromPath }, destination: operation };
    case 'symlink_delete':
      return {
        removed: {
          guard: operation.symlink,
          remains: (context, transaction) => {
            const { occupant } = context.catalog.path(transaction, operation.path);
            return occupant?.kind === 'symlink' && occupant.target === operation.target
              ? undefined
              : 'stale_version';
          },
        },
      };
    case 'folder_delete':
      return {
        removed: {
          guard: operation.folder,
          remains: (context, transaction) => {
            const { occupant } = context.catalog.path(transaction, operation.path);
            return occupant?.kind === 'folder' &&
              !context.catalog.folderHolds(transaction, occupant.itemId)
              ? undefined
              : 'folder_not_empty';
          },
        },
      };
  }
}

export function checkFolderSyncGuards(
  context: FolderSyncGuardContext,
  transaction: unknown,
  operation: FolderSyncOperation,
): FolderSyncGuardFailure | undefined {
  const versionOf = (resource: FolderSyncGuardResource, expected: Expectation) =>
    expectedVersion(context, transaction, resource, expected);
  const { item, destination, removed } = guardedShape(operation);
  if (item !== undefined) {
    const failure = checkItem(
      context,
      transaction,
      item.guard.resource,
      versionOf(item.guard.resource, item.guard.expected),
      item.path,
    );
    if (failure) return failure;
  }
  if (destination !== undefined) {
    const { resource, expected } = destination.destination;
    const parent = parentPathOf(resource.path);
    const folders = destination.effects.createsFolders;
    const siblingId = admittedTextSiblingId(context, transaction, operation);
    const inPlace = renamedInPlace(operation);
    const failure =
      checkPath(context, transaction, resource, versionOf(resource, expected), {
        occupant: keepsName(operation) ? 'any' : 'absent',
        createsParent: parent !== undefined && folders.includes(parent),
        expectation: expected,
        ...(siblingId === undefined ? {} : { admittedSiblingId: siblingId }),
        ...(inPlace === undefined ? {} : { renamedInPlace: inPlace }),
      }) ?? checkFolders(context, transaction, resource.path, folders);
    if (failure) return failure;
  }
  if (removed !== undefined) {
    const { resource, expected } = removed.guard;
    const failure =
      checkPath(context, transaction, resource, versionOf(resource, expected), {
        occupant: 'unchanged',
        createsParent: false,
        expectation: expected,
      }) ?? removed.remains(context, transaction);
    if (failure) return failure;
  }
  const retired = guardedTextSibling(operation);
  for (const { resource, expected } of operation.guards) {
    const token = versionOf(resource, expected);
    const failure =
      resource.kind === 'path'
        ? checkPath(context, transaction, resource, token, {
            occupant: 'unchanged',
            createsParent: false,
            expectation: expected,
          })
        : resource.kind === 'references'
          ? checkReferences(context, resource, token)
          : checkItem(
              context,
              transaction,
              resource,
              token,
              resource === retired?.item ? retired.path.path : undefined,
            );
    if (failure) return failure;
  }
  return undefined;
}
