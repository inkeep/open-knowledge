import { type DeletePathSuccess, epochMillisToIso } from '@inkeep/openknowledge-core';
import {
  admittedAssetPath,
  admittedFolderName,
  admittedPath,
  linkedSourcePath,
  refuseBuiltinSkillMember,
} from '../brain-document-name.ts';
import { operationProblem } from '../brain-operation-error.ts';
import { directoryScopeOf } from '../cc1-broadcast.ts';
import type { AssetRecordDeleteRequest, DocumentMutationCondition } from '../storage/providers.ts';
import { assetKindNamesDocument, type PageWrite } from './context.ts';
import { assetMissing, assetUploading, unavailable } from './problems.ts';

interface DeletePathInput {
  readonly documentCondition?: DocumentMutationCondition;
  readonly beforeDelete?: AssetRecordDeleteRequest['beforeDelete'];
  readonly kind: 'file' | 'folder' | 'asset';
  readonly path: string;
  readonly permanent?: true;
  readonly expectedId?: string;
}

export async function deleteBrainPath(
  { application, attribution, actionAccess }: PageWrite,
  requested: DeletePathInput,
): Promise<DeletePathSuccess> {
  const authority = await actionAccess?.require();
  const registry = application.docRegistry;
  refuseBuiltinSkillMember(application.readOnlySkillNames, requested.path);
  const path = linkedSourcePath(registry, requested.path);
  refuseBuiltinSkillMember(application.readOnlySkillNames, path);
  if (
    requested.expectedId === undefined &&
    registry.removeSymlink !== undefined &&
    registry.symlinkAt?.(path) !== undefined
  ) {
    await removeSymlinkAt({ application, attribution }, authority, path);
    return { deletedDocNames: [], trashEntryId: null };
  }
  const input = { ...requested, path };
  if (input.kind === 'asset' && !assetKindNamesDocument(application.docRegistry, input.path)) {
    const deleteAsset = application.docRegistry.deleteAssetRecord;
    if (!deleteAsset)
      throw operationProblem(501, 'asset-delete-unsupported', 'Asset deletion is not supported.');
    const outcome = await deleteAsset.call(application.docRegistry, {
      path: admittedAssetPath(input.path),
      attribution,
      authority,
      ...(input.permanent === true ? { permanent: true } : {}),
      ...(input.expectedId === undefined ? {} : { expectedAssetId: input.expectedId }),
      ...(input.beforeDelete && { beforeDelete: input.beforeDelete }),
    });
    if (!outcome.ok) throw outcome.reason === 'uploading' ? assetUploading() : assetMissing();
    application.signal('files', directoryScopeOf([input.path]));
    return { deletedDocNames: [], ...trashEntryOf(outcome) };
  }
  const mutation = {
    attribution,
    authority,
    ...(input.permanent === true ? { permanent: true as const } : {}),
    ...(input.expectedId === undefined ? {} : { expectedId: input.expectedId }),
    ...(input.documentCondition && { documentCondition: input.documentCondition }),
  };
  const result = await application.deleteDocuments?.(
    input.kind === 'folder'
      ? { scope: 'subtree', path: admittedFolderName(input.path), ...mutation }
      : { scope: 'doc', path: admittedPath(input.path), ...mutation },
  );
  if (!result) throw unavailable('Deletion');
  if (!result.ok) throw operationProblem(404, 'document-not-found', 'Document not found.');
  return {
    deletedDocNames: result.deleted.map(({ path }) => path).sort(),
    ...trashEntryOf(result),
  };
}

async function removeSymlinkAt(
  { application, attribution }: Pick<PageWrite, 'application' | 'attribution'>,
  authority: Awaited<ReturnType<NonNullable<PageWrite['actionAccess']>['require']>> | undefined,
  path: string,
  expectedSymlinkId?: string,
): Promise<void> {
  const remove = application.docRegistry.removeSymlink;
  if (remove === undefined) throw unavailable('Link deletion');
  const removed = await remove.call(application.docRegistry, {
    path,
    attribution,
    authority,
    ...(expectedSymlinkId === undefined ? {} : { expectedSymlinkId }),
  });
  if (!removed.ok) throw operationProblem(404, 'document-not-found', 'Link not found.');
  application.signal('files', directoryScopeOf([path]));
}

export async function deleteBrainSymlink(
  write: PageWrite,
  path: string,
  expectedSymlinkId: string,
): Promise<void> {
  const authority = await write.actionAccess?.require();
  refuseBuiltinSkillMember(write.application.readOnlySkillNames, path);
  await removeSymlinkAt(write, authority, path, expectedSymlinkId);
}

export function trashEntryOf(deletion: {
  readonly trashEntryId?: string;
  readonly trashEntryExpiresAt?: number;
}): Pick<DeletePathSuccess, 'trashEntryId' | 'trashEntryExpiresAt'> {
  if (deletion.trashEntryId === undefined) return { trashEntryId: null };
  return {
    trashEntryId: deletion.trashEntryId,
    ...(deletion.trashEntryExpiresAt === undefined
      ? {}
      : { trashEntryExpiresAt: epochMillisToIso(deletion.trashEntryExpiresAt) }),
  };
}
