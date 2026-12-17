import type { DuplicatePathSuccess } from '@inkeep/openknowledge-core';
import type { DocumentPath } from '@inkeep/openknowledge-core/document-path';
import type { RawWriterId } from '../agent-id.ts';
import {
  admittedAssetPath,
  admittedFolderName,
  admittedPath,
  linkedSourcePath,
  refuseBuiltinSkillMember,
  refusedDestination,
} from '../brain-document-name.ts';
import {
  type BrainOperationError,
  operationProblem,
  payloadTooLarge,
} from '../brain-operation-error.ts';
import { caseClashProblem } from '../case-clash-refusal.ts';
import { directoryScopeOf } from '../cc1-broadcast.ts';
import { assetKindNamesDocument, type PageWrite } from './context.ts';
import { assetMissing, assetUploading, unavailable } from './problems.ts';

interface DuplicatePathInput {
  readonly assertEtag?: (etag: string) => void;
  readonly assertFolder?: () => void;
  readonly assertContent?: (content: string) => void;
  readonly kind: 'file' | 'folder' | 'asset';
  readonly path: string;
  readonly suppliedWriterId: RawWriterId | undefined;
  readonly expectedAssetId?: string;
  readonly expectedDocId?: string;
}

function duplicateRefusal(reason: string, input: DuplicatePathInput): BrainOperationError {
  switch (reason) {
    case 'not-found':
      return operationProblem(404, 'document-not-found', reason);
    case 'already-exists':
      return operationProblem(409, 'document-already-exists', reason);
    case 'invalid-name':
      return refusedDestination(
        input.path,
        input.kind === 'folder' ? 'folder' : 'file',
        'The copy would have an invalid name. Rename the original before making a copy.',
      );
    case 'reserved-name':
      return operationProblem(400, 'reserved-document-name', reason);
    default:
      return operationProblem(400, 'invalid-request', reason);
  }
}

export async function duplicateBrainPath(
  { application, attribution, actionAccess }: PageWrite,
  requested: DuplicatePathInput,
): Promise<DuplicatePathSuccess & { duplicatedDocNames: DocumentPath[] }> {
  const authority = await actionAccess?.require();
  const input = { ...requested, path: linkedSourcePath(application.docRegistry, requested.path) };
  refuseBuiltinSkillMember(application.readOnlySkillNames, input.path);
  if (
    input.kind === 'asset' &&
    (input.expectedAssetId !== undefined ||
      !assetKindNamesDocument(application.docRegistry, input.path))
  ) {
    const duplicateAsset = application.docRegistry.duplicateAssetRecord;
    if (!duplicateAsset)
      throw operationProblem(
        501,
        'asset-duplicate-unsupported',
        'Asset duplicate is not supported.',
      );
    const { findSymlink } = application;
    const outcome = await duplicateAsset.call(application.docRegistry, {
      path: admittedAssetPath(input.path),
      attribution,
      authority,
      ...(findSymlink === undefined
        ? {}
        : { isTakenOnDisk: (path: string) => findSymlink(path) !== undefined }),
      ...(input.assertEtag && { assertEtag: input.assertEtag }),
      ...(input.expectedAssetId === undefined ? {} : { expectedAssetId: input.expectedAssetId }),
    });
    if (!outcome.ok && outcome.reason === 'invalid-name')
      throw duplicateRefusal(outcome.reason, input);
    if (!outcome.ok) throw outcome.reason === 'uploading' ? assetUploading() : assetMissing();
    application.signal('files', directoryScopeOf([outcome.path]));
    return { kind: 'asset', path: outcome.path, duplicatedDocNames: [] };
  }
  const result = await application.duplicatePath?.(
    input.kind === 'folder'
      ? {
          kind: 'folder',
          path: admittedFolderName(input.path),
          ...(input.assertFolder && { assertFolder: input.assertFolder }),
        }
      : {
          kind: 'file',
          path: admittedPath(input.path),
          ...(input.assertContent && { assertContent: input.assertContent }),
        },
    attribution,
    authority,
    requested.suppliedWriterId,
    requested.expectedDocId,
  );
  if (!result) throw unavailable('Duplicate');
  if (!result.ok && result.reason === 'too-large')
    throw payloadTooLarge('The copy exceeds the duplication limit.', result.size);
  if (!result.ok)
    throw result.reason === 'case-clash'
      ? caseClashProblem(result.path, result.clashesWith)
      : duplicateRefusal(result.reason, input);
  return {
    kind: result.kind,
    path: result.path,
    duplicatedDocNames: [...result.duplicatedDocNames],
  };
}
