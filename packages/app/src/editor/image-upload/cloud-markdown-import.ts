import {
  classifyPublicApiError,
  isPublicApiAnswerObject,
  type PublicApiClientOptions,
  publicApiRefusalSavedChanges,
} from '@inkeep/openknowledge-core/public-api';
import { type ImportedFile, takesDocumentImport } from '@inkeep/openknowledge-core/schemas/api';
import { isSecretPath } from '@inkeep/openknowledge-core/secret-paths';
import {
  brainBusyCallFailure,
  parseRetryAfterMs,
  type UploadCallResult,
  type UploadChannel,
  type UploadRefusal,
  type UploadRefusalFacts,
  uploadRefusal,
} from '@inkeep/openknowledge-core/uploads';
import { type BrainApiConnection, callBrainApi, connectBrainApi } from '@/lib/brain-api-support';
import { getShownBrain } from '@/lib/brain-scope';
import { bytesToBase64 } from '@/lib/bytes-to-base64';
import { documentImportRefusal } from '@/lib/document-import-refusal';
import { publicApiCall } from '@/lib/public-api-failure';
import { readSettingValue } from '@/settings/root/setting-reader';

export interface SentMarkdownImport {
  readonly path: string;
  trashPage(path: string, documentId: string): Promise<void>;
}

export class ImportUnconfirmedError extends Error {}

interface MarkdownImportRequest {
  readonly idempotencyKey: string;
  readonly replay: boolean;
  readonly requestId?: string;
  readonly channel?: UploadChannel;
  readonly onSent?: (sent: SentMarkdownImport) => void;
}

type MarkdownImportAttempt = UploadCallResult<ImportedFile>;

export interface CloudMarkdownImporter {
  attachmentFolderPath(signal: AbortSignal): Promise<string>;
  importDocument(
    path: string,
    bytes: Uint8Array,
    signal: AbortSignal,
    request: MarkdownImportRequest,
  ): Promise<MarkdownImportAttempt>;
}

type ObserveResponse = (response: Response) => void;

type MarkdownImportFailure =
  | { readonly kind: 'unreachable' }
  | { readonly kind: 'refusal'; readonly refusal: UploadRefusal }
  | { readonly kind: 'not-a-folder' }
  | { readonly kind: 'denied'; readonly access: 'permission' | 'sign-in' }
  | { readonly kind: 'out-of-storage'; readonly limit: 'documentStorage' }
  | { readonly kind: 'import-saved' }
  | { readonly kind: 'import-unconfirmed' }
  | { readonly kind: 'internal' };

export function importsAsPage(file: File, name = file.name): boolean {
  return takesDocumentImport(name, file.size);
}

function refused(facts: UploadRefusalFacts): MarkdownImportFailure {
  return { kind: 'refusal', refusal: uploadRefusal(facts) };
}

export function markdownImportFailure(
  error: unknown,
  path: string,
  fileName: string,
  advertisedMaxSize: number | undefined,
): MarkdownImportFailure {
  if (error instanceof ImportUnconfirmedError) return { kind: 'import-unconfirmed' };
  const failure = classifyPublicApiError(error);
  if (failure.defined && publicApiRefusalSavedChanges(failure.data))
    return { kind: 'import-saved' };
  if (failure.source === 'transport' && failure.kind === 'network') return { kind: 'unreachable' };
  if (failure.kind === 'timeout') return { kind: 'import-unconfirmed' };
  if (failure.kind === 'unauthorized') return { kind: 'denied', access: 'sign-in' };
  if (failure.kind === 'forbidden') return { kind: 'denied', access: 'permission' };
  const refusal = documentImportRefusal(error);
  if (refusal === null) return { kind: 'internal' };
  switch (refusal.reason) {
    case 'case-clash':
      return refused({ cause: 'case-clash', fileName, clashesWith: refusal.clashesWith });
    case 'reserved-name':
      return refused(
        isSecretPath(path)
          ? { cause: 'path', fileName, pathReason: 'secret-path' }
          : { cause: 'name', fileName, nameReason: 'other' },
      );
    case 'invalid-name':
      return refused({ cause: 'name', fileName, nameReason: 'invalid-name' });
    case 'not-a-folder':
      return { kind: 'not-a-folder' };
    case 'name-taken':
      return refused({ cause: 'name', fileName, nameReason: 'collision-exhausted' });
    case 'too-large':
      return refused({
        cause: 'too-large',
        fileName,
        ...(advertisedMaxSize === undefined ? {} : { limitBytes: advertisedMaxSize }),
      });
    case 'quota':
      return refused({ cause: 'quota', fileName });
    case 'out-of-storage':
      return { kind: 'out-of-storage', limit: 'documentStorage' };
    case 'busy':
      return refused({ cause: 'rate', fileName });
  }
}

function isBusyAnswer(error: unknown): boolean {
  const failure = classifyPublicApiError(error);
  if (failure.source !== 'api') return false;
  if (!failure.defined) return failure.code === 'TOO_MANY_REQUESTS';
  if (failure.cause === 'BRAIN_BUSY') return true;
  return (
    isPublicApiAnswerObject(failure.data) &&
    failure.data.reason === 'busy' &&
    !publicApiRefusalSavedChanges(failure.data)
  );
}

const IMPORT_FILE = publicApiCall((api) => api.brains.files.import);
const GET_DOCUMENT = publicApiCall((api) => api.brains.documents.get);
const GET_ASSET = publicApiCall((api) => api.brains.assets.get);
const TRASH_DOCUMENT = publicApiCall((api) => api.brains.documents.delete);

type BrainConnect = (
  observe: ObserveResponse,
  validation: PublicApiClientOptions['validation'],
  beforeSend?: () => void,
) => Promise<BrainApiConnection>;

async function currentImportPath(
  connection: BrainApiConnection,
  { kind, id }: Pick<Exclude<ImportedFile, { kind: 'unknown' }>, 'kind' | 'id'>,
): Promise<string> {
  try {
    const file =
      kind === 'document'
        ? await callBrainApi(GET_DOCUMENT, connection, (get, brainId) =>
            get({ brainId, documentId: id }),
          )
        : await callBrainApi(GET_ASSET, connection, (get, brainId) =>
            get({ brainId, assetId: id }),
          );
    return file.path;
  } catch (cause) {
    throw new ImportUnconfirmedError('Could not locate the imported file', { cause });
  }
}

function trashThrough(connection: BrainApiConnection, path: string): SentMarkdownImport {
  return {
    path,
    trashPage: async (createdPath, documentId) => {
      const currentPath = await currentImportPath(connection, { kind: 'document', id: documentId });
      if (currentPath !== createdPath)
        throw new ImportUnconfirmedError('The imported document moved');
      await callBrainApi(TRASH_DOCUMENT, connection, (trash, brainId) =>
        trash({ params: { brainId, documentId } }),
      );
    },
  };
}

export function brainMarkdownImporter(
  connect: BrainConnect = (observe, validation, beforeSend) =>
    connectBrainApi(validation, { observe, ...(beforeSend === undefined ? {} : { beforeSend }) }),
): CloudMarkdownImporter {
  return {
    attachmentFolderPath: (signal) =>
      readSettingValue('content.attachmentFolderPath', getShownBrain(), signal),
    importDocument: async (path, bytes, signal, request) => {
      let answered: Response | undefined;
      let connection: BrainApiConnection | undefined;
      connection = await connect(
        (response) => {
          answered = response;
        },
        'full',
        () => {
          if (connection !== undefined && answered === undefined)
            request.onSent?.(trashThrough(connection, path));
        },
      );
      try {
        const { status, body: value } = await callBrainApi(
          IMPORT_FILE,
          connection,
          (run, brainId) =>
            run(
              {
                brainId,
                path,
                idempotencyKey: request.idempotencyKey,
                base64: bytesToBase64(bytes),
                ...(request.requestId === undefined ? {} : { uploadRequestId: request.requestId }),
                ...(request.channel === undefined ? {} : { channel: request.channel }),
              },
              { signal },
            ),
        );
        if (request.replay && value.kind !== 'unknown') {
          const currentPath = await currentImportPath(connection, value);
          return { ok: true, status, value: { ...value, path: currentPath } };
        }
        return { ok: true, status, value };
      } catch (error) {
        if (answered === undefined || !isBusyAnswer(error)) throw error;
        return {
          ok: false,
          ...brainBusyCallFailure(
            answered.status,
            parseRetryAfterMs(answered.headers.get('retry-after'), Date.now()),
          ),
        };
      }
    },
  };
}
