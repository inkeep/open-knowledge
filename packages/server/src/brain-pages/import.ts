import { assertNeverProblemType, DOCUMENT_IMPORT_MAX_BYTES } from '@inkeep/openknowledge-core';
import { assetCollisionCandidates } from '@inkeep/openknowledge-core/asset-naming';
import {
  ASSET_CLASS_PROBE_BYTES,
  cloudAssetClassFor,
  cloudUploadContentType,
  decodeWholeFileUtf8,
} from '@inkeep/openknowledge-core/asset-type';
import { STORAGE_LIMIT_REACHED_MESSAGES } from '@inkeep/openknowledge-core/cloud-constants';
import { isReservedCatalogPath } from '@inkeep/openknowledge-core/constants/cc1';
import { type DocumentPath, storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  documentImportRouteAndAdmit,
  isDocumentName,
  type OutOfScopeReason,
} from '@inkeep/openknowledge-core/route-admit';
import { SECRET_FILE_HEAD_BYTES } from '@inkeep/openknowledge-core/secret-paths';
import { sha256Hex, type UploadChannel } from '@inkeep/openknowledge-core/uploads';
import { validateDestinationPath } from '@inkeep/openknowledge-core/util/doc-name';
import { formatFileSize } from '@inkeep/openknowledge-core/utils/file-size';
import type { RawWriterId } from '../agent-id.ts';
import type { BrainActionAccess, BrainActionAuthority } from '../brain-action-authority.ts';
import type { BrainApplication } from '../brain-application.ts';
import { catalogRouteScope } from '../brain-create-route.ts';
import { admittedPath, invalidDestination, refusedDestination } from '../brain-document-name.ts';
import {
  BrainOperationError,
  CommittedChangeError,
  operationProblem,
  payloadTooLarge,
} from '../brain-operation-error.ts';
import { agentWriteProblemOf } from '../brain-responses.ts';
import { caseClashProblem } from '../case-clash-refusal.ts';
import type {
  BrainUploadProblemType,
  BrainUploadRefusal,
} from '../mcp/brain/shared/upload-answers.ts';
import type {
  BrainDocumentImportResult,
  BrainExistingPage,
  BrainUploadActor,
  BrainUploadCredential,
  BrainUploadInput,
  BrainUploadResult,
} from '../mcp/brain/tools/upload.ts';
import { boundedAttributes } from '../operation-tracing.ts';
import { overTextSibling, takenFromTextSibling } from '../page-create-over-text-sibling.ts';
import { getLogger } from '../runtime-logger.ts';
import { secretPathProblem } from '../secret-path-refusal.ts';
import { isAdmissibleDocumentName } from '../storage/admit-doc-name.ts';
import type { DocId } from '../storage/doc-id.ts';
import {
  type AgentWriteAttribution,
  AgentWriteRefusedError,
  QuarantinedDocumentError,
} from '../storage/providers.ts';
import { type PageWrite, recordPageCreator, textSiblingTakeover } from './context.ts';
import { parentFolderCollision, unavailable } from './problems.ts';

export type ImportedFileUpload<Type extends BrainUploadProblemType = BrainUploadProblemType> = (
  actor: BrainUploadActor,
  input: BrainUploadInput,
  actionAccess?: BrainActionAccess,
) => Promise<BrainUploadResult<Type>>;

interface UploadRequestAnswer {
  readonly requestId: string;
  readonly channel?: UploadChannel;
  readonly documentId: DocId;
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly deduped: boolean;
}

export type ImportedRequestAnswer = (
  actor: BrainUploadActor,
  answer: UploadRequestAnswer,
  actionAccess?: BrainActionAccess,
) => Promise<BrainUploadRefusal | undefined>;

export const FILE_UPLOAD_GUIDANCE =
  'On Cloud, use brains_uploads_create. For a folder-backed brain, add the file directly to the brain folder.';

export class DocumentImportTooLargeError extends BrainOperationError {
  readonly maxBytes = DOCUMENT_IMPORT_MAX_BYTES;

  constructor() {
    super({
      status: 413,
      type: 'urn:openknowledge:error:payload-too-large',
      title: `Import accepts at most ${DOCUMENT_IMPORT_MAX_BYTES / (1024 * 1024)} MiB. ${FILE_UPLOAD_GUIDANCE}`,
    });
    this.name = 'DocumentImportTooLargeError';
  }
}

export interface DocumentImport {
  readonly path: string;
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly request?: { readonly requestId: string; readonly channel?: UploadChannel };
  readonly credential?: BrainUploadCredential;
  readonly suppliedWriterId?: RawWriterId;
}

export type DocumentImportWrite = Pick<PageWrite, 'application' | 'attribution' | 'actionAccess'>;

type PageImport = Extract<BrainDocumentImportResult, { readonly kind: 'page' }>;
type ImportedDocument = PageImport | (Omit<StoredFileImport, 'kind'> & { readonly kind: 'file' });
type StoredFileImport = Extract<BrainDocumentImportResult, { readonly kind: 'uploaded' }>;
type DocumentImportResult<Type extends BrainUploadProblemType> =
  | PageImport
  | StoredFileImport
  | BrainUploadRefusal<Type>;

const IMPORT_REFUSAL_REASONS = [
  'secret-path',
  'reserved-path',
  'ignored-path',
  'invalid-name',
  'other-name',
  'too-large',
  'name-taken',
  'case-clash',
] as const;

type ImportRefusalReason = (typeof IMPORT_REFUSAL_REASONS)[number];

const importRefusalAttributes = boundedAttributes({
  categories: {
    event: ['asset.import.refused'],
    door: ['document-import'],
    refusal_reason: IMPORT_REFUSAL_REASONS,
  },
  numeric: ['status'],
});

const log = getLogger('document-import');

function refusedImport(
  reason: ImportRefusalReason,
  refusal: BrainOperationError,
): BrainOperationError {
  log.info(
    importRefusalAttributes({
      event: 'asset.import.refused',
      door: 'document-import',
      status: refusal.problem.status,
      refusal_reason: reason,
    }),
    '[document-import] import refused',
  );
  return refusal;
}

function splitFolder(path: string): { readonly folder: string; readonly leaf: string } {
  const slash = path.lastIndexOf('/');
  return slash < 0
    ? { folder: '', leaf: path }
    : { folder: path.slice(0, slash), leaf: path.slice(slash + 1) };
}

const OUT_OF_SCOPE_REFUSAL_REASONS = {
  secret: 'secret-path',
  'reserved-path': 'reserved-path',
  ignored: 'ignored-path',
  name: 'invalid-name',
  size: 'too-large',
} as const satisfies Record<OutOfScopeReason, ImportRefusalReason>;

function outOfScopeProblem(path: string, reason: OutOfScopeReason): BrainOperationError {
  switch (reason) {
    case 'secret':
      return secretPathProblem(path);
    case 'reserved-path':
      return operationProblem(
        400,
        'reserved-document-name',
        `'${path}' is reserved for the brain itself.`,
      );
    case 'ignored':
    case 'name':
    case 'size':
      return operationProblem(400, 'invalid-request', `'${path}' is not a name a brain stores.`);
  }
}

function fileRefusal(
  path: string,
  refused: BrainUploadRefusal,
  bytes: number,
): BrainOperationError {
  switch (refused.type) {
    case 'urn:openknowledge:error:reserved-document-name':
      return operationProblem(
        400,
        'reserved-document-name',
        `'${path}' is reserved for the brain itself.`,
      );
    case 'urn:openknowledge:error:document-already-exists':
      return operationProblem(
        409,
        'document-already-exists',
        `A document named '${path}' already exists.`,
      );
    case 'urn:openknowledge:error:not-a-folder':
    case 'urn:openknowledge:error:name-collision':
      return parentFolderCollision();
    case 'urn:openknowledge:error:asset-name-refused':
      if (refused.nameReason === 'case-clash' && refused.clashesWith !== undefined)
        return caseClashProblem(path, refused.clashesWith);
      return refused.nameReason === 'secret-path'
        ? secretPathProblem(path)
        : operationProblem(
            400,
            'reserved-document-name',
            `'${path}' cannot be stored under that name.`,
          );
    case 'urn:openknowledge:error:file-too-large':
      return payloadTooLarge(
        refused.limitBytes === undefined
          ? `'${path}' is larger than this brain's upload limit.`
          : `'${path}' is larger than the ${formatFileSize(refused.limitBytes)} upload limit. Upload a smaller file.`,
        { bytes, maxBytes: refused.limitBytes },
      );
    case 'urn:openknowledge:error:storage-full':
    case 'urn:openknowledge:error:storage-quota-exceeded':
      return operationProblem(507, 'storage-full', `'${path}' does not fit in the brain storage.`);
    case 'urn:openknowledge:error:storage-limit-reached':
      return operationProblem(
        507,
        'storage-limit-reached',
        STORAGE_LIMIT_REACHED_MESSAGES.assetStorage,
      );
    case 'urn:openknowledge:error:rate-limited':
    case 'urn:openknowledge:error:concurrent-operation':
      return operationProblem(
        409,
        'concurrent-operation',
        `Too many uploads are running to store '${path}'. Retry shortly.`,
      );
    case 'urn:openknowledge:error:sync-not-active':
      return operationProblem(
        409,
        'sync-not-active',
        refused.message ?? `'${path}' was not stored because folder sync is paused.`,
      );
    case 'urn:openknowledge:error:document-not-found':
      return operationProblem(
        404,
        'document-not-found',
        refused.message ?? `'${path}' was not stored because its parent document does not exist.`,
      );
    case 'urn:openknowledge:error:invalid-request':
    case 'urn:openknowledge:error:content-mismatch':
    case 'urn:openknowledge:error:part-size-mismatch':
    case 'urn:openknowledge:error:forbidden':
    case 'urn:openknowledge:error:membership-unavailable':
    case 'urn:openknowledge:error:upload-not-found':
    case 'urn:openknowledge:error:upload-state-conflict':
    case 'urn:openknowledge:error:idempotency-key-reused':
    case 'urn:openknowledge:error:asset-uploading':
    case 'urn:openknowledge:error:asset-not-ready':
    case 'urn:openknowledge:error:asset-not-found':
    case 'urn:openknowledge:error:asset-precondition-failed':
    case 'urn:openknowledge:error:precondition-required':
    case 'urn:openknowledge:error:unsupported-asset-type':
    case 'urn:openknowledge:error:brain-busy':
    case 'urn:openknowledge:error:request-timeout':
    case 'urn:openknowledge:error:api-timeout':
    case 'urn:openknowledge:error:payload-too-large':
    case 'urn:openknowledge:error:brain-importing':
    case 'urn:openknowledge:error:principal-mismatch':
    case 'urn:openknowledge:error:upgrade-required':
    case 'urn:openknowledge:error:folder-sync-binding-not-current':
    case 'urn:openknowledge:error:folder-sync-operation-required':
    case 'urn:openknowledge:error:unknown-brain':
    case 'urn:openknowledge:error:api-unavailable':
    case 'urn:openknowledge:error:storage-error':
      return operationProblem(503, 'storage-error', `'${path}' could not be stored. Retry later.`);
    case 'urn:openknowledge:error:upload-page-link-unavailable':
      return operationProblem(
        503,
        'upload-page-link-unavailable',
        'The upload request’s page link could not be created.',
      );
    case 'urn:openknowledge:error:internal':
      return operationProblem(500, 'internal', 'The upload failed unexpectedly.');
    case 'urn:openknowledge:error:brain-open-failed':
      return operationProblem(503, 'brain-open-failed', 'The brain did not finish opening.');
    default:
      return assertNeverProblemType(refused.type);
  }
}

function uploadActor(
  attribution: AgentWriteAttribution,
  authority: BrainActionAuthority | undefined,
  credential?: BrainUploadCredential,
): BrainUploadActor {
  return {
    ...(credential === undefined
      ? {}
      : {
          credential,
          ...(credential.clientId === undefined ? {} : { clientId: credential.clientId }),
        }),
    authorized:
      authority === undefined
        ? () => true
        : () => {
            authority.assertCurrent();
            return true;
          },
    principalId: attribution.onBehalfOf ?? attribution.actor,
    attribution: {
      actor: attribution.actor,
      session: attribution.session,
      onBehalfOf: attribution.onBehalfOf || null,
      ...(attribution.writer === undefined ? {} : { writer: attribution.writer }),
    },
  };
}

async function importPage(
  write: DocumentImportWrite,
  authority: BrainActionAuthority | undefined,
  requested: DocumentPath,
  source: string,
  { path: destination, suppliedWriterId }: DocumentImport,
): Promise<PageImport> {
  const { application, attribution } = write;
  const createWithContent = application.createDocumentWithContent;
  if (!createWithContent) throw unavailable('Document import');
  const takeover = textSiblingTakeover(write);
  const create = (path: DocumentPath) =>
    overTextSibling(
      () => createWithContent(path, attribution, source, authority),
      async () => takenFromTextSibling(await takeover({ kind: 'create', path, content: source })),
    );
  const { folder, leaf } = splitFolder(requested);
  const candidates = assetCollisionCandidates(leaf)
    .map((candidate) => (folder === '' ? candidate : `${folder}/${candidate}`))
    .filter(isDocumentName)
    .map(storedDocumentPath);
  for (const [index, candidate] of candidates.entries()) {
    const checked = validateDestinationPath(candidate);
    if (!checked.ok) throw refusedImport('invalid-name', invalidDestination(checked));
    const result = await create(candidate);
    if (result.ok) {
      const path = 'path' in result ? result.path : candidate;
      recordPageCreator(application, path, source, suppliedWriterId);
      return {
        kind: 'page',
        id: result.id,
        path,
        documentPath: path,
        deduped: false,
      };
    }
    switch (result.reason) {
      case 'duplicate': {
        const id = application.docRegistry.idForPath(candidate);
        if (id === undefined) break;
        const existing = await readUnlessQuarantined(application, candidate);
        if (
          existing?.ok &&
          existing.content === source &&
          application.docRegistry.idForPath(candidate) === id
        )
          return {
            kind: 'page',
            id,
            path: candidate,
            documentPath: candidate,
            deduped: true,
          };
        break;
      }
      case 'parent-collision':
        throw parentFolderCollision();
      case 'name-collision':
      case 'asset-collision':
        break;
      case 'case-clash':
        if (index === 0 && result.clashesWith !== destination)
          throw refusedImport('case-clash', caseClashProblem(destination, result.clashesWith));
        break;
      case 'secret-path':
        throw refusedImport('secret-path', secretPathProblem(candidate));
      case 'invalid-name':
        throw refusedImport('invalid-name', refusedDestination(candidate));
      case 'reserved-name':
        throw refusedImport(
          'reserved-path',
          operationProblem(
            400,
            'reserved-document-name',
            `'${candidate}' is reserved for the brain itself.`,
          ),
        );
    }
  }
  throw refusedImport(
    'name-taken',
    operationProblem(
      409,
      'document-already-exists',
      `Every name from '${requested}' to '${candidates.at(-1)}' already holds different content.`,
    ),
  );
}

async function importFile<Type extends BrainUploadProblemType>(
  { attribution, actionAccess }: DocumentImportWrite,
  authority: BrainActionAuthority | undefined,
  { path, bytes, request, credential }: DocumentImport,
  upload: ImportedFileUpload<Type> | undefined,
): Promise<BrainUploadResult<Type>> {
  if (!upload)
    throw operationProblem(
      501,
      'not-implemented',
      'This brain keeps Markdown files only as pages; it does not store them as files.',
    );
  const { folder, leaf } = splitFolder(path);
  const assetClass = await cloudAssetClassFor(leaf, bytes.subarray(0, ASSET_CLASS_PROBE_BYTES));
  return upload(
    uploadActor(attribution, authority, credential),
    {
      request: {
        name: leaf,
        folder,
        matchCollisionCandidates: true,
        size: bytes.byteLength,
        contentType: cloudUploadContentType(assetClass),
        sha256: await sha256Hex(bytes),
        ...(request === undefined ? {} : { requestId: request.requestId }),
        ...(request?.channel === undefined ? {} : { channel: request.channel }),
      },
      bytes,
    },
    actionAccess,
  );
}

export async function createStoredFile(
  write: Pick<PageWrite, 'attribution' | 'actionAccess'>,
  authority: BrainActionAuthority | undefined,
  path: string,
  upload: ImportedFileUpload,
  bytes: Uint8Array<ArrayBuffer> = new Uint8Array(0),
): Promise<{ readonly path: string }> {
  const { folder, leaf } = splitFolder(path);
  const result = await upload(
    uploadActor(write.attribution, authority),
    {
      request: {
        name: leaf,
        folder,
        size: bytes.byteLength,
        contentType: cloudUploadContentType(await cloudAssetClassFor(leaf, bytes)),
        sha256: await sha256Hex(bytes),
        intake: 'folder_sync',
      },
      bytes,
      fromEditor: true,
    },
    write.actionAccess,
  );
  const taken =
    result.kind === 'refused'
      ? result.type === 'urn:openknowledge:error:asset-name-refused' &&
        result.nameReason === 'name-taken'
      : result.deduped;
  if (taken)
    throw operationProblem(
      409,
      'document-already-exists',
      `A file named '${path}' already exists.`,
    );
  if (result.kind === 'refused') throw fileRefusal(path, result, bytes.byteLength);
  return { path: result.asset.path };
}

async function importDocument<Type extends BrainUploadProblemType>(
  write: DocumentImportWrite,
  input: DocumentImport,
  upload: ImportedFileUpload<Type> | undefined,
): Promise<DocumentImportResult<Type>> {
  const authority = await write.actionAccess?.require();
  const { path, bytes } = input;
  const destination = validateDestinationPath(path);
  if (!destination.ok) throw refusedImport('invalid-name', invalidDestination(destination));
  if (bytes.byteLength > DOCUMENT_IMPORT_MAX_BYTES)
    throw refusedImport('too-large', new DocumentImportTooLargeError());
  if (!isDocumentName(path))
    throw refusedImport(
      'other-name',
      operationProblem(
        400,
        'invalid-request',
        `Only Markdown, code, config, text and diagram files can be imported. ${FILE_UPLOAD_GUIDANCE}`,
      ),
    );
  const source = decodeWholeFileUtf8(bytes);
  const routeAt = (relPath: string) =>
    documentImportRouteAndAdmit(
      {
        relPath,
        readSize: () => bytes.byteLength,
        readsAsUtf8: () => source !== undefined,
        readHead: () => bytes.subarray(0, SECRET_FILE_HEAD_BYTES),
      },
      {
        refusal: (candidate) => (isReservedCatalogPath(candidate) ? 'reserved-path' : undefined),
        ...catalogRouteScope(write.application.docRegistry),
      },
    );
  const verdict = routeAt(path);
  if (verdict.route === 'out-of-scope')
    throw refusedImport(
      OUT_OF_SCOPE_REFUSAL_REASONS[verdict.reason],
      outOfScopeProblem(path, verdict.reason),
    );
  if (verdict.route === 'page' && source !== undefined)
    return importPage(write, authority, admittedPath(path), source, input);
  const imported = await importFile(write, authority, input, upload);
  if (imported.kind !== 'uploaded') return imported;
  const assigned = imported.asset.path === path ? verdict : routeAt(imported.asset.path);
  return {
    ...imported,
    storedFileReason: assigned.route === 'file' ? assigned.storedFileReason : 'retained_as_asset',
  };
}

async function answerWithPage(
  write: DocumentImportWrite,
  input: DocumentImport,
  request: NonNullable<DocumentImport['request']>,
  imported: PageImport,
  answer: ImportedRequestAnswer,
): Promise<void> {
  const authority = await write.actionAccess?.require();
  const refused = await answer(
    uploadActor(write.attribution, authority, input.credential),
    {
      requestId: request.requestId,
      ...(request.channel === undefined ? {} : { channel: request.channel }),
      documentId: imported.id,
      bytes: input.bytes,
      deduped: imported.deduped,
    },
    write.actionAccess,
  );
  if (refused !== undefined) throw fileRefusal(imported.path, refused, input.bytes.byteLength);
}

export async function importBrainDocument(
  write: DocumentImportWrite,
  input: DocumentImport,
  upload: ImportedFileUpload | undefined,
  answer?: ImportedRequestAnswer,
): Promise<ImportedDocument> {
  if (input.request !== undefined && answer === undefined)
    throw operationProblem(
      501,
      'not-implemented',
      'This brain takes no upload requests, so an import cannot answer one.',
    );
  let imported: PageImport | StoredFileImport;
  try {
    const result = await importDocument(write, input, upload);
    if (result.kind === 'refused') throw fileRefusal(input.path, result, input.bytes.byteLength);
    imported = result;
  } catch (cause) {
    const problem =
      cause instanceof BrainOperationError
        ? cause.problem
        : cause instanceof AgentWriteRefusedError
          ? agentWriteProblemOf(cause)
          : undefined;
    if (problem?.status !== 507 || problem.options?.extensions?.committed !== undefined)
      throw cause;
    throw new BrainOperationError(
      {
        ...problem,
        options: {
          ...problem.options,
          extensions: { ...problem.options?.extensions, committed: false },
        },
      },
      { cause },
    );
  }
  switch (imported.kind) {
    case 'page':
      if (input.request !== undefined && answer !== undefined) {
        try {
          await answerWithPage(write, input, input.request, imported, answer);
        } catch (cause) {
          if (imported.deduped) throw cause;
          throw new CommittedChangeError(
            new BrainOperationError(
              {
                status: 503,
                type: 'urn:openknowledge:error:storage-error',
                title:
                  'The document was created but its upload receipt could not be confirmed. Check the document and upload request before importing again.',
              },
              { cause },
            ),
            'upload-receipt',
            {},
          );
        }
      }
      return imported;
    case 'uploaded':
      return {
        kind: 'file',
        asset: imported.asset,
        ...(imported.storedEtag === undefined ? {} : { storedEtag: imported.storedEtag }),
        deduped: imported.deduped,
        ...(imported.storedFileReason === undefined
          ? {}
          : { storedFileReason: imported.storedFileReason }),
      };
  }
}

async function readUnlessQuarantined(application: BrainApplication, documentPath: DocumentPath) {
  try {
    return await application.documentReadService.readDoc(documentPath);
  } catch (error) {
    if (error instanceof QuarantinedDocumentError) return undefined;
    throw error;
  }
}

export async function existingPage(
  application: BrainApplication,
  path: string,
): Promise<(BrainExistingPage & { readonly id: DocId }) | undefined> {
  if (!isAdmissibleDocumentName(path)) return undefined;
  if (!isDocumentName(path)) return undefined;
  const resolved = application.docRegistry.resolvePath(path);
  if (!resolved.ok || resolved.path !== path) return undefined;
  const read = await readUnlessQuarantined(application, resolved.path);
  return read?.ok && application.docRegistry.pathForId(resolved.id) === path
    ? {
        id: resolved.id,
        path,
        documentPath: resolved.path,
        bytes: new TextEncoder().encode(read.content),
      }
    : undefined;
}

export async function importUploadedDocument<Type extends BrainUploadProblemType>(
  write: DocumentImportWrite,
  input: DocumentImport,
  upload: ImportedFileUpload<Type>,
): Promise<BrainDocumentImportResult<Type>> {
  try {
    const imported = await importDocument(write, input, upload);
    return imported;
  } catch (error) {
    if (error instanceof BrainOperationError) return { kind: 'problem', problem: error.problem };
    throw error;
  }
}
