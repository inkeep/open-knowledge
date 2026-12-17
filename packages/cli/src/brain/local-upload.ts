import { randomUUID } from 'node:crypto';
import { type BigIntStats, constants } from 'node:fs';
import { type FileHandle, lstat, open, readlink, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import {
  isStorableAssetName,
  resolveUploadPlacement,
} from '@inkeep/openknowledge-core/asset-naming';
import {
  ASSET_CLASS_PROBE_BYTES,
  cloudAssetClassFor,
  cloudUploadContentType,
} from '@inkeep/openknowledge-core/asset-type';
import { cloudClientOutdatedSentence } from '@inkeep/openknowledge-core/cloud-constants';
import {
  type AgentUploadFolders,
  type AgentUploadFoldersResult,
  unsafeSignInSocketCause,
} from '@inkeep/openknowledge-core/cloud-token-client';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core/constants/product';
import {
  agentErrorCode,
  ClientOutdatedRefusalSchema,
  classifyPublicApiError,
  createPublicApiClient,
  type ErrorName,
  type PublicApiErrorClassification,
  type PublicApiOutputs,
  publicApiChangeMayHaveApplied,
  publicApiRefusalSavedChanges,
  type ReceivedWarning,
} from '@inkeep/openknowledge-core/public-api';
import { hasGitSegment } from '@inkeep/openknowledge-core/route-admit';
import { knownStoredFileReason, takesDocumentImport } from '@inkeep/openknowledge-core/schemas/api';
import {
  ensureUploadsFolder,
  type InspectedFolder,
  inspectOwnedFolder,
  type UnusableFolder,
  type UploadsFolder,
  unreachedPath,
} from '@inkeep/openknowledge-core/server';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import {
  brainUploadsUrl,
  CLOUD_UPLOAD_LIMITS,
  createUploadClient,
  internalNameReason,
  isChangedWhileSent,
  isRetryableUploadFailure,
  landedFileName,
  NewUploadTargetSchema,
  type RunUploadOutcome,
  runUpload,
  UPLOAD_ACTION_PROBLEM_TYPES,
  type UploadCallFailure,
  type UploadCompleted,
  UploadConcurrencyReasonSchema,
  type UploadCreated,
  type UploadCreateRequest,
  type UploadLifecycleProblemType,
  type UploadLimits,
  UploadPlacementSchema,
  type UploadTarget,
} from '@inkeep/openknowledge-core/uploads';
import { errnoCodeOrUnknown } from '@inkeep/openknowledge-core/util/cause-code';
import { formatFileSize } from '@inkeep/openknowledge-core/utils/file-size';
import {
  type CallToolResult,
  isProtectedUploadSource,
  type PathDoorAnswer,
  relayedApiMessage,
  relayedApiRetryable,
  storageWarningAnswer,
  type ToolError,
  toolError,
  toolResult,
  uploadToolError,
} from '@inkeep/openknowledge-server/brain-forwarding';
import { z } from 'zod';
import {
  AttachmentFolderUnansweredError,
  brainAttachmentFolder,
} from './brain-attachment-folder.ts';
import { brainCliProduct, brainCliUpdateAdvice } from './running-product.ts';
import {
  convergingClient,
  discardEarly,
  endEarly,
  UNANSWERED_RESERVATION,
  UNCONFIRMED_DISCARD,
  watchingCompletion,
} from './upload-ending.ts';
import {
  BRAIN_ACTION_PERMISSION,
  nothingUploaded,
  numberedBeside,
  UPLOAD_LANDING_CODES,
  uploadFailureCode,
  uploadForbiddenMessage,
} from './upload-failure-code.ts';
import {
  advertisedUploadLimits,
  hashUploadFile,
  type UploadSleep,
  uploadIdempotencyKey,
} from './upload-part-digests.ts';

const CLOUD = DESKTOP_PRODUCTS.cloud.productName;
const otherDoors = () =>
  `Other ways to send it: \`${brainCliProduct().cliCommandName} upload FILE --brain SCOPE/NAME\` from a shell on this computer, \`op.kind: "create"\` from any shell for a file up to ${formatFileSize(CLOUD_UPLOAD_LIMITS.singlePartMaxSize)}, \`op.kind: "request"\` for a page where the user adds the file, or the whole file as base64 in \`content\` for a small one.`;
const NOT_STARTED: { readonly error: ToolError } = {
  error: {
    code: 'cloud-unavailable',
    message: `${CLOUD} did not start the upload in time, so the file was not sent. ${UNANSWERED_RESERVATION} Retry shortly.`,
    retryable: true,
  },
};
const O_NOFOLLOW_ANY = 0x20000000;
const NO_FOLLOW = process.platform === 'darwin' ? O_NOFOLLOW_ANY : (constants.O_NOFOLLOW ?? 0);
const READ_FLAGS = constants.O_RDONLY | NO_FOLLOW | (constants.O_NONBLOCK ?? 0);
const MOVED_AWAY: ReadonlySet<string> = new Set(['ENOENT', 'ELOOP']);
const LINK_HOPS = 32;
const IMPORT_TIMEOUT_MS = 5 * 60_000;

interface LocalUploadFence {
  folders(brainUrl: string): Promise<AgentUploadFoldersResult>;
}

type LocalUploadCredential = { readonly token: string } | { readonly refused: CallToolResult };

interface PathUploadReport {
  readonly brainId: string;
  changedPart: ErrorName | undefined;
}

export type PathUploadReports = Map<string, PathUploadReport>;

interface LocalUploadBrain {
  readonly reports?: PathUploadReports;
  readonly brainUrl: string;
  readonly brainId: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetch?: typeof fetch;
  credential(): Promise<LocalUploadCredential>;
}

const LocalUploadArgsSchema = z.object({
  path: z.string().min(1),
  name: z.string().min(1).optional(),
  folder: z.string().optional(),
  parentDocumentPath: NewUploadTargetSchema.shape.parentDocumentPath,
  placement: UploadPlacementSchema.optional(),
  summary: z.string().optional(),
});

type LocalUploadArgs = z.infer<typeof LocalUploadArgsSchema>;

type NewFileRequest = UploadCreateRequest & {
  readonly target: Extract<UploadTarget, { kind: 'new' }>;
};

const PATH_EXCLUSIVE = ['content', 'size', 'sha256', 'op'] as const;
const PATH_REPLACE = ['replaceAssetId', 'ifMatch'] as const;

type LocalAnswer = Record<string, unknown>;

interface Landing {
  readonly reports: PathUploadReports | undefined;
  readonly report: PathUploadReport;
  readonly answer: Promise<LocalAnswer>;
  created?: UploadCreated;
  outlived?: boolean;
}

type Resolved =
  | { readonly kind: 'file'; readonly real: string; readonly stats: BigIntStats }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unreadable'; readonly code: string }
  | { readonly kind: 'git' }
  | { readonly kind: 'changed' }
  | { readonly kind: 'outside' };

type Resolve = (path: string) => Promise<Resolved>;

interface FolderRoot {
  readonly named: string;
  readonly real: string;
  readonly approved: BigIntStats;
}

interface ApprovedFolder {
  readonly folder: string;
  readonly approved: BigIntStats;
}

const MISSING: Resolved = { kind: 'missing' };
const OUTSIDE: Resolved = { kind: 'outside' };
const GIT: Resolved = { kind: 'git' };
const CHANGED: Resolved = { kind: 'changed' };
const LINK_LOOP: Resolved = { kind: 'unreadable', code: 'ELOOP' };

interface SyncedFolder {
  readonly folder: string;
  readonly inspected: InspectedFolder;
}

type Located =
  | {
      readonly kind: 'file';
      readonly requested: string;
      readonly real: string;
      readonly stats: BigIntStats;
      recheck(): Promise<Resolved>;
    }
  | { readonly kind: 'refused'; readonly result: CallToolResult };

function within(folder: string, file: string): boolean {
  const path = relative(folder, file);
  return path !== '' && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path);
}

function folderProblem(state: UnusableFolder): string {
  switch (state.kind) {
    case 'missing':
      return 'it does not exist on this computer';
    case 'link':
      return 'it is a link, and agents may upload only from a real folder at that path, not from where a link leads';
    case 'not-owned-folder':
      return 'something other than a folder this user owns is at that path';
    case 'unreadable':
      return `it could not be checked (${state.code})`;
    case 'not-created':
      return `it does not exist and could not be created (${state.code})`;
  }
}

function notAllowed(
  requested: string,
  folders: AgentUploadFolders,
  uploadsState: UploadsFolder,
  synced: readonly SyncedFolder[],
): CallToolResult {
  const usable = synced.flatMap(({ folder, inspected }) =>
    inspected.kind === 'usable' ? [folder] : [],
  );
  const syncedFolders =
    usable.length === 0
      ? undefined
      : `this brain's synced ${usable.length === 1 ? 'folder' : 'folders'}, ${usable.map(escapeNameForDisplay).join(', ')}`;
  const unusable = synced
    .flatMap(({ folder, inspected }) =>
      inspected.kind === 'usable'
        ? []
        : [
            ` A path upload reads nothing in this brain's synced folder ${escapeNameForDisplay(folder)}, because ${folderProblem(inspected)}. Tell the user.`,
          ],
    )
    .join('');
  const uploads = escapeNameForDisplay(folders.uploads);
  const next =
    uploadsState.kind === 'usable'
      ? `Copy it with your own tools into ${brainCliProduct().productName}'s uploads folder, ${uploads}, then call \`upload\` again with the copy's path. A path upload reads only files in that folder${synced.length === 0 ? ', since this brain has no synced folder on this computer' : syncedFolders === undefined ? '' : ` and in ${syncedFolders}`}.`
      : `${brainCliProduct().productName}'s uploads folder, ${uploads}, cannot take copies, because ${folderProblem(uploadsState)}. Do not copy the file there, and tell the user. ${synced.length === 0 ? 'This brain has no synced folder on this computer, so a path upload cannot send this file.' : syncedFolders === undefined ? 'A path upload cannot send this file.' : `A path upload reads only files in ${syncedFolders}.`}`;
  return toolError(
    'path-not-allowed',
    `${escapeNameForDisplay(requested)} is not in a folder agents may upload from for this brain, so nothing was read. ${next}${unusable} ${otherDoors()}`,
  );
}

function backgroundUnanswered(cause: string, transient: boolean): CallToolResult {
  return toolError(
    'local-path-unavailable',
    `${brainCliProduct().productName}'s background process on this computer ${cause}, so it did not say which folders agents may upload from, and nothing was read.${transient ? ' Retry once shortly, and if the same answer comes back, tell the user.' : ''} ${otherDoors()}`,
    transient,
  );
}

function foldersUnavailable(
  kind: Exclude<AgentUploadFoldersResult['kind'], 'folders' | 'too-long'>,
): CallToolResult {
  switch (kind) {
    case 'blocked':
      return toolError(
        'local-connection-blocked',
        `This MCP server could not connect to ${brainCliProduct().productName}'s background process on this computer (permission denied), so it did not learn which folders agents may upload from, and nothing was read. The agent host runs this MCP server where local connections are denied. Tell the user to let this MCP server reach ${brainCliProduct().productName} in the host's MCP or sandbox settings. ${otherDoors()}`,
      );
    case 'permission-denied': {
      const { productName } = brainCliProduct();
      const windows = process.platform === 'win32';
      const unused = windows
        ? 'Its answer was not used, so this MCP server did not learn which folders agents may upload from'
        : 'It was not used, so it did not say which folders agents may upload from';
      const remedy = windows
        ? `Tell the user to update ${productName} with Check for Updates in the app, then try again, and to report this to OpenKnowledge with the error code cloud-token-permission-denied if it still appears.`
        : 'Tell the user to report this to OpenKnowledge with the error code cloud-token-permission-denied.';
      return toolError(
        'cloud-token-permission-denied',
        `The local socket of ${productName}'s background process ${unsafeSignInSocketCause()}. ${unused}, and nothing was read. ${remedy} ${otherDoors()}`,
      );
    }
    case 'timeout':
      return backgroundUnanswered('did not answer in time', true);
    case 'unavailable':
      return backgroundUnanswered('could not answer', true);
    case 'no-app':
      return backgroundUnanswered('is not running', false);
    case 'bad-request':
    case 'invalid-response':
    case 'signed-out':
    case 'renewal-failed':
      return backgroundUnanswered(
        `cannot answer this MCP server's request, which happens when the two come from different ${brainCliProduct().productName} versions`,
        false,
      );
    default: {
      const unclassified: never = kind;
      return unclassified;
    }
  }
}

function protectedFile(requested: string): CallToolResult {
  return toolError(
    'path-not-allowed',
    `${escapeNameForDisplay(requested)} is a protected file (keys, credentials and environment files are never uploaded), so nothing was uploaded. Do not send it another way. If the user wants it in this brain, \`op.kind: "request"\` makes a page where they add the file themselves.`,
  );
}

function gitFolderFile(requested: string): CallToolResult {
  return toolError(
    'path-not-allowed',
    `${escapeNameForDisplay(requested)} is inside a git folder, which holds the repository's own history and settings and is never uploaded, so nothing was read. Do not send it another way. If the user wants it in this brain, \`op.kind: "request"\` makes a page where they add the file themselves.`,
  );
}

function unreadableFile(requested: string, code: string): CallToolResult {
  return toolError(
    'file-not-found',
    `${escapeNameForDisplay(requested)} could not be read on this computer (${code}), so nothing was read. Tell the user.`,
  );
}

function readFailed(requested: string, code: string): CallToolResult {
  return toolError(
    'file-not-found',
    `${escapeNameForDisplay(requested)} could not be read on this computer (${code}), so nothing was uploaded. Tell the user.`,
  );
}

async function readLocal<T>(
  read: Promise<T>,
): Promise<
  | { readonly kind: 'read'; readonly value: T }
  | { readonly kind: 'unreadable'; readonly code: string }
> {
  try {
    return { kind: 'read', value: await read };
  } catch (error) {
    return { kind: 'unreadable', code: errnoCodeOrUnknown(error) };
  }
}

function fileChangedWhileRead(requested: string): CallToolResult {
  return toolError(
    'file-changed',
    `${escapeNameForDisplay(requested)} changed while it was read, so nothing was uploaded. Retry once it stops changing.`,
    true,
  );
}

function fileChanged(requested: string): CallToolResult {
  return toolError(
    'file-changed',
    `${escapeNameForDisplay(requested)} changed while it was checked, so nothing was read. Retry once it stops changing.`,
    true,
  );
}

function sameFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

async function rootDrift(root: FolderRoot): Promise<Resolved | undefined> {
  try {
    return sameFile(await stat(root.real, { bigint: true }), root.approved) ? undefined : CHANGED;
  } catch (error) {
    const unreached = unreachedPath(error);
    return unreached.kind === 'missing' ? CHANGED : unreached;
  }
}

async function resolveInside(roots: readonly FolderRoot[], path: string): Promise<Resolved> {
  let pending = path;
  for (let hops = 0; hops <= LINK_HOPS; hops++) {
    const root = roots.find((entry) => within(entry.named, pending));
    if (root === undefined) return OUTSIDE;
    const segments = relative(root.named, pending).split(sep);
    if (hasGitSegment(segments.join('/'))) return GIT;
    const drifted = await rootDrift(root);
    if (drifted !== undefined) return drifted;
    const walked = await walkFrom(root, segments);
    if (walked.kind !== 'linked')
      return walked.kind === 'file' ? ((await rootDrift(root)) ?? walked) : walked;
    pending = walked.to;
  }
  return LINK_LOOP;
}

async function walkFrom(
  root: FolderRoot,
  segments: readonly string[],
): Promise<Resolved | { readonly kind: 'linked'; readonly to: string }> {
  let current = root.real;
  for (const [index, segment] of segments.entries()) {
    const next = join(current, segment);
    let stats: BigIntStats;
    try {
      stats = await lstat(next, { bigint: true });
    } catch (error) {
      return unreachedPath(error);
    }
    if (stats.isSymbolicLink()) {
      let target: string;
      try {
        target = await readlink(next);
      } catch (error) {
        return unreachedPath(error);
      }
      return { kind: 'linked', to: join(resolve(current, target), ...segments.slice(index + 1)) };
    }
    if (index === segments.length - 1) return { kind: 'file', real: next, stats };
    current = next;
  }
  return MISSING;
}

function sameVolumeRoot(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

async function resolveSpellingAboveRoots(
  roots: readonly FolderRoot[],
  path: string,
): Promise<string> {
  if (roots.some((root) => within(root.named, path))) return path;
  const top = parse(path).root;
  if (!roots.some((root) => sameVolumeRoot(parse(root.named).root, top))) return path;
  const segments = relative(top, path).split(sep);
  let prefix = top;
  for (const [index, segment] of segments.slice(0, -1).entries()) {
    prefix = join(prefix, segment);
    const real = await realpath(prefix).catch(() => undefined);
    if (real === undefined) return path;
    if (roots.some((root) => real === root.real || within(root.real, real)))
      return join(real, ...segments.slice(index + 1));
  }
  return path;
}

async function resolverWithin(folders: readonly ApprovedFolder[]): Promise<Resolve> {
  const roots = (
    await Promise.all(
      folders.map(async ({ folder, approved }): Promise<FolderRoot[]> => {
        const real = await realpath(folder).catch(() => undefined);
        return real === undefined
          ? []
          : [
              { named: resolve(folder), real, approved },
              { named: real, real, approved },
            ];
      }),
    )
  ).flat();
  return async (path) => resolveInside(roots, await resolveSpellingAboveRoots(roots, path));
}

async function locate(fence: LocalUploadFence, brainUrl: string, path: string): Promise<Located> {
  const refused = (result: CallToolResult): Located => ({ kind: 'refused', result });
  const spelled = path === '~' || path.startsWith('~/') ? join(homedir(), path.slice(1)) : path;
  if (!isAbsolute(spelled))
    return refused(
      toolError(
        'invalid-request',
        `\`path\` must be an absolute path on this computer, and ${escapeNameForDisplay(path)} is not.`,
      ),
    );
  const requested = resolve(spelled);
  if (isProtectedUploadSource(requested)) return refused(protectedFile(requested));
  const answer = await fence.folders(brainUrl);
  if (answer.kind === 'too-long')
    return refused(
      toolError(
        'local-path-unavailable',
        `The folders agents may upload from for this brain are too many or too long for ${brainCliProduct().productName} to send to agents, so nothing was read. ${otherDoors()}`,
      ),
    );
  if (answer.kind !== 'folders') return refused(foldersUnavailable(answer.kind));
  const uploads = await ensureUploadsFolder(answer.uploads);
  const synced = await Promise.all(
    answer.synced.map(
      async (folder): Promise<SyncedFolder> => ({
        folder,
        inspected: await inspectOwnedFolder(folder),
      }),
    ),
  );
  const approvedRoot = (folder: string, inspected: UploadsFolder): ApprovedFolder[] =>
    inspected.kind === 'usable' ? [{ folder, approved: inspected.stats }] : [];
  const resolveReal = await resolverWithin([
    ...synced.flatMap(({ folder, inspected }) => approvedRoot(folder, inspected)),
    ...approvedRoot(answer.uploads, uploads),
  ]);
  const resolved = await resolveReal(requested);
  if (resolved.kind === 'outside') return refused(notAllowed(requested, answer, uploads, synced));
  if (resolved.kind === 'git') return refused(gitFolderFile(requested));
  if (resolved.kind === 'changed') return refused(fileChanged(requested));
  if (resolved.kind === 'missing')
    return refused(
      toolError(
        'file-not-found',
        `${escapeNameForDisplay(requested)} does not exist on this computer.`,
      ),
    );
  if (resolved.kind === 'unreadable') return refused(unreadableFile(requested, resolved.code));
  if (isProtectedUploadSource(resolved.real)) return refused(protectedFile(requested));
  return {
    kind: 'file',
    requested,
    real: resolved.real,
    stats: resolved.stats,
    recheck: () => resolveReal(requested),
  };
}

async function readHead(handle: FileHandle): Promise<Uint8Array> {
  const head = new Uint8Array(ASSET_CLASS_PROBE_BYTES);
  const { bytesRead } = await handle.read(head, 0, head.byteLength, 0);
  return head.subarray(0, bytesRead);
}

async function readWhole(handle: FileHandle, size: number): Promise<Uint8Array | undefined> {
  const bytes = new Uint8Array(size);
  for (let offset = 0; offset < size; ) {
    const { bytesRead } = await handle.read(bytes, offset, size - offset, offset);
    if (bytesRead === 0) return undefined;
    offset += bytesRead;
  }
  const { bytesRead } = await handle.read(new Uint8Array(1), 0, 1, size);
  return bytesRead === 0 ? bytes : undefined;
}

function cloudUnavailable(
  message: string,
  retryable: boolean,
  code: ErrorName = 'cloud-unavailable',
): CallToolResult {
  return toolError(code, retryable ? `${message} Retry shortly.` : message, retryable);
}

const ACTION_PROBLEM_TYPES: ReadonlySet<string> = new Set(UPLOAD_ACTION_PROBLEM_TYPES);

function isLifecycleProblemType(type: string): type is UploadLifecycleProblemType {
  return !ACTION_PROBLEM_TYPES.has(type);
}

function clientOutdated(versions: {
  readonly appVersion: string;
  readonly minAppVersion: string;
}): CallToolResult {
  return toolError(
    'client-outdated',
    `${cloudClientOutdatedSentence(versions.appVersion, versions.minAppVersion)}, so nothing was uploaded. Ask the user to do this: ${brainCliUpdateAdvice()}. This connection still reports the version it started with, so upload by path again only from a new agent session, or after the OpenKnowledge MCP server restarts.`,
    false,
  );
}

const TARGET_FIELD_ARGUMENTS: ReadonlyMap<string, keyof LocalUploadArgs> = new Map(
  Object.entries({
    'target.name': 'name',
    'target.folder': 'folder',
    'target.parentDocumentPath': 'parentDocumentPath',
    'target.placement': 'placement',
  } satisfies Readonly<Record<string, keyof LocalUploadArgs>>),
);

function signInRefused(status: number, code: ErrorName, retryable: boolean): CallToolResult {
  return toolError(
    code,
    `${CLOUD} refused this computer's sign-in for the brain (HTTP ${status}). Tell the user to open ${brainCliProduct().productName} and sign in, then retry.`,
    retryable,
  );
}

function failureResult(failure: UploadCallFailure, fileName: string): CallToolResult {
  const code = uploadFailureCode(failure);
  const retryable = isRetryableUploadFailure(failure);
  switch (failure.kind) {
    case 'problem': {
      const { type } = failure.problem;
      if (failure.status === 401) return signInRefused(failure.status, code, retryable);
      if (!isLifecycleProblemType(type))
        return toolError(
          code,
          failure.status === 403 || type === BRAIN_ACTION_PERMISSION
            ? nothingUploaded(failure.problem)
            : failure.problem.title,
          retryable,
        );
      if (type === 'urn:openknowledge:error:forbidden')
        return toolError(code, nothingUploaded(failure.problem), retryable);
      const { concurrencyReason, field, nameReason, ...problem } = failure.problem;
      const knownReason = UploadConcurrencyReasonSchema.safeParse(concurrencyReason);
      const knownNameReason = internalNameReason(nameReason);
      return toolResult({
        error: {
          ...uploadToolError(
            {
              kind: 'refused',
              ...problem,
              retryable,
              ...(field === undefined ? {} : { field: TARGET_FIELD_ARGUMENTS.get(field) ?? field }),
              type,
              ...(knownReason.success ? { concurrencyReason: knownReason.data } : {}),
              ...(knownNameReason === undefined ? {} : { nameReason: knownNameReason }),
              ...(failure.retryAfterMs === undefined
                ? {}
                : { retryAfterSeconds: Math.ceil(failure.retryAfterMs / 1000) }),
            },
            undefined,
            fileName,
          ),
          code,
        },
      });
    }
    case 'network':
      return cloudUnavailable(`${CLOUD} could not be reached.`, retryable, code);
    case 'unserved':
      return cloudUnavailable(
        `${CLOUD} runs an older version than this app, so it does not take uploads from it yet, and nothing was uploaded. Tell the user that uploads work again once ${CLOUD} is updated.`,
        retryable,
        code,
      );
    case 'unexpected': {
      if (failure.clientOutdated !== undefined) return clientOutdated(failure.clientOutdated);
      if (failure.status === 401) return signInRefused(failure.status, code, retryable);
      if (failure.status === 403) return toolError(code, uploadForbiddenMessage(), retryable);
      return cloudUnavailable(
        retryable
          ? `${CLOUD} answered HTTP ${failure.status}.`
          : `${CLOUD} answered HTTP ${failure.status}, so nothing was uploaded.`,
        retryable,
        code,
      );
    }
  }
}

type LocalPathDoorAnswer = PathDoorAnswer & {
  readonly kind?: 'document' | 'asset';
  readonly uploadStatus: 'complete' | 'uploading';
};

type ReadFile = { readonly real: string; readonly size: number };

interface LandedFile {
  readonly uploadId?: string;
  readonly asset: NonNullable<PathDoorAnswer['asset']>;
  readonly storedEtag: string | null;
}

function landedAnswer(
  landed: LandedFile,
  deduped: boolean,
  located: ReadFile,
  warnings: readonly ReceivedWarning[] | undefined,
): LocalPathDoorAnswer {
  return {
    ...(landed.uploadId === undefined ? {} : { uploadId: landed.uploadId }),
    uploadStatus: 'complete',
    src: landedFileName(landed.asset.path),
    asset: landed.asset,
    ...(landed.storedEtag === null ? {} : { storedEtag: landed.storedEtag }),
    deduped,
    size: located.size,
    localPath: located.real,
    ...storageWarningAnswer(warnings),
  };
}

function unreadLandingAnswer(
  landed: { readonly uploadId?: string; readonly path: string; readonly src?: string },
  located: ReadFile,
): LocalPathDoorAnswer {
  return {
    ...(landed.uploadId === undefined ? {} : { uploadId: landed.uploadId }),
    uploadStatus: 'complete',
    path: landed.path,
    src: landed.src,
    deduped: false,
    size: located.size,
    localPath: located.real,
  };
}

function unsaidLanding(real: string, reservedAt: string | undefined) {
  const where =
    reservedAt === undefined
      ? 'look for it in the brain'
      : `look for it at '${escapeNameForDisplay(reservedAt)}', where it was reserved`;
  return {
    error: {
      code: UPLOAD_LANDING_CODES.unread,
      message: `${escapeNameForDisplay(real)} was uploaded, but ${CLOUD} did not say where it landed. It is saved, so it does not need uploading again; ${where}.`,
      retryable: false,
    },
  } as const;
}

function unconfirmedLanding(real: string, reservedAt: string | undefined) {
  const where =
    reservedAt === undefined
      ? 'in the brain'
      : `in the brain at '${escapeNameForDisplay(reservedAt)}'`;
  return {
    error: {
      code: UPLOAD_LANDING_CODES.unconfirmed,
      message: `${CLOUD} did not confirm whether it stored '${escapeNameForDisplay(real)}', so it may already be ${where}. Check the brain before uploading it again.`,
      retryable: false,
    },
  } as const;
}

function goneLanding(real: string) {
  return {
    error: {
      code: UPLOAD_LANDING_CODES.gone,
      message: `${escapeNameForDisplay(real)} was uploaded, but it has since been moved to the trash or deleted in ${CLOUD}, so there is no path to give. Someone may have removed it on purpose: restore it or upload it again only if the user asks.`,
      retryable: false,
    },
  } as const;
}

function landedDocumentAnswer(
  landed: {
    readonly uploadId?: string;
    readonly document: NonNullable<PathDoorAnswer['document']>;
    readonly deduped: boolean;
  },
  located: ReadFile,
  warnings: readonly ReceivedWarning[] | undefined,
): LocalPathDoorAnswer {
  return {
    ...(landed.uploadId === undefined ? {} : { uploadId: landed.uploadId }),
    uploadStatus: 'complete',
    kind: 'document',
    document: landed.document,
    deduped: landed.deduped,
    size: located.size,
    localPath: located.real,
    ...storageWarningAnswer(warnings),
  };
}

function completedAnswer(
  completed: UploadCompleted,
  located: ReadFile,
  warnings: readonly ReceivedWarning[] | undefined,
): LocalPathDoorAnswer | ReturnType<typeof goneLanding> {
  const { id: uploadId, result } = completed;
  if (result.kind === 'unknown')
    return { uploadStatus: 'complete', uploadId, localPath: located.real, size: located.size };
  if (result.kind === 'document')
    return result.document === null
      ? goneLanding(located.real)
      : landedDocumentAnswer(
          { uploadId, document: result.document, deduped: result.deduped },
          located,
          warnings,
        );
  return result.asset === null
    ? goneLanding(located.real)
    : landedAnswer(
        { uploadId, asset: result.asset, storedEtag: result.storedEtag },
        result.deduped,
        located,
        warnings,
      );
}

function importedAnswer(
  { body: imported, status }: PublicApiOutputs['brains']['files']['import'],
  located: ReadFile,
): LocalPathDoorAnswer {
  const common = {
    uploadStatus: 'complete' as const,
    deduped: status === 200,
    size: located.size,
    localPath: located.real,
  };
  if (imported.kind === 'unknown') return common;
  if (imported.kind === 'document') {
    const { warnings: _warnings, capabilities: _capabilities, ...document } = imported;
    return { ...common, kind: 'document', document };
  }
  const { warnings: _warnings, ...asset } = imported;
  const storedAssetReason = knownStoredFileReason(asset.assetReason ?? undefined);
  return {
    ...common,
    kind: 'asset',
    asset,
    ...(storedAssetReason === undefined ? {} : { storedAssetReason }),
  };
}

const IMPORT_REFUSALS: ReadonlySet<string> = new Set([
  'invalid-request',
  'conflict',
  'payload-too-large',
  'storage-full',
]);

function cloudRefusal(
  failure: PublicApiErrorClassification,
  error: unknown,
  fileName: string,
): CallToolResult | undefined {
  const outdated = ClientOutdatedRefusalSchema.safeParse(
    failure.defined ? failure.data : undefined,
  );
  if (outdated.success) return clientOutdated(outdated.data);
  if (failure.source === 'api' && failure.defined && IMPORT_REFUSALS.has(failure.kind)) {
    const data = (failure.data ?? {}) as { readonly clashesWith?: unknown };
    if (typeof data.clashesWith === 'string' && data.clashesWith !== '')
      return toolResult({
        error: uploadToolError(
          {
            kind: 'refused',
            type: 'urn:openknowledge:error:asset-name-refused',
            nameReason: 'case-clash',
            clashesWith: data.clashesWith,
          },
          undefined,
          fileName,
        ),
      });
    return toolError(
      agentErrorCode(failure),
      error instanceof Error ? error.message : String(error),
      relayedApiRetryable(error, false),
    );
  }
  if (failure.kind === 'unauthorized' || failure.kind === 'forbidden')
    return toolError(
      'cloud-sign-in-refused',
      `${CLOUD} refused this computer's sign-in for the brain, so '${escapeNameForDisplay(fileName)}' was not uploaded. Tell the user to open ${brainCliProduct().productName} and sign in, then retry.`,
      false,
    );
  return undefined;
}

function lastingFailure(
  error: unknown,
  fileName: string,
  read: boolean,
  refusal: string,
  failed: string,
): CallToolResult {
  const failure = classifyPublicApiError(error);
  const notUploaded = `'${escapeNameForDisplay(fileName)}' was not uploaded`;
  if (
    failure.source !== 'api' &&
    !(failure.source === 'client' && failure.kind === 'invalid-request')
  )
    return cloudUnavailable(`${notUploaded}: ${failed}. ${relayedApiMessage(error, read)}`, false);
  const said = error instanceof Error ? error.message : String(error);
  return cloudUnavailable(
    `${notUploaded}: ${failure.source === 'api' ? refusal : failed} (${said}). Tell the user rather than retrying.`,
    false,
  );
}

function settingsFailure(error: unknown, fileName: string): CallToolResult {
  const file = `'${escapeNameForDisplay(fileName)}'`;
  if (error instanceof AttachmentFolderUnansweredError)
    return cloudUnavailable(
      `${CLOUD} did not say which folder this brain keeps uploaded files in, so ${file} was not uploaded. Pass \`folder\` to choose the folder yourself, which skips that lookup.`,
      false,
    );
  const refused = cloudRefusal(classifyPublicApiError(error), error, fileName);
  if (refused !== undefined) return refused;
  return relayedApiRetryable(error, true)
    ? cloudUnavailable(
        `${CLOUD} did not say which folder this brain keeps uploaded files in, so ${file} was not uploaded.`,
        true,
      )
    : lastingFailure(
        error,
        fileName,
        true,
        `${CLOUD} refused to say which folder this brain keeps uploaded files in`,
        `asking ${CLOUD} which folder this brain keeps uploaded files in failed`,
      );
}

function limitsFailure(error: unknown, fileName: string): CallToolResult {
  const refused = cloudRefusal(classifyPublicApiError(error), error, fileName);
  if (refused !== undefined) return refused;
  return relayedApiRetryable(error, true)
    ? cloudUnavailable(
        `${CLOUD} did not say how it takes uploads into this brain, so '${escapeNameForDisplay(fileName)}' was not uploaded.`,
        true,
      )
    : lastingFailure(
        error,
        fileName,
        true,
        `${CLOUD} refused to say how it takes uploads into this brain`,
        `asking ${CLOUD} how it takes uploads into this brain failed`,
      );
}

function brainApi(
  brain: LocalUploadBrain,
  token: string,
  validation: Parameters<typeof createPublicApiClient>[0]['validation'],
) {
  const brainUrl = new URL(brain.brainUrl);
  return createPublicApiClient({
    origin: brainUrl.origin,
    connection: 'relay',
    basePath: brainUrl.pathname as `/${string}`,
    token: () => token,
    ...(brain.headers === undefined ? {} : { headers: { ...brain.headers } }),
    fetch: brain.fetch ?? fetch,
    timeoutMs: IMPORT_TIMEOUT_MS,
    validation,
  });
}

function importFailure(error: unknown, fileName: string, path: string): CallToolResult {
  const failure = classifyPublicApiError(error);
  const file = `'${escapeNameForDisplay(fileName)}'`;
  if (failure.defined && publicApiRefusalSavedChanges(failure.data))
    return cloudUnavailable(
      `${CLOUD} saved ${file} but could not confirm its final path. Check the brain for '${escapeNameForDisplay(path)}' or a numbered copy beside it. Do not upload it again.`,
      false,
    );
  if (failure.source === 'api' && failure.kind === 'forbidden')
    return toolError('brain-access-denied', uploadForbiddenMessage(), false);
  const refused = cloudRefusal(failure, error, fileName);
  if (refused !== undefined) return refused;
  if (publicApiChangeMayHaveApplied(failure))
    return cloudUnavailable(
      `${CLOUD} did not confirm whether it took ${file}, so it may already be in the brain at '${escapeNameForDisplay(path)}', or, if a different page already held that name, at a numbered name beside it such as '${escapeNameForDisplay(numberedBeside(path))}'. Check those paths before uploading it again.`,
      false,
      UPLOAD_LANDING_CODES.unconfirmed,
    );
  return relayedApiRetryable(error, false)
    ? cloudUnavailable(`${CLOUD} did not take ${file}, so it was not uploaded.`, true)
    : lastingFailure(
        error,
        fileName,
        false,
        `${CLOUD} refused it`,
        `sending it to ${CLOUD} failed`,
      );
}

function outcomeCode(answer: LocalAnswer): string {
  const { error } = answer;
  return typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
    ? error.code
    : 'complete';
}

export type AnswerTimer = (fire: () => void, ms: number) => () => void;

const realAnswerTimer: AnswerTimer = (fire, ms) => {
  const timer = setTimeout(fire, ms);
  return () => clearTimeout(timer);
};

export function createLocalUploads(options: {
  readonly fence: LocalUploadFence;
  readonly answerWithinMs?: number;
  readonly answerTimer?: AnswerTimer;
  readonly clock?: () => number;
  readonly sleep?: UploadSleep;
  readonly log?: (message: string) => void;
  readonly holdUpload?: () => () => void;
}) {
  const { answerWithinMs } = options;
  const arm = options.answerTimer ?? realAnswerTimer;
  const clock = options.clock ?? (() => performance.now());
  const landing = new Map<string, Landing>();
  const failedStep = (step: string, error: unknown) => {
    const { kind, source } = classifyPublicApiError(error);
    options.log?.(`path upload ${step} failed (${kind}, ${source})`);
  };

  const begin = (
    brain: LocalUploadBrain,
    handle: FileHandle,
    file: ReadFile,
    request: NewFileRequest,
    idempotencyKey: string,
    partSha256: readonly string[] | undefined,
    windowMs: number | undefined,
  ): Landing => {
    let warnings: readonly ReceivedWarning[] | undefined;
    let uploadId: string | undefined;
    let reservedAt: string | undefined;
    let landedEtag: string | undefined;
    let credentialRefused: CallToolResult | undefined;
    const unstarted = new AbortController();
    const cancelStartBy =
      windowMs === undefined ? undefined : arm(() => unstarted.abort(), windowMs);
    const client = createUploadClient({
      connection: 'relay',
      fetch: brain.fetch ?? fetch,
      uploadsUrl: () => brainUploadsUrl(brain.brainUrl, brain.brainId),
      headers: async (): Promise<HeadersInit> => {
        const signedIn = await brain.credential();
        if ('refused' in signedIn) {
          credentialRefused = signedIn.refused;
          throw new Error('No sign-in for the brain');
        }
        credentialRefused = undefined;
        return { ...brain.headers, authorization: `Bearer ${signedIn.token}` };
      },
    });
    const { client: sending, completionMayHaveCommitted } = watchingCompletion(client);
    const report: PathUploadReport = { brainId: brain.brainId, changedPart: undefined };
    const letGo = options.holdUpload?.();
    const entry: Landing = {
      reports: brain.reports,
      report,
      answer: (async (): Promise<LocalAnswer> => {
        let outcome: RunUploadOutcome;
        try {
          outcome = await runUpload({
            client: convergingClient(sending, (result) => {
              if (result.kind === 'asset') landedEtag = result.storedEtag;
            }),
            source: {
              size: file.size,
              readPart: async ({ start, end }) => {
                const bytes = new Uint8Array(end - start);
                const { bytesRead } = await handle.read(bytes, 0, bytes.byteLength, start);
                return bytesRead === bytes.byteLength ? bytes : bytes.slice(0, bytesRead);
              },
            },
            request,
            idempotencyKey,
            channel: 'local_path',
            agentHold: true,
            ...(partSha256 === undefined ? {} : { partSha256 }),
            ...(cancelStartBy === undefined ? {} : { signal: unstarted.signal }),
            ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
            onCreated: (created) => {
              cancelStartBy?.();
              entry.created = created;
              uploadId = created.id;
              reservedAt = created.path;
              warnings = created.warnings;
            },
          });
        } catch (error) {
          const discarded = await discardEarly(client, uploadId);
          const unread = `${escapeNameForDisplay(file.real)} could not be read while it was sent (${error instanceof Error ? error.message : String(error)})`;
          return {
            error: {
              code: 'upload-failed',
              message: discarded
                ? `${unread}, so the upload was discarded.`
                : `${unread}, and ${UNCONFIRMED_DISCARD}`,
              retryable: true,
            },
          };
        } finally {
          cancelStartBy?.();
          await handle.close();
        }
        switch (outcome.kind) {
          case 'unknown':
            return { uploadStatus: 'complete', localPath: file.real, size: file.size };
          case 'completed':
            return completedAnswer(outcome.completed, file, warnings);
          case 'deduped': {
            const { uploadId: earlier, asset } = outcome.deduped;
            return landedAnswer(
              {
                ...(earlier === null ? {} : { uploadId: earlier }),
                asset,
                storedEtag: landedEtag ?? asset.etag,
              },
              true,
              file,
              undefined,
            );
          }
          case 'existing-document':
            return landedDocumentAnswer(
              { document: outcome.existing.document, deduped: true },
              file,
              undefined,
            );
          case 'refused':
          case 'aborted': {
            const changed = isChangedWhileSent(outcome);
            report.changedPart =
              changed && outcome.kind === 'refused' && outcome.phase === 'part'
                ? uploadFailureCode(outcome.failure)
                : undefined;
            const refusal =
              outcome.kind !== 'refused'
                ? undefined
                : outcome.failure.kind === 'network' && credentialRefused !== undefined
                  ? credentialRefused
                  : changed
                    ? toolError(
                        uploadFailureCode(outcome.failure),
                        `${escapeNameForDisplay(file.real)} changed while it was sent, so it was not uploaded. Upload it again once it stops changing.`,
                        true,
                      )
                    : failureResult(outcome.failure, request.target.name);
            const ended = await endEarly(client, outcome);
            if (ended.kind === 'landed') {
              report.changedPart = undefined;
              return completedAnswer(ended.landed, file, undefined);
            }
            if (ended.kind === 'landed-unread') {
              report.changedPart = undefined;
              const { path, ...rest } = ended.landed;
              if (path === undefined) return unsaidLanding(file.real, reservedAt);
              return unreadLandingAnswer(
                {
                  ...rest,
                  path,
                  ...(outcome.uploadId === undefined ? {} : { uploadId: outcome.uploadId }),
                },
                file,
              );
            }
            if (ended.kind === 'ended' && !ended.discarded && completionMayHaveCommitted()) {
              report.changedPart = undefined;
              return unconfirmedLanding(file.real, reservedAt);
            }
            const answer = (refusal?.structuredContent ?? NOT_STARTED) as {
              readonly error: { readonly message: string };
            };
            const note =
              ended.kind === 'ended' && !ended.discarded ? UNCONFIRMED_DISCARD : undefined;
            return note === undefined
              ? answer
              : {
                  ...answer,
                  error: { ...answer.error, message: `${answer.error.message} ${note}` },
                };
          }
          case 'digest-mismatch': {
            const { asset } = outcome.completed.result;
            const copy =
              asset === null ? 'the copy' : `the copy at ${escapeNameForDisplay(asset.path)}`;
            return {
              error: {
                code: 'content-mismatch',
                message: `${escapeNameForDisplay(file.real)} changed while it was sent, so ${copy} may not match it. Upload it again once it stops changing.`,
                retryable: false,
              },
            };
          }
        }
      })(),
    };
    if (letGo !== undefined) void entry.answer.then(letGo, letGo);
    return entry;
  };

  const importMarkdown = async (
    brain: LocalUploadBrain,
    token: string,
    args: LocalUploadArgs,
    name: string,
    bytes: Uint8Array,
    located: ReadFile,
  ): Promise<CallToolResult> => {
    if (!isStorableAssetName(name))
      return toolResult({
        error: uploadToolError(
          {
            kind: 'refused',
            type: 'urn:openknowledge:error:asset-name-refused',
            nameReason: 'invalid-name',
          },
          undefined,
          name,
        ),
      });
    const api = brainApi(brain, token, 'full');
    const settingsApi = brainApi(brain, token, 'except-outputs');
    const { brainId } = brain;
    let folder: string | undefined;
    try {
      folder = await resolveUploadPlacement(
        { folder: args.folder, parentDocName: args.parentDocumentPath, placement: args.placement },
        () => brainAttachmentFolder(settingsApi, brainId),
      );
    } catch (error) {
      failedStep('folder lookup', error);
      return settingsFailure(error, name);
    }
    if (folder === undefined)
      return toolError(
        'invalid-request',
        `A brain cannot hold that folder, so '${escapeNameForDisplay(name)}' was not uploaded. Pass another \`folder\`.`,
      );
    const path = folder === '' ? name : `${folder}/${name}`;
    try {
      const imported = await api.brains.files.import({
        brainId,
        path,
        base64: Buffer.from(bytes).toString('base64'),
        idempotencyKey: randomUUID(),
        ...(args.summary === undefined ? {} : { summary: args.summary }),
      });
      return toolResult(importedAnswer(imported, located));
    } catch (error) {
      failedStep('import', error);
      return importFailure(error, name, path);
    }
  };

  const settle = async (
    entry: Landing,
    file: ReadFile,
    windowMs: number | undefined,
    reports: PathUploadReports | undefined,
  ) => {
    if (windowMs === undefined) return toolResult(await entry.answer);
    let cancelWait: (() => void) | undefined;
    const waited = new Promise<undefined>((resolveWait) => {
      cancelWait = arm(() => resolveWait(undefined), windowMs);
    });
    try {
      const done = await Promise.race([entry.answer, waited]);
      if (done !== undefined) return toolResult(done);
      entry.outlived = true;
      const created = entry.created;
      if (created === undefined) return toolResult(NOT_STARTED);
      if (reports && entry.reports === reports) {
        const { id: uploadId } = created;
        reports.set(uploadId, entry.report);
        const forget = () => {
          if (reports.get(uploadId) === entry.report) reports.delete(uploadId);
        };
        void entry.answer.then(() => {
          if (entry.report.changedPart === undefined) forget();
        }, forget);
      }
      return toolResult({
        uploadId: created.id,
        uploadStatus: 'uploading',
        path: created.path,
        src: created.name,
        size: file.size,
        localPath: file.real,
      } satisfies LocalPathDoorAnswer);
    } finally {
      cancelWait?.();
    }
  };

  return {
    async upload(brain: LocalUploadBrain, args: Record<string, unknown>): Promise<CallToolResult> {
      const extra = PATH_EXCLUSIVE.filter((field) => args[field] !== undefined);
      if (extra.length > 0)
        return toolError(
          'invalid-request',
          `\`path\` sends the file itself, so ${extra.map((field) => `\`${field}\``).join(', ')} cannot be passed with it. Nothing was read.`,
        );
      const replacing = PATH_REPLACE.filter((field) => args[field] !== undefined);
      if (replacing.length > 0)
        return toolError(
          'invalid-request',
          `\`path\` uploads a new file and overwrites none, so ${replacing.map((field) => `\`${field}\``).join(', ')} cannot be passed with it. Nothing was read. To overwrite a file in place, run \`${brainCliProduct().cliCommandName} upload FILE --brain SCOPE/NAME --replace ASSET_ID --if-match ETAG\` from a shell on this computer, or pass the file inline as base64 in \`content\` with \`replaceAssetId\` and \`ifMatch\`.`,
        );
      const parsed = LocalUploadArgsSchema.safeParse(args);
      if (!parsed.success)
        return toolError(
          'invalid-request',
          `The upload arguments were refused: ${parsed.error.issues.map((issue) => `${issue.path.join('.') || 'arguments'}: ${issue.message}`).join('; ')}. Nothing was read.`,
        );
      return uploadPath(brain, parsed.data);
    },
  };

  async function uploadPath(
    brain: LocalUploadBrain,
    args: LocalUploadArgs,
  ): Promise<CallToolResult> {
    const located = await locate(options.fence, brain.brainUrl, args.path);
    if (located.kind === 'refused') return located.result;
    if (!located.stats.isFile())
      return toolError(
        'invalid-request',
        `${escapeNameForDisplay(located.requested)} is not a file.`,
      );
    let handle: FileHandle;
    try {
      handle = await open(located.real, READ_FLAGS);
    } catch (error) {
      const code = errnoCodeOrUnknown(error);
      return MOVED_AWAY.has(code)
        ? fileChanged(located.requested)
        : toolError(
            'file-not-found',
            `${escapeNameForDisplay(located.requested)} could not be opened for reading (${code}). Tell the user.`,
          );
    }
    let owned = false;
    try {
      const stat = await readLocal(handle.stat({ bigint: true }));
      if (stat.kind === 'unreadable') return readFailed(located.requested, stat.code);
      const opened = stat.value;
      const again = await located.recheck();
      if (again.kind === 'unreadable') return unreadableFile(located.requested, again.code);
      if (
        !sameFile(opened, located.stats) ||
        again.kind !== 'file' ||
        again.real !== located.real ||
        !sameFile(opened, again.stats)
      )
        return fileChanged(located.requested);
      const size = Number(opened.size);
      const read = await readLocal(readHead(handle));
      if (read.kind === 'unreadable') return readFailed(located.requested, read.code);
      const head = read.value;
      if (
        isProtectedUploadSource(located.requested, head) ||
        isProtectedUploadSource(located.real, head)
      )
        return protectedFile(located.requested);
      const name = args.name ?? basename(located.requested);
      const contentType = cloudUploadContentType(await cloudAssetClassFor(name, head));
      const signedIn = await brain.credential();
      if ('refused' in signedIn) return signedIn.refused;
      if (takesDocumentImport(name, size)) {
        const whole = await readLocal(readWhole(handle, size));
        if (whole.kind === 'unreadable') return readFailed(located.requested, whole.code);
        const bytes = whole.value;
        if (bytes === undefined) return fileChangedWhileRead(located.requested);
        return await importMarkdown(brain, signedIn.token, args, name, bytes, {
          real: located.real,
          size,
        });
      }
      let limits: UploadLimits;
      const readStarted = clock();
      const readWindow = new AbortController();
      const cancelReadWindow =
        answerWithinMs === undefined ? undefined : arm(() => readWindow.abort(), answerWithinMs);
      try {
        limits = await advertisedUploadLimits(
          brainApi(brain, signedIn.token, 'full'),
          brain.brainId,
          size,
          {
            signal: readWindow.signal,
            onUnreadable: (error) => failedStep('limits read', error),
            ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
          },
        );
      } catch (error) {
        return readWindow.signal.aborted
          ? cloudUnavailable(
              `${CLOUD} did not say in time how it takes uploads into this brain, so '${escapeNameForDisplay(name)}' was not sent and nothing was reserved.`,
              true,
            )
          : limitsFailure(error, name);
      } finally {
        cancelReadWindow?.();
      }
      const windowMs =
        answerWithinMs === undefined
          ? undefined
          : Math.max(0, answerWithinMs - (clock() - readStarted));
      const hashed = await readLocal(hashUploadFile(handle, size, limits));
      if (hashed.kind === 'unreadable') return readFailed(located.requested, hashed.code);
      if (hashed.value === undefined) return fileChangedWhileRead(located.requested);
      const { sha256, partSha256 } = hashed.value;
      const folder = args.folder === undefined ? {} : { folder: args.folder };
      const placement = args.placement === undefined ? {} : { placement: args.placement };
      const request: NewFileRequest = {
        target: {
          kind: 'new',
          name,
          ...folder,
          ...(args.parentDocumentPath === undefined
            ? {}
            : { parentDocumentPath: args.parentDocumentPath }),
          ...(args.folder === undefined ? placement : {}),
        },
        size,
        contentType,
        sha256,
      };
      const key = `local-path-${await uploadIdempotencyKey(
        {
          name,
          sha256,
          ...folder,
          ...(args.parentDocumentPath === undefined
            ? {}
            : { parentDocName: args.parentDocumentPath }),
          ...placement,
        },
        partSha256,
      )}`;
      const file = { real: located.real, size };
      const slot = `${brain.brainId}:${key}`;
      const running = landing.get(slot);
      if (running !== undefined) return await settle(running, file, windowMs, brain.reports);
      const entry = begin(brain, handle, file, request, key, partSha256, windowMs);
      owned = true;
      landing.set(slot, entry);
      void entry.answer.then(
        (answer) => {
          landing.delete(slot);
          if (entry.outlived)
            options.log?.(
              `path upload ${entry.created?.id ?? 'not started'} ended after its call answered (${outcomeCode(answer)})`,
            );
        },
        () => landing.delete(slot),
      );
      return await settle(entry, file, windowMs, brain.reports);
    } finally {
      if (!owned) await handle.close();
    }
  }
}
