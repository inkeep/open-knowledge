import { randomUUID } from 'node:crypto';
import { type FileHandle, open, readFile, realpath, stat } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  isStorableAssetName,
  resolveUploadPlacement,
} from '@inkeep/openknowledge-core/asset-naming';
import {
  ASSET_CLASS_PROBE_BYTES,
  cloudAssetClassFor,
  cloudUploadContentType,
} from '@inkeep/openknowledge-core/asset-type';
import {
  agentConnectionType,
  CONNECTION_TYPE_HEADER,
} from '@inkeep/openknowledge-core/client-version';
import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import { cloudMcpUrl } from '@inkeep/openknowledge-core/cloud-constants';
import { DOCUMENT_OPEN_BYTE_LIMIT } from '@inkeep/openknowledge-core/constants/document-open';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core/constants/product';
import {
  agentErrorCode,
  type CloudBrain,
  classifyPublicApiError,
  createPublicApiClient,
  onlyCloudBrain,
  operationRefusalProblemType,
  type PublicApiClient,
  type PublicApiClientOptions,
  type PublicApiErrorKind,
  type PublicApiOutputs,
  problemTypeName,
  publicApiCallMayHaveApplied,
  readingOwnIdFrom,
  retryAfterMs,
} from '@inkeep/openknowledge-core/public-api';
import { BrainSchema, CloudBrainSchema } from '@inkeep/openknowledge-core/public-api/schemas';
import { isSafePathSegment } from '@inkeep/openknowledge-core/resource-ids';
import {
  type DocumentBytesShortfall,
  documentBytesShortfall,
  isDocumentName,
} from '@inkeep/openknowledge-core/route-admit';
import {
  type ImportedFile,
  knownStoredFileReason,
  takesDocumentImport,
} from '@inkeep/openknowledge-core/schemas/api';
import { escapeNameForDisplay } from '@inkeep/openknowledge-core/unsafe-name-characters';
import {
  abortableUploadSleep,
  brainUploadsUrl,
  createUploadClient,
  DEFAULT_UPLOAD_RETRY_POLICY,
  isCapacityWaitExhausted,
  isChangedWhileSent,
  NewUploadTargetSchema,
  type RunUploadOutcome,
  runUpload,
  storageQuotaFigures,
  type UploadAssetResult,
  type UploadCreated,
  type UploadDocumentResult,
  type UploadLimits,
  type UploadPathRefusalReason,
  type UploadPlacement,
  UploadPlacementSchema,
  type UploadProblem,
  type UploadProgress,
  type UploadRefusal,
  type UploadResult,
  uploadRefusal,
  uploadRefusalOfProblem,
} from '@inkeep/openknowledge-core/uploads';
import { formatDecimalByteSize, formatFileSize } from '@inkeep/openknowledge-core/utils/file-size';
import {
  FederatedBrainError,
  isProtectedUploadSource,
  relayedApiRetryable,
} from '@inkeep/openknowledge-server/brain-forwarding';
import {
  federatedBrainsOutputSchema,
  loadFederatedTools,
  resolveBrain,
} from '@inkeep/openknowledge-server/brain-mcp';
import type { GatewayStart } from '../background-host/host/gateway-client.ts';
import { cloudAppVersionHeaders } from '../brain/app-version.ts';
import { brainAttachmentFolder } from '../brain/brain-attachment-folder.ts';
import { EXIT, exitForStatus, exitForUploadProblem } from '../brain/generator/exit-codes.ts';
import {
  clientOutdatedGuidance,
  cloudAuthGuidance,
  operationFailure,
} from '../brain/generator/failure.ts';
import {
  type AgentEnvironment,
  publicAgentIdentityHeaders,
  unrepresentableIdentityMessage,
} from '../brain/identity.ts';
import { brainErrorExitCode, errorCodeExit } from '../brain/output.ts';
import { brainCliProduct } from '../brain/running-product.ts';
import { appSignInAdvice, cliLoginAdvice } from '../brain/sign-in-advice.ts';
import {
  convergingClient,
  discardEarly,
  endEarly,
  UNANSWERED_RESERVATION,
  UNCONFIRMED_DISCARD,
} from '../brain/upload-ending.ts';
import {
  advertisedUploadLimits,
  hashUploadFile,
  uploadIdempotencyKey,
} from '../brain/upload-part-digests.ts';
import { outputFormat } from '../output-format.ts';
import { createCliCloudAuth } from './cli-auth.ts';

interface CloudCliIo {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

export interface CloudUploadDeps {
  readonly home: string;
  readonly cwd?: string;
  readonly brain?: string | undefined;
  readonly fetch: typeof fetch;
  readonly env?: AgentEnvironment;
  readonly io: CloudCliIo;
  readonly signal?: AbortSignal;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly auth?: UploadAuth;
  readonly start?: () => Promise<GatewayStart>;
}

interface UploadAuth {
  pointer: () =>
    | { readonly resource: string }
    | undefined
    | Promise<{ readonly resource: string } | undefined>;
  token: (resource: string) => ReturnType<ReturnType<typeof createCliCloudAuth>['token']>;
}

async function signedInAuth(
  home: string,
  start: (() => Promise<GatewayStart>) | undefined,
): Promise<UploadAuth> {
  const [{ readFederatedMcpPointer }, { createAppCloudBrains }] = await Promise.all([
    import('@inkeep/openknowledge-core/brain-discovery'),
    import('../brain/cloud.ts'),
  ]);
  const cloud = createAppCloudBrains({ home, ...(start === undefined ? {} : { start }) });
  return {
    pointer: async () => {
      const app = readFederatedMcpPointer(home);
      if (app === undefined) return createCliCloudAuth(home).pointer();
      await cloud.credential(app.resource);
      return app;
    },
    token: (resource) =>
      cloud.credential(resource).then(({ token, expiresAt }) => ({ token, expiresAt })),
  };
}

function interruptedBeforeStart(file: string, io: CloudCliIo): number {
  io.err(
    `error: The upload of ${escapeNameForDisplay(file)} was interrupted before it started, so nothing was uploaded. [upload-interrupted]`,
  );
  return EXIT.cancelled;
}

function credentialRefusal(error: unknown, io: CloudCliIo): number {
  if (!(error instanceof FederatedBrainError)) throw error;
  io.err(`error: ${error.detail.message} [${error.detail.code}]`);
  return errorCodeExit(error.detail.code, error.detail.retryable) ?? EXIT.service;
}

const CLOUD = DESKTOP_PRODUCTS.cloud.productName;
const TOKEN_SKEW_MS = 5_000;
const BRAIN_LOOKUP_TIMEOUT_MS = 10_000;
const exactCloudBrain = readingOwnIdFrom(
  'brainId',
  CloudBrainSchema.pick({ id: true, kind: true }),
);
const IMPORT_TIMEOUT_MS = 5 * 60_000;
const BRAIN_SETUP_TIMEOUT_MS = 10 * 60_000;
const BRAIN_SETUP_READ_TIMEOUT_MS = 10_000;
const BRAIN_SETUP_POLL_MS = 1_000;
const IMPORT_REFUSAL_KINDS: ReadonlySet<PublicApiErrorKind> = new Set([
  'invalid-request',
  'conflict',
  'payload-too-large',
]);
const signInHint = () => `${appSignInAdvice()} ${cliLoginAdvice(' --server <cloud-url>')}`;
const UNREACHABLE = `${CLOUD} could not be reached. Try again shortly.`;
const OLDER_CLOUD = `${CLOUD} runs an older version than this app, so it does not take uploads from it yet. Nothing was uploaded. Try again once ${CLOUD} is updated.`;

const usage = () =>
  [
    `Usage: ${brainCliProduct().cliCommandName} upload <file> [--brain <scope/name|brainId>] [options]`,
    '',
    'Upload any local file, up to the per-file upload limit (100 MiB by default), to a cloud brain and print its path. Markdown, code, config, text and diagram files that are valid UTF-8 and at most 512 KiB become editable documents. Larger files and invalid UTF-8 stay read-only as assets.',
    '',
    'Options:',
    '  --brain <brain>      the brain, as scope/name, a short name, or a brain id; defaults to the app or folder pin',
    '  --folder <folder>    the folder to upload into',
    '  --parent <path>      full path of the page from the brain root, such as notes/plan.md; the attachment folder setting picks the folder',
    '  --placement <where>  parent_dir puts the file beside the parent document. The default, configured_attachments, uses the attachment folder setting',
    '  --name <fileName>    the file name to use (default: the local file name)',
    '  --summary <text>     a one-line summary of the change, cut to 80 characters, shown in the history of the document the file becomes',
    '  --replace <assetId>  overwrite that file in place, keeping its path and links; needs --if-match',
    '  --if-match <etag>    with --replace: the version the upload that wrote the file printed with --json, as storedEtag (etag for an inline import)',
    '  --json               print the imported document or asset metadata, or the upload result, instead of the path',
    '  -h, --help           show this help',
  ].join('\n');

type Resolved =
  | {
      readonly ok: true;
      readonly id: string;
      readonly setup?: { readonly first: CloudBrain | undefined };
    }
  | { readonly ok: false; readonly exit: number };

async function resolveBrainId(
  selector: string,
  resource: string,
  deps: CloudUploadDeps & { readonly auth: UploadAuth },
): Promise<Resolved> {
  const failed = (message: string, exit: number): Resolved => {
    deps.io.err(`error: ${message}`);
    return { ok: false, exit };
  };
  let token: Awaited<ReturnType<UploadAuth['token']>>;
  try {
    token = await deps.auth.token(resource);
  } catch (error) {
    return { ok: false, exit: credentialRefusal(error, deps.io) };
  }
  if (!token || token.expiresAt <= Date.now() + TOKEN_SKEW_MS)
    return failed(
      `${CLOUD} did not provide a credential to list brains. ${signInHint()}`,
      EXIT.service,
    );
  const lookupSignal = () => {
    const timeout = AbortSignal.timeout(BRAIN_LOOKUP_TIMEOUT_MS);
    return deps.signal === undefined ? timeout : AbortSignal.any([deps.signal, timeout]);
  };
  if (isSafePathSegment(selector)) {
    const api = createPublicApiClient({
      connection: { connectionType: agentConnectionType(deps.env ?? process.env, 'cli') },
      origin: new URL(resource).origin,
      token: () => token.token,
      fetch: deps.fetch,
      validation: 'except-outputs',
    });
    try {
      const answer = await api.brains.get({ brainId: selector }, { signal: lookupSignal() });
      if (exactCloudBrain.safeParse(answer).data?.id !== selector)
        return failed(`${CLOUD} did not answer with the selected brain.`, EXIT.service);
      const read = BrainSchema.safeParse(answer);
      const brain = read.success && read.data.kind === 'cloud' ? read.data : undefined;
      return brain?.status === 'ready'
        ? { ok: true, id: selector }
        : { ok: true, id: selector, setup: { first: brain } };
    } catch (error) {
      if (deps.signal?.aborted) return { ok: false, exit: EXIT.cancelled };
      const refusal = classifyPublicApiError(error);
      if (refusal.source !== 'api' || refusal.code !== 'NOT_FOUND') {
        if (refusal.kind === 'network') return failed(UNREACHABLE, EXIT.service);
        const reported = operationFailure(error, { effect: 'read' });
        return failed(reported.message, reported.exit);
      }
    }
  }
  const { forwardToolCall, toolError } = await loadFederatedTools();
  const listSignal = lookupSignal();
  const listed = await forwardToolCall(
    deps.fetch,
    cloudMcpUrl(resource),
    {
      authorization: `Bearer ${token.token}`,
      [CONNECTION_TYPE_HEADER]: agentConnectionType(deps.env ?? process.env, 'cli'),
    },
    {
      tool: 'brains',
      readOnly: true,
      arguments: {},
      client: undefined,
      signal: listSignal,
    },
    () => toolError('cloud-unavailable', UNREACHABLE),
    () =>
      toolError(
        'cloud-sign-in-refused',
        `${CLOUD} refused this computer's sign-in. ${signInHint()}`,
      ),
  ).catch(() => undefined);
  if (deps.signal?.aborted) return { ok: false, exit: EXIT.cancelled };
  if (listSignal.aborted) {
    const reported = operationFailure(listSignal.reason, { effect: 'read' });
    return failed(reported.message, reported.exit);
  }
  if (listed === undefined) return failed(UNREACHABLE, EXIT.service);
  const parsed = federatedBrainsOutputSchema.safeParse(listed.structuredContent);
  const brains = parsed.success ? parsed.data.brains : undefined;
  if (!brains) {
    const error = parsed.success ? parsed.data.error : undefined;
    if (error?.code === 'client-outdated')
      return failed(
        `${clientOutdatedGuidance().what} ${clientOutdatedGuidance().next}`,
        EXIT.outdated,
      );
    return failed(
      error?.message ?? `${CLOUD} could not list brains. Try again shortly.`,
      (error && errorCodeExit(error.code, error.retryable)) ?? EXIT.service,
    );
  }
  const candidates = brains.flatMap(({ id, qualifiedName }) => {
    const slash = qualifiedName.indexOf('/');
    return id === selector || slash <= 0
      ? []
      : [{ id, scope: qualifiedName.slice(0, slash), name: qualifiedName.slice(slash + 1) }];
  });
  const resolution = resolveBrain(selector, candidates);
  return resolution.ok
    ? { ok: true, id: resolution.project.id }
    : failed(resolution.error.message, EXIT.usage);
}

async function defaultBrainId(
  resource: string,
  deps: CloudUploadDeps & { readonly auth: UploadAuth },
): Promise<Resolved> {
  const { resolveCloudBrain } = await import('../brain/routing.ts');
  const selected = await resolveCloudBrain({
    startupCwd: deps.cwd ?? process.cwd(),
    home: deps.home,
    env: deps.env,
    fetch: deps.fetch,
  });
  if (!selected.ok) {
    deps.io.err(`error: ${selected.message} [${selected.code}]`);
    return {
      ok: false,
      exit: brainErrorExitCode(selected.code, selected.retryable, selected.status),
    };
  }
  return selected.brainId === undefined
    ? resolveBrainId(selected.qualified, resource, deps)
    : { ok: true, id: selected.brainId };
}

function accountToken(auth: UploadAuth, resource: string): () => Promise<string | undefined> {
  let cached: { readonly token: string; readonly expiresAt: number } | undefined;
  const fresh = () => cached !== undefined && cached.expiresAt > Date.now() + TOKEN_SKEW_MS;
  return async () => {
    if (!fresh()) cached = await auth.token(resource);
    return fresh() ? cached?.token : undefined;
  };
}

async function waitForUploadBrain(
  client: Pick<PublicApiClientOptions, 'connection' | 'origin' | 'token' | 'headers'>,
  brainId: string,
  first: CloudBrain | undefined,
  file: string,
  deps: CloudUploadDeps,
): Promise<number | undefined> {
  const { io } = deps;
  const deadline = AbortSignal.timeout(BRAIN_SETUP_TIMEOUT_MS);
  const signal = deps.signal === undefined ? deadline : AbortSignal.any([deps.signal, deadline]);
  const sleep = deps.sleep ?? abortableUploadSleep;
  let retryHintMs: number | undefined;
  const api = createPublicApiClient({
    ...client,
    fetch: async (input, init) => {
      const response = await deps.fetch(input, init);
      if (!init.signal?.aborted)
        retryHintMs = retryAfterMs(response.headers.get('retry-after'), Date.now());
      return response;
    },
    timeoutMs: BRAIN_SETUP_READ_TIMEOUT_MS,
    validation: 'full',
  });
  let retryDelayMs = BRAIN_SETUP_POLL_MS;
  let waiting: 'preparing' | 'reopening' | undefined;
  let lastReadError: unknown;
  const nextRead = async (): Promise<CloudBrain | undefined> => {
    retryHintMs = undefined;
    const read = await api.brains.get({ brainId }, { signal }).catch(async (error: unknown) => {
      signal.throwIfAborted();
      if (!relayedApiRetryable(error, true)) throw error;
      lastReadError = error;
      await sleep(
        Math.min(BRAIN_SETUP_TIMEOUT_MS, Math.max(retryDelayMs, retryHintMs ?? 0)),
        signal,
      );
      retryDelayMs = Math.min(retryDelayMs * 2, DEFAULT_UPLOAD_RETRY_POLICY.maxDelayMs);
      return undefined;
    });
    return read === undefined ? undefined : onlyCloudBrain(read);
  };
  try {
    for (let brain: CloudBrain | undefined = first; ; brain = await nextRead()) {
      signal.throwIfAborted();
      if (brain === undefined) continue;
      lastReadError = undefined;
      switch (brain.status) {
        case 'ready':
          return undefined;
        case 'pending':
        case 'reopening':
          waiting = brain.status === 'pending' ? 'preparing' : 'reopening';
          retryDelayMs = BRAIN_SETUP_POLL_MS;
          await sleep(BRAIN_SETUP_POLL_MS, signal);
          break;
        case 'failed':
          io.err(`error: ${CLOUD} could not create the brain, so nothing was uploaded.`);
          return EXIT.refused;
        case 'suspended':
          io.err(
            `error: ${CLOUD} has suspended this brain, so nothing was uploaded. Contact support@inkeep.com to find out why.`,
          );
          return EXIT.refused;
        default:
          io.err(`error: ${CLOUD} says this brain is unavailable, so nothing was uploaded.`);
          return EXIT.service;
      }
    }
  } catch (error) {
    if (deps.signal?.aborted) return interruptedBeforeStart(file, io);
    if (deadline.aborted) {
      if (lastReadError === undefined) {
        io.err(
          `error: ${waiting === undefined ? 'Could not confirm that the brain is ready' : `${CLOUD} is still ${waiting} the brain`}, so nothing was uploaded. Run the upload again later.`,
        );
        return EXIT.retry;
      }
      const lastFailure =
        classifyPublicApiError(lastReadError).kind === 'network'
          ? `${CLOUD} could not be reached.`
          : operationFailure(lastReadError, { effect: 'read' }).message;
      io.err(
        `error: Could not confirm that the brain is ready, so nothing was uploaded; run the upload again later. ${lastFailure}`,
      );
      return EXIT.retry;
    }
    if (error instanceof FederatedBrainError) return credentialRefusal(error, io);
    if (classifyPublicApiError(error).kind === 'network') {
      io.err(`error: ${UNREACHABLE}`);
      return EXIT.service;
    }
    const reported = operationFailure(error, { effect: 'read' });
    io.err(`error: ${reported.message}`);
    return reported.exit;
  }
}

async function readHead(handle: FileHandle): Promise<Uint8Array> {
  const head = new Uint8Array(ASSET_CLASS_PROBE_BYTES);
  const { bytesRead } = await handle.read(head, 0, head.byteLength, 0);
  return head.subarray(0, bytesRead);
}

async function fileHead(path: string): Promise<Uint8Array> {
  const handle = await open(path, 'r');
  try {
    return await readHead(handle);
  } finally {
    await handle.close();
  }
}

function pathRefusalText(file: string, reason: UploadPathRefusalReason): string {
  switch (reason) {
    case 'secret-path':
      return `${file} looks like a credentials file, so it was not uploaded. Credentials stay on your computer; if this file holds none, rename it and upload it again.`;
    case 'reserved-path':
      return `${file} would go in a folder the brain keeps for itself, so it was not uploaded. Upload it to a different folder.`;
    case 'ignored-path':
      return `${file} is a temporary or system file that brains do not store, so it was not uploaded. Upload the original file instead.`;
    case 'folder-ignored':
      return `${file} is in a place the synced folder ignores, so it was not uploaded. Upload it to a different folder.`;
  }
}

function refusalText(refusal: UploadRefusal): string | undefined {
  const file = escapeNameForDisplay(refusal.fileName);
  switch (refusal.cause) {
    case 'too-large':
      return `${file} is larger than ${refusal.limitBytes === undefined ? "this brain's upload limit" : `the ${formatFileSize(refusal.limitBytes)} upload limit`}, so it was not uploaded. Choose a smaller file, or make this one smaller and upload it again.`;
    case 'name':
      return `${file} cannot be used as a file name in that folder, so it was not uploaded. Rename the file and upload it again.`;
    case 'path':
      return pathRefusalText(file, refusal.pathReason);
    case 'case-clash':
      return `${file} differs from ${escapeNameForDisplay(refusal.clashesWith)} only in letter case or accents, so it was not uploaded. Rename the file and upload it again.`;
    case 'rate':
      return `Too many uploads are running in this brain, so ${file} was not uploaded. Wait a moment, then upload it again.`;
    case 'quota':
      return undefined;
  }
}

const TARGET_FIELD_OPTIONS: ReadonlyMap<string, string> = new Map(
  Object.entries({
    'target.name': 'name',
    'target.folder': 'folder',
    'target.parentDocumentPath': 'parent',
    'target.placement': 'placement',
    'target.assetId': 'replace',
    'target.ifMatch': 'if-match',
  }),
);

function problemLine(problem: UploadProblem, name: string) {
  if (problem.type === 'urn:openknowledge:error:invalid-request' && problem.field !== undefined)
    return `error: The upload request is malformed: \`${TARGET_FIELD_OPTIONS.get(problem.field) ?? problem.field}\` is missing or invalid. [${problem.type}]`;
  const figures = storageQuotaFigures(problem);
  if (figures !== undefined)
    return `error: This brain's storage limit is ${formatDecimalByteSize(figures.limitBytes)} and ${formatDecimalByteSize(figures.usedBytes)} is in use, so this ${formatDecimalByteSize(figures.requestedBytes)} file does not fit. [${problem.type}]`;
  const refusal = uploadRefusalOfProblem(name, problem);
  const text = refusal === undefined ? undefined : refusalText(refusal);
  return `error: ${text ?? problem.title} [${problem.type}]`;
}

function refusalExit(
  outcome: Extract<RunUploadOutcome, { kind: 'refused' }>,
  file: string,
  name: string,
  io: CloudCliIo,
): number {
  const failure = outcome.failure;
  if (failure.kind === 'network') {
    io.err(`error: ${UNREACHABLE}`);
    return EXIT.service;
  }
  if (failure.kind === 'unserved') {
    io.err(`error: ${OLDER_CLOUD}`);
    return EXIT.service;
  }
  if (failure.kind === 'unexpected' && failure.clientOutdated !== undefined) {
    io.err(`error: ${clientOutdatedGuidance().what} ${clientOutdatedGuidance().next}`);
    return EXIT.outdated;
  }
  if (failure.status === 401)
    io.err(`error: ${cloudAuthGuidance().unauthorized.what} ${signInHint()}`);
  else if (failure.status === 403)
    io.err(`error: ${cloudAuthGuidance().forbidden.what} ${cloudAuthGuidance().forbidden.next}`);
  else if (failure.kind === 'problem' && isChangedWhileSent(outcome)) {
    io.err(
      `error: ${file} changed while it was sent, so it was not uploaded. Upload it again once it stops changing. [${failure.problem.type}]`,
    );
    return EXIT.retry;
  } else if (failure.kind === 'problem')
    io.err(
      isCapacityWaitExhausted(outcome)
        ? `error: ${CLOUD} stayed busy for too long, so ${file} was not uploaded. Run the upload again later. [${failure.problem.type}]`
        : problemLine(failure.problem, name),
    );
  else io.err(`error: ${CLOUD} answered HTTP ${failure.status}.`);
  return failure.kind === 'problem'
    ? exitForUploadProblem(failure.problem.type)
    : exitForStatus(failure.status);
}

interface MarkdownImport {
  readonly api: PublicApiClient;
  readonly settingsApi: PublicApiClient;
  readonly brainId: string;
  readonly bytes: Buffer;
  readonly name: string;
  readonly explicitFolder: string | undefined;
  readonly parent: string | undefined;
  readonly placement: UploadPlacement | undefined;
  readonly summary: string | undefined;
  readonly json: boolean;
  readonly io: CloudCliIo;
  readonly signal: AbortSignal | undefined;
  readonly waitForBrain: () => Promise<number | undefined>;
  readonly file: string;
}

function importFailureExit(error: unknown, name: string, io: CloudCliIo): number {
  const failure = classifyPublicApiError(error);
  if (failure.source === 'api' && failure.defined && IMPORT_REFUSAL_KINDS.has(failure.kind)) {
    const data = (failure.data ?? {}) as {
      readonly type?: unknown;
      readonly reason?: unknown;
      readonly clashesWith?: unknown;
    };
    const refusalType =
      data.type === undefined ? operationRefusalProblemType(data.reason) : undefined;
    const code = refusalType === undefined ? agentErrorCode(failure) : problemTypeName(refusalType);
    const clash =
      typeof data.clashesWith === 'string' && data.clashesWith !== ''
        ? refusalText(
            uploadRefusal({ cause: 'case-clash', fileName: name, clashesWith: data.clashesWith }),
          )
        : undefined;
    const message =
      clash ?? escapeNameForDisplay(error instanceof Error ? error.message : String(error));
    io.err(`error: ${message} [${code}]`);
    const invalidRequest =
      data.reason === 'invalid_request' ||
      (failure.cause === undefined && failure.code === 'BAD_REQUEST');
    return invalidRequest ? EXIT.usage : EXIT.refused;
  }
  const reported = operationFailure(error, { effect: 'create' });
  io.err(`error: ${reported.message}`);
  return reported.exit;
}

function readOnlyNote(path: string, size: number, shortfall: DocumentBytesShortfall): string {
  const name = escapeNameForDisplay(path);
  const limit = formatFileSize(DOCUMENT_OPEN_BYTE_LIMIT);
  const reason =
    shortfall === 'too-large'
      ? `is ${formatFileSize(size)}, over the ${limit} editing limit`
      : 'uses a text encoding other than UTF-8';
  const fix = shortfall === 'too-large' ? 'make it smaller' : 'save it as UTF-8';
  return `${name} ${reason}, so it is stored as a read-only asset. To edit it as a document, ${fix}, delete the asset, then upload it again.`;
}

function importedShortfall(
  imported: ImportedFile,
  bytes: Uint8Array,
): DocumentBytesShortfall | undefined {
  if (imported.kind === 'document') return undefined;
  switch (knownStoredFileReason(imported.assetReason ?? undefined)) {
    case undefined:
      return documentBytesShortfall(bytes);
    case 'over_edit_limit':
      return 'too-large';
    case 'not_utf8':
      return 'not-utf8';
    case 'svg':
    case 'page_collision':
    case 'protected_location':
    case 'conversion_failed':
    case 'retained_as_asset':
      return undefined;
  }
}

function refuseMarkdownFolder(name: string, io: CloudCliIo): number {
  io.err(
    `error: A brain cannot hold that folder, so ${escapeNameForDisplay(name)} was not uploaded. Pass another --folder.`,
  );
  return EXIT.usage;
}

async function importMarkdown(markdown: MarkdownImport): Promise<number> {
  const { api, io, name, brainId } = markdown;
  const options = markdown.signal === undefined ? undefined : { signal: markdown.signal };
  const stopped = await markdown.waitForBrain();
  if (stopped !== undefined) return stopped;
  let answer: PublicApiOutputs['brains']['files']['import'];
  let requestedPath: string;
  let sending = false;
  try {
    const folder =
      markdown.explicitFolder ??
      (await resolveUploadPlacement(
        { parentDocName: markdown.parent, placement: markdown.placement },
        () => brainAttachmentFolder(markdown.settingsApi, brainId, options),
      ));
    if (folder === undefined) return refuseMarkdownFolder(name, io);
    requestedPath = folder === '' ? name : `${folder}/${name}`;
    markdown.signal?.throwIfAborted();
    sending = true;
    answer = await api.brains.files.import(
      {
        brainId,
        path: requestedPath,
        base64: markdown.bytes.toString('base64'),
        idempotencyKey: randomUUID(),
        ...(markdown.summary === undefined ? {} : { summary: markdown.summary }),
      },
      options,
    );
  } catch (error) {
    if (
      markdown.signal?.aborted &&
      (!sending || !publicApiCallMayHaveApplied(classifyPublicApiError(error)))
    )
      return interruptedBeforeStart(markdown.file, io);
    return importFailureExit(error, name, io);
  }
  const { body: imported, status } = answer;
  if (status === 200) io.err(alreadyHeld(imported.path));
  const expectedName =
    imported.kind === 'document' && imported.documentType === 'markdown'
      ? name.replace(/\.mdx?$/i, (suffix) => suffix.toLowerCase())
      : name;
  const renamed = status === 201 && basename(imported.path) !== expectedName;
  if (renamed)
    io.err(
      `Saved as ${escapeNameForDisplay(imported.path)} because ${escapeNameForDisplay(requestedPath)} is taken. To edit an existing document, use exec.`,
    );
  const shortfall = importedShortfall(imported, markdown.bytes);
  if (shortfall !== undefined)
    io.err(readOnlyNote(imported.path, markdown.bytes.byteLength, shortfall));
  io.out(
    markdown.json
      ? JSON.stringify(renamed ? { ...imported, renamed, requestedPath } : imported)
      : escapeNameForDisplay(imported.path),
  );
  return EXIT.ok;
}

export async function runCloudUpload(
  argv: readonly string[],
  deps: CloudUploadDeps,
): Promise<number> {
  const { io } = deps;
  let parsed: ReturnType<typeof parseUploadArgs>;
  try {
    parsed = parseUploadArgs(argv);
  } catch (error) {
    io.err(`error: ${(error as Error).message}`);
    io.err(usage());
    return EXIT.usage;
  }
  const { values, positionals } = parsed;
  const json = outputFormat(values) === 'json';
  if (values.help) {
    io.out(usage());
    return EXIT.ok;
  }
  const [file] = positionals;
  const selector = values.brain ?? deps.brain;
  if (file === undefined || positionals.length > 1) {
    io.err(usage());
    return EXIT.usage;
  }
  if (deps.signal?.aborted) return interruptedBeforeStart(file, io);
  const replacing = values.replace !== undefined;
  if (replacing !== (values['if-match'] !== undefined)) {
    io.err('error: Pass --replace and --if-match together: the file to overwrite and its etag.');
    return EXIT.usage;
  }
  if (
    replacing &&
    (values.folder !== undefined || values.parent !== undefined || values.placement !== undefined)
  ) {
    io.err(
      'error: --replace keeps the file where it is, so it takes no --folder, --parent or --placement.',
    );
    return EXIT.usage;
  }
  if (values.folder !== undefined && values.placement !== undefined) {
    io.err(
      'error: --folder names the folder the file goes in, so it takes no --placement. Pass one of --folder or --placement.',
    );
    return EXIT.usage;
  }
  if (
    values.parent !== undefined &&
    !NewUploadTargetSchema.shape.parentDocumentPath.safeParse(values.parent).success
  ) {
    io.err(
      `error: --parent takes the full path of a page, ending in .md or .mdx, such as notes/plan.md, not ${values.parent}.`,
    );
    return EXIT.usage;
  }
  const placement =
    values.placement === undefined ? undefined : UploadPlacementSchema.safeParse(values.placement);
  if (placement !== undefined && !placement.success) {
    io.err(
      `error: --placement takes ${UploadPlacementSchema.options.join(' or ')}, not ${values.placement}.`,
    );
    return EXIT.usage;
  }
  const path = resolve(deps.cwd ?? '.', file);
  const stats = await stat(path).catch(() => undefined);
  if (!stats?.isFile()) {
    io.err(`error: ${escapeNameForDisplay(file)} is not a file.`);
    return EXIT.usage;
  }
  const real = await realpath(path);
  const protectedFile = () => {
    io.err(
      `error: ${escapeNameForDisplay(path)} is a protected file (keys, credentials and environment files are never uploaded), so nothing was uploaded. Credentials stay on your computer; if this file holds none, rename it and upload it again. [path-not-allowed]`,
    );
    return EXIT.refused;
  };
  if (isProtectedUploadSource(path) || isProtectedUploadSource(real)) return protectedFile();
  const name = values.name ?? basename(file);
  const head = await fileHead(path);
  if (isProtectedUploadSource(path, head) || isProtectedUploadSource(real, head))
    return protectedFile();

  const identity = publicAgentIdentityHeaders(deps.env ?? process.env);
  if (identity.kind === 'unrepresentable') {
    io.err(`error: ${unrepresentableIdentityMessage(identity)}`);
    return EXIT.usage;
  }
  const headers = {
    ...identity.headers,
    ...cloudAppVersionHeaders(),
  };
  const auth = deps.auth ?? (await signedInAuth(deps.home, deps.start));
  let pointer: Awaited<ReturnType<UploadAuth['pointer']>>;
  try {
    pointer = await auth.pointer();
  } catch (error) {
    return credentialRefusal(error, io);
  }
  if (!pointer) {
    io.err(`error: This computer is not signed in to ${CLOUD}. ${signInHint()}`);
    return EXIT.service;
  }
  const importsDocument = !replacing && takesDocumentImport(name, stats.size);
  let explicitMarkdownFolder: string | undefined;
  if (importsDocument) {
    if (!isStorableAssetName(name)) {
      io.err(
        `error: ${refusalText(uploadRefusal({ cause: 'name', fileName: name, nameReason: 'invalid-name' }))} [urn:openknowledge:error:asset-name-refused]`,
      );
      return exitForUploadProblem('urn:openknowledge:error:asset-name-refused');
    }
    if (values.folder !== undefined) {
      explicitMarkdownFolder = await resolveUploadPlacement({ folder: values.folder }, undefined);
      if (explicitMarkdownFolder === undefined) return refuseMarkdownFolder(name, io);
    }
  }
  const origin = new URL(pointer.resource).origin;
  const brain =
    selector === undefined
      ? await defaultBrainId(pointer.resource, { ...deps, auth })
      : await resolveBrainId(selector, pointer.resource, { ...deps, auth });
  if (deps.signal?.aborted) return interruptedBeforeStart(file, io);
  if (!brain.ok) return brain.exit;
  const brainUrl = cloudBrainBaseUrl(origin, brain.id);
  const token = accountToken(auth, pointer.resource);
  let first: string | undefined;
  try {
    first = await token();
  } catch (error) {
    return credentialRefusal(error, io);
  }
  if (first === undefined) {
    io.err(`error: ${CLOUD} did not provide an API credential. ${signInHint()}`);
    return EXIT.service;
  }
  const connection = {
    connectionType: agentConnectionType(deps.env ?? process.env, 'cli'),
  };
  const waitForBrain = async () =>
    brain.setup === undefined
      ? undefined
      : waitForUploadBrain(
          { connection, origin, token, headers },
          brain.id,
          brain.setup.first,
          file,
          deps,
        );
  if (importsDocument) {
    const client = {
      origin,
      token,
      headers,
      connection,
      fetch: deps.fetch,
      timeoutMs: IMPORT_TIMEOUT_MS,
    };
    return importMarkdown({
      api: createPublicApiClient({ ...client, validation: 'full' }),
      settingsApi: createPublicApiClient({ ...client, validation: 'except-outputs' }),
      brainId: brain.id,
      bytes: await readFile(path),
      name,
      explicitFolder: explicitMarkdownFolder,
      parent: values.parent,
      placement: placement?.data,
      summary: values.summary,
      json,
      io,
      signal: deps.signal,
      waitForBrain,
      file,
    });
  }
  const stopped = await waitForBrain();
  if (stopped !== undefined) return stopped;
  let limits: UploadLimits;
  try {
    limits = await advertisedUploadLimits(
      createPublicApiClient({
        origin,
        token,
        headers,
        connection,
        fetch: deps.fetch,
        timeoutMs: IMPORT_TIMEOUT_MS,
        validation: 'full',
      }),
      brain.id,
      stats.size,
      {
        ...(deps.signal === undefined ? {} : { signal: deps.signal }),
        ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }),
      },
    );
  } catch (error) {
    if (deps.signal?.aborted) return interruptedBeforeStart(file, io);
    if (classifyPublicApiError(error).kind === 'network') {
      io.err(`error: ${UNREACHABLE}`);
      return EXIT.service;
    }
    const reported = operationFailure(error, { effect: 'read' });
    io.err(`error: ${reported.message}`);
    return reported.exit;
  }
  const transfer = new AbortController();
  let credentialFailure: FederatedBrainError | undefined;
  const uploadsUrl = brainUploadsUrl(brainUrl, brain.id);
  const client = createUploadClient({
    connection: { connectionType: agentConnectionType(deps.env ?? process.env, 'cli') },
    fetch: deps.fetch,
    uploadsUrl: () => uploadsUrl,
    headers: async (): Promise<HeadersInit> => {
      let current: string | undefined;
      try {
        current = await token();
      } catch (error) {
        if (error instanceof FederatedBrainError) {
          credentialFailure ??= error;
          transfer.abort();
        }
        throw error;
      }
      return current === undefined ? headers : { ...headers, authorization: `Bearer ${current}` };
    },
  });

  const uploadPath = await realpath(path);
  if (isProtectedUploadSource(uploadPath)) return protectedFile();
  const handle = await open(uploadPath, 'r');
  let reserved: string | undefined;
  let storageWarnings: readonly string[] = [];
  let outcome: RunUploadOutcome;
  let landedEtag: string | undefined;
  try {
    const uploadHead = await readHead(handle);
    if (isProtectedUploadSource(uploadPath, uploadHead)) return protectedFile();
    const hashed = await hashUploadFile(handle, stats.size, limits);
    if (hashed === undefined) {
      io.err(
        `error: ${escapeNameForDisplay(file)} changed while it was read, so nothing was uploaded. Upload it again once it stops changing. [file-changed]`,
      );
      return EXIT.retry;
    }
    const { sha256, partSha256 } = hashed;
    const placed = {
      ...(values.folder === undefined ? {} : { folder: values.folder }),
      ...(placement === undefined ? {} : { placement: placement.data }),
    };
    const request = {
      target:
        values.replace === undefined || values['if-match'] === undefined
          ? {
              kind: 'new' as const,
              name,
              ...placed,
              ...(values.parent === undefined ? {} : { parentDocumentPath: values.parent }),
            }
          : { kind: 'replace' as const, assetId: values.replace, ifMatch: values['if-match'] },
      size: stats.size,
      contentType: cloudUploadContentType(await cloudAssetClassFor(name, uploadHead)),
      sha256,
    };
    const idempotencyKey = replacing
      ? randomUUID()
      : `cli-${await uploadIdempotencyKey(
          {
            name,
            sha256,
            ...placed,
            ...(values.parent === undefined ? {} : { parentDocName: values.parent }),
          },
          partSha256,
        )}`;
    outcome = await runUpload({
      client: replacing
        ? client
        : convergingClient(client, (result) => {
            if (result.kind === 'asset') landedEtag = result.storedEtag;
          }),
      source: {
        size: stats.size,
        readPart: async ({ start, end }: { readonly start: number; readonly end: number }) => {
          const bytes = new Uint8Array(end - start);
          const { bytesRead } = await handle.read(bytes, 0, bytes.byteLength, start);
          return bytesRead === bytes.byteLength ? bytes : bytes.slice(0, bytesRead);
        },
      },
      signal:
        deps.signal === undefined
          ? transfer.signal
          : AbortSignal.any([deps.signal, transfer.signal]),
      ...(deps.sleep === undefined ? {} : { sleep: deps.sleep }),
      onProgress: ({ partsSent, partCount, bytesSent, totalBytes }: UploadProgress) =>
        io.err(`sent part ${partsSent}/${partCount} (${bytesSent}/${totalBytes} bytes)`),
      onCreated: (created: UploadCreated) => {
        reserved = created.id;
        storageWarnings = (created.warnings ?? [])
          .filter((warning) => warning.code === 'storage_near_limit')
          .map((warning) => warning.detail);
      },
      request,
      idempotencyKey,
      channel: 'cli',
      agentHold: true,
      ...(partSha256 === undefined ? {} : { partSha256 }),
    });
  } catch (error) {
    if (!(await discardEarly(client, reserved))) io.err(`warning: ${UNCONFIRMED_DISCARD}`);
    throw error;
  } finally {
    await handle.close();
  }

  const shownFile = escapeNameForDisplay(file);
  const unread = (landedAt: string | undefined, interrupted: boolean): number => {
    const where = landedAt === undefined ? '' : ` at ${escapeNameForDisplay(landedAt)}`;
    const missing =
      landedAt === undefined ? 'its path or version tag (etag)' : 'its version tag (etag)';
    if (json || landedAt === undefined) {
      io.err(
        `error: ${CLOUD} stored ${shownFile}${where}, but did not return ${missing}. Run the upload again to read it; it lands on the same file.`,
      );
      return interrupted ? EXIT.cancelled : EXIT.service;
    }
    io.err(
      `warning: ${CLOUD} stored ${shownFile}${where}, but did not return its version tag (etag). Run the upload again to read it; it lands on the same file.`,
    );
    io.out(escapeNameForDisplay(landedAt));
    return interrupted ? EXIT.cancelled : EXIT.ok;
  };
  const gone = (interrupted: boolean): number => {
    io.err(
      `error: ${CLOUD} stored ${shownFile}, but it has since been moved to the trash or deleted, so there is no path to show. Someone may have removed it on purpose, so check before restoring it or uploading it again; an agent should do either only if the user asks.`,
    );
    return interrupted ? EXIT.cancelled : EXIT.service;
  };
  const landedFile = (
    asset: UploadAssetResult['asset'],
    etag: string | null,
    deduped: boolean,
    interrupted: boolean,
  ): number => {
    if (asset === null) return gone(interrupted);
    if (etag === null) return unread(asset.path, interrupted);
    io.out(printed({ kind: 'asset', asset, storedEtag: etag, deduped }, json));
    return interrupted ? EXIT.cancelled : EXIT.ok;
  };
  const landed = (result: UploadResult, interrupted: boolean): number => {
    if (result.kind === 'asset')
      return landedFile(result.asset, result.storedEtag, result.deduped, interrupted);
    if (result.document === null) return gone(interrupted);
    io.out(printed({ kind: 'document', document: result.document, deduped: result.deduped }, json));
    return interrupted ? EXIT.cancelled : EXIT.ok;
  };
  switch (outcome.kind) {
    case 'completed': {
      for (const detail of storageWarnings) io.err(`warning: ${detail}`);
      const { result } = outcome.completed;
      if (
        !replacing &&
        result.kind === 'asset' &&
        result.asset !== null &&
        isDocumentName(name) &&
        stats.size > DOCUMENT_OPEN_BYTE_LIMIT
      )
        io.err(readOnlyNote(result.asset.path, stats.size, 'too-large'));
      return landed(result, false);
    }
    case 'deduped': {
      const { asset } = outcome.deduped;
      io.err(alreadyHeld(asset.path));
      return landedFile(asset, landedEtag ?? asset.etag, true, false);
    }
    case 'existing-document': {
      const { document } = outcome.existing;
      io.err(alreadyHeld(document.path));
      io.out(printed({ kind: 'document', document, deduped: true }, json));
      return EXIT.ok;
    }
    case 'refused':
    case 'aborted': {
      const interrupted =
        outcome.kind === 'aborted' && credentialFailure === undefined && deps.signal?.aborted;
      const ended = await endEarly(client, outcome, deps.signal);
      if (ended.kind === 'landed') return landed(ended.landed.result, interrupted === true);
      if (ended.kind === 'landed-unread') return unread(ended.landed.path, interrupted === true);
      const failedCredential = credentialFailure;
      const exit =
        outcome.kind === 'refused'
          ? refusalExit(outcome, shownFile, name, io)
          : failedCredential === undefined
            ? undefined
            : credentialRefusal(failedCredential, io);
      const pending =
        ended.kind === 'unanswered'
          ? UNANSWERED_RESERVATION
          : ended.discarded
            ? undefined
            : UNCONFIRMED_DISCARD;
      if (exit !== undefined) {
        if (pending !== undefined) io.err(`warning: ${pending}`);
        return exit;
      }
      io.err(
        pending === undefined
          ? `error: The upload of ${shownFile} was interrupted, so it was discarded and nothing was added to the brain. [upload-interrupted]`
          : `error: The upload of ${shownFile} was interrupted, and ${pending} [upload-interrupted]`,
      );
      return EXIT.cancelled;
    }
    case 'digest-mismatch':
      io.err(`error: ${CLOUD} stored a damaged copy of ${shownFile}. Try uploading it again.`);
      return EXIT.failed;
  }
}

type PrintedUpload =
  | {
      readonly kind: 'asset';
      readonly asset: NonNullable<UploadAssetResult['asset']>;
      readonly storedEtag: string;
      readonly deduped: boolean;
    }
  | {
      readonly kind: 'document';
      readonly document: NonNullable<UploadDocumentResult['document']>;
      readonly deduped: boolean;
    };

function printed(upload: PrintedUpload, json: boolean): string {
  if (json) return JSON.stringify(upload);
  return escapeNameForDisplay(upload.kind === 'asset' ? upload.asset.path : upload.document.path);
}

function alreadyHeld(path: string): string {
  return `${escapeNameForDisplay(path)} already holds this file, so nothing was uploaded.`;
}

function parseUploadArgs(argv: readonly string[]) {
  return parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      brain: { type: 'string' },
      folder: { type: 'string' },
      parent: { type: 'string' },
      placement: { type: 'string' },
      name: { type: 'string' },
      summary: { type: 'string' },
      replace: { type: 'string' },
      'if-match': { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
}
