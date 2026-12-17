import { posix } from 'node:path';
import type { DeletePathSuccess } from '@inkeep/openknowledge-core';
import type { BrainApplication } from './brain-application.ts';
import {
  admittedAssetPath,
  admittedFolderName,
  linkedPath,
  refuseBuiltinSkillMember,
} from './brain-document-name.ts';
import { BrainOperationError } from './brain-operation-error.ts';
import { assetKindNamesDocument, type PageWrite } from './brain-pages/context.ts';
import { deleteBrainPath, trashEntryOf } from './brain-pages/delete.ts';
import { assetMissing, assetUploading } from './brain-pages/problems.ts';
import { directoryScopeOf } from './cc1-broadcast.ts';
import { isContentScopeRefusal, isLinkLoop } from './content-scope-refusal.ts';
import {
  assertFolderWritable,
  assertFolderWritableNow,
  type FolderBranchCheck,
} from './folder-sync-pause.ts';
import type { TrashPathKind } from './public-api/trash.ts';
import { isAttachmentPutBackError, isContentTrashPutError } from './services/content-trash.ts';
import { refuseReservedDeleteTarget, trashPutFailureProblem } from './services/trash-answers.ts';
import type {
  AssetRecordDeleteRequest,
  AssetRecordDeleteResult,
  CatalogTrash,
  DocTombstone,
  DocumentMutationCondition,
} from './storage/providers.ts';
import { refuseSymlinkedPaths } from './symlinked-path-refusal.ts';

export interface BrainDeleteGuard {
  readonly assertDeleteSource: (path: string) => void;
  readonly resolveAssetPath: (
    path: string,
  ) => { readonly path: string; readonly assetId: string } | undefined;
  readonly folderBranch: FolderBranchCheck;
}

export interface BrainRestoreLinkRefusal {
  readonly refuseSymlinkedRestore: (tombstone: DocTombstone) => Promise<void>;
  readonly assertPlacement: (path: string) => void;
  readonly refuseUnfollowedLink: (path: string) => void;
}

export interface BrainByteJournal {
  decorate(inner: CatalogTrash, links: BrainRestoreLinkRefusal | undefined): CatalogTrash;
  deleteAsset(
    path: string,
    assetId: string,
    run: () => Promise<AssetRecordDeleteResult>,
    assertAtMove?: () => void,
  ): Promise<AssetRecordDeleteResult>;
  holdFolderDelete(path: string): Promise<() => void>;
}

export interface BrainLocalTrash extends BrainDeleteGuard {
  readonly byteJournal?: BrainByteJournal;
}

interface DeletePathInput {
  readonly documentCondition?: DocumentMutationCondition;
  readonly beforeDelete?: AssetRecordDeleteRequest['beforeDelete'];
  readonly kind: TrashPathKind;
  readonly path: string;
  readonly permanent?: true;
  readonly expectedId?: string;
}

const DELETE_ATTACHMENT_ACTION = 'Deleting an attachment';

function admitDeleteSource(
  application: BrainApplication,
  input: DeletePathInput,
  guard: BrainDeleteGuard | undefined,
): void {
  refuseReservedDeleteTarget(input.path);
  if (guard === undefined) return;
  if (input.kind === 'folder') {
    guard.assertDeleteSource(admittedFolderName(input.path));
    return;
  }
  if (input.kind !== 'asset' || assetKindNamesDocument(application.docRegistry, input.path)) return;
  const asset = guard.resolveAssetPath(admittedAssetPath(input.path));
  if (asset !== undefined) guard.assertDeleteSource(asset.path);
}

export function deleteBrainPathPermanently(
  write: PageWrite,
  input: DeletePathInput,
  guard: BrainDeleteGuard | undefined,
): Promise<DeletePathSuccess> {
  admitDeleteSource(write.application, input, guard);
  return deleteBrainPath(write, input);
}

function isDeleteRefusal(cause: unknown): boolean {
  return cause instanceof BrainOperationError || isContentScopeRefusal(cause) || isLinkLoop(cause);
}

function attachmentPutBackFailed(path: string, cause: unknown): BrainOperationError {
  return new BrainOperationError(
    {
      status: 503,
      type: 'urn:openknowledge:error:storage-error',
      title: `The delete failed, and the attachment at ${path} could not be put back. Its only remaining copy is in the brain's trash folder; it returns to ${path} once that path is free.`,
      options: { extensions: { committed: false } },
    },
    { cause },
  );
}

function deleteFailure(error: unknown, target: DeletePathInput): unknown {
  if (isAttachmentPutBackError(error)) return attachmentPutBackFailed(target.path, error);
  if (!isContentTrashPutError(error)) return error;
  if (isDeleteRefusal(error.cause)) return error.cause;
  return trashPutFailureProblem(target, error);
}

async function deleteAssetThroughJournal(
  write: PageWrite,
  input: DeletePathInput,
  local: BrainLocalTrash,
  journal: BrainByteJournal,
): Promise<DeletePathSuccess> {
  const { application, attribution, actionAccess } = write;
  const registry = application.docRegistry;
  const deleteAsset = registry.deleteAssetRecord;
  const asset = local.resolveAssetPath(admittedAssetPath(input.path));
  if (deleteAsset === undefined || asset === undefined) return deleteBrainPath(write, input);
  if (input.expectedId !== undefined && asset.assetId !== input.expectedId) throw assetMissing();
  const authority = await actionAccess?.require();
  const toTrash = input.permanent !== true;
  if (toTrash) await assertFolderWritable(local.folderBranch, DELETE_ATTACHMENT_ACTION);
  const outcome = await journal
    .deleteAsset(
      asset.path,
      asset.assetId,
      () =>
        deleteAsset.call(registry, {
          path: asset.path,
          attribution,
          authority,
          ...(input.permanent === true ? { permanent: true } : {}),
          ...(input.expectedId === undefined ? {} : { expectedAssetId: input.expectedId }),
          ...(input.beforeDelete && { beforeDelete: input.beforeDelete }),
        }),
      toTrash
        ? () => assertFolderWritableNow(local.folderBranch, DELETE_ATTACHMENT_ACTION)
        : undefined,
    )
    .catch((error: unknown) => {
      throw deleteFailure(error, { kind: 'asset', path: asset.path });
    });
  if (!outcome.ok) throw outcome.reason === 'uploading' ? assetUploading() : assetMissing();
  application.signal('files', directoryScopeOf([asset.path]));
  return { deletedDocNames: [], ...trashEntryOf(outcome) };
}

async function deleteFolderHeld(
  write: PageWrite,
  input: DeletePathInput,
  journal: BrainByteJournal,
): Promise<DeletePathSuccess> {
  const release = await journal.holdFolderDelete(input.path).catch((error: unknown) => {
    throw deleteFailure(error, input);
  });
  try {
    return await deleteBrainPath(write, input);
  } finally {
    release();
  }
}

export function deleteBrainPathThroughJournal(
  write: PageWrite,
  requested: DeletePathInput,
  local: BrainLocalTrash,
  journal: BrainByteJournal,
): Promise<DeletePathSuccess> {
  const registry = write.application.docRegistry;
  if (requested.expectedId === undefined && registry.symlinkAt?.(requested.path) !== undefined)
    return deleteBrainPath(write, requested);
  const input = { ...requested, path: linkedPath(registry, requested.path) };
  refuseBuiltinSkillMember(write.application.readOnlySkillNames, input.path);
  admitDeleteSource(write.application, input, local);
  if (input.kind === 'asset' && !assetKindNamesDocument(registry, input.path))
    return deleteAssetThroughJournal(write, input, local, journal);
  if (input.kind === 'folder') return deleteFolderHeld(write, input, journal);
  return deleteBrainPath(write, input);
}

export function restoreLinkRefusal(
  application: BrainApplication,
): BrainRestoreLinkRefusal | undefined {
  const { findSymlink, docRegistry } = application;
  const planRestore = docRegistry.planRestore;
  if (findSymlink === undefined || planRestore === undefined) return undefined;
  return {
    refuseSymlinkedRestore: async (tombstone) => {
      const plan = await planRestore.call(docRegistry, tombstone);
      refuseSymlinkedPaths(findSymlink, 'restore', [
        ...(plan.folder === undefined ? [] : [plan.folder]),
        ...plan.docs.map(({ path }) => path),
      ]);
    },
    assertPlacement: (path) => {
      const parent = posix.dirname(path);
      if (parent !== '.') refuseSymlinkedPaths(findSymlink, 'restore', [parent]);
    },
    refuseUnfollowedLink: (path) => {
      const parent = posix.dirname(path);
      if (parent === '.' || linkedPath(docRegistry, parent) !== parent) return;
      refuseSymlinkedPaths(findSymlink, 'restore', [parent]);
    },
  };
}
