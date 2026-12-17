import { OPENKNOWLEDGE_DIR, RETIRED_CONFIG_DIR } from '@inkeep/openknowledge-core';
import { refusedDestination } from '../brain-document-name.ts';
import { BrainOperationError, operationProblem } from '../brain-operation-error.ts';
import { caseClashProblem } from '../case-clash-refusal.ts';
import { getLogger } from '../runtime-logger.ts';
import { secretPathProblem } from '../secret-path-refusal.ts';
import type { AssetRecordRenameResult, DocRenameResult } from '../storage/providers.ts';
import { storedFileDocumentNameRefusal } from '../stored-file-document-name.ts';

export class StrandedAssetRenameRefusal extends Error {
  readonly extensions: { readonly assetPath: string; readonly strandedDocs: readonly string[] };
  readonly vacatedPath: string;

  constructor(
    cause: unknown,
    extensions: { readonly assetPath: string; readonly strandedDocs: readonly string[] },
    vacatedPath: string,
  ) {
    super('Asset rename refused after some linking pages were rewritten', { cause });
    this.name = 'StrandedAssetRenameRefusal';
    this.extensions = extensions;
    this.vacatedPath = vacatedPath;
  }
}

export function logStrandedUnreported(
  refusal: StrandedAssetRenameRefusal,
  requestId: string | undefined,
): void {
  getLogger('http').error(
    {
      event: 'asset.rename.stranded-unreported',
      requestId,
      assetPath: refusal.extensions.assetPath,
      vacatedPath: refusal.vacatedPath,
      strandedDocs: refusal.extensions.strandedDocs,
    },
    'Asset rename refusal could not carry the stranded page report; these documents link to the vacated path',
  );
}

export function unavailable(what: string): BrainOperationError {
  return operationProblem(501, 'not-implemented', `${what} is unavailable.`);
}

export function nameCollision(path: string): BrainOperationError {
  return operationProblem(409, 'name-collision', `A file named ${path} already exists.`);
}

export function parentFolderCollision(): BrainOperationError {
  return operationProblem(
    409,
    'not-a-folder',
    'A file or pending upload occupies a parent folder path. Choose another folder.',
  );
}

export function pageOverTextDocument(textDocName: string): BrainOperationError {
  return operationProblem(
    409,
    'name-collision',
    `${textDocName} is a text document, so a page can’t be written under that name. Nothing was written. Write to ${textDocName} by its full name with no page extension, or choose another page name.`,
  );
}

export function assetUploading(): BrainOperationError {
  return operationProblem(409, 'asset-uploading', 'The file is still uploading.');
}

export function assetMissing(): BrainOperationError {
  return new BrainOperationError({
    status: 404,
    type: 'urn:openknowledge:error:document-not-found',
    title: 'Asset does not exist.',
    options: { extensions: { resource: 'asset' } },
  });
}

function destinationExists(): BrainOperationError {
  return operationProblem(409, 'document-already-exists', 'Destination already exists.');
}

const MISSING_SOURCE_TITLE = {
  file: 'File does not exist.',
  folder: 'Folder does not exist.',
  unknown: 'Source does not exist.',
} as const;

export function docRenameRefusal(
  refusal: Extract<DocRenameResult, { ok: false }>,
  move: {
    readonly toPath: string;
    readonly to: string;
    readonly source: 'file' | 'folder' | undefined;
  },
): BrainOperationError {
  const { reason } = refusal;
  switch (reason) {
    case 'not-found':
      return operationProblem(
        404,
        'document-not-found',
        MISSING_SOURCE_TITLE[move.source ?? 'unknown'],
      );
    case 'duplicate':
      return destinationExists();
    case 'asset-collision':
      return nameCollision(move.to);
    case 'case-clash':
      return caseClashProblem(move.toPath, refusal.clashesWith);
    case 'secret-path':
      return secretPathProblem(move.toPath);
    case 'invalid-name':
      return refusedDestination(move.to, move.source ?? 'file');
    case 'reserved-name':
      return operationProblem(
        400,
        'reserved-document-name',
        'Reserved document names cannot be renamed.',
      );
    case 'into-own-subtree':
      return operationProblem(400, 'invalid-request', 'Cannot move a folder into its own subtree.');
    default:
      throw new Error(`unhandled document rename refusal: ${String(reason satisfies never)}`);
  }
}

export function assetRenameRefusal(
  refusal: Extract<AssetRecordRenameResult, { ok: false }>,
  path: string,
): BrainOperationError {
  const { reason } = refusal;
  switch (reason) {
    case 'not-found':
      return assetMissing();
    case 'invalid-name':
      return refusedDestination(path);
    case 'destination-exists':
      return destinationExists();
    case 'reserved-path':
      return operationProblem(
        400,
        'reserved-document-name',
        `${OPENKNOWLEDGE_DIR}, ${RETIRED_CONFIG_DIR} and .git are reserved directories.`,
      );
    case 'secret-path':
      return secretPathProblem(path);
    case 'case-clash':
      return caseClashProblem(path, refusal.clashesWith);
    case 'uploading':
      return assetUploading();
    case 'page-extension':
      return storedFileDocumentNameRefusal(path);
    default:
      throw new Error(`unhandled asset rename refusal: ${String(reason satisfies never)}`);
  }
}
