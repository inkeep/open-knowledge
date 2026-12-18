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
import { selectedCloudServer } from '@inkeep/openknowledge-core/brain-discovery';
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
  type ErrorName,
  isErrorName,
  onlyCloudBrain,
  operationRefusalProblemType,
  type PublicApiClient,
  type PublicApiClientOptions,
  type PublicApiErrorKind,
  type PublicApiOutputs,
  problemTypeName,
  publicApiChangeMayHaveApplied,
  publicApiRefusalSavedChanges,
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
  isRetryableUploadFailure,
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
  wasNotSent,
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
import { brainCliProduct, DEVICE_ADVICE } from '../brain/running-product.ts';
import { appSignInAdvice, cliLoginAdvice } from '../brain/sign-in-advice.ts';
import {
  convergingClient,
  discardEarly,
  endEarly,
  UNANSWERED_RESERVATION,
  UNCONFIRMED_DISCARD,
  watchingCompletion,
} from '../brain/upload-ending.ts';
import {
  BRAIN_ACTION_PERMISSION,
  nothingUploaded,
  numberedBeside,
  UPLOAD_LANDING_CODES,
  uploadFailureCode,
  uploadForbiddenMessage,
} from '../brain/upload-failure-code.ts';
import {
  advertisedUploadLimits,
  hashUploadFile,
  uploadIdempotencyKey,
} from '../brain/upload-part-digests.ts';
import { outputFormat } from '../output-format.ts';
import { createCliCloudAuth } from './cli-auth.ts';
import { classifyCloudCommandError } from './command-error.ts';

interface CloudCliIo {
  readonly out: (text: string) => void;
  readonly err: (text: string) => void;
}

interface UploadFailure {
  readonly code: ErrorName;
  readonly message: string;
  readonly exit: number;
  readonly detail?: Readonly<Record<string, unknown>>;
  readonly shown?: string;
  readonly text?: string;
}

type Fail = (failure: UploadFailure) => number;

function uploadFailureReporter(io: CloudCliIo, json: boolean): Fail {
  let reported = false;
  return ({ code, message, exit, detail, shown, text }) => {
    if (reported) return exit;
    reported = true;
    if (json) io.out(JSON.stringify({ error: { code, message, retryable: false, ...detail } }));
    else io.err(text ?? `error: ${message}${shown === undefined ? '' : ` [${shown}]`}`);
    return exit;
  };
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

const INTERRUPTED = 'upload-interrupted';
const INTERRUPTED_CODE = 'api-canceled';

function interruptedBeforeStart(file: string, fail: Fail): number {
  return fail({
    code: INTERRUPTED_CODE,
    shown: INTERRUPTED,
    message: `The upload of ${escapeNameForDisplay(file)} was interrupted before it started, so nothing was uploaded.`,
    exit: EXIT.cancelled,
  });
}

function credentialRefusal(error: unknown, fail: Fail): number {
  if (!(error instanceof FederatedBrainError)) throw error;
  const { code, message, ...detail } = error.detail;
  return fail({
    code,
    message,
    shown: code,
    detail,
    exit: errorCodeExit(code, error.detail.retryable) ?? EXIT.service,
  });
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
const CLOUD_UNREACHABLE: UploadFailure = {
  code: 'cloud-unavailable',
  message: UNREACHABLE,
  exit: EXIT.service,
  detail: { retryable: true },
};
const OLDER_CLOUD = `${CLOUD} runs an older version than this app, so it does not take uploads from it yet. Nothing was uploaded. Try again once ${CLOUD} is updated.`;

const usage = () =>
  [
    `Usage: ${brainCliProduct().cliCommandName} upload <file> [--brain <scope/name|brainId>] [options]`,
    '',
    'Upload any local file to a cloud brain and print its path. We recommend files of 100 MB or less. The per-file upload limit depends on the server your account uses. Markdown, code, config, text and diagram files that are valid UTF-8 and at most 512 KiB become editable documents. Larger files and invalid UTF-8 stay read-only as assets.',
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
    '  --json               print the imported document or asset metadata, or the upload result, instead of the path; print a failure as an error object',
    '  -h, --help           show this help',
  ].join('\n');

type Resolved =
  | {
      readonly ok: true;
      readonly id: string;
      readonly setup?: { readonly first: CloudBrain | undefined };
    }
  | { readonly ok: false; readonly exit: number };

type ReportingDeps = Omit<CloudUploadDeps, 'io'> & { readonly fail: Fail };

async function resolveBrainId(
  selector: string,
  resource: string,
  deps: ReportingDeps & { readonly auth: UploadAuth },
): Promise<Resolved> {
  const failed = (failure: UploadFailure): Resolved => ({ ok: false, exit: deps.fail(failure) });
  const unreachable = () => failed(CLOUD_UNREACHABLE);
  let token: Awaited<ReturnType<UploadAuth['token']>>;
  try {
    token = await deps.auth.token(resource);
  } catch (error) {
    return { ok: false, exit: credentialRefusal(error, deps.fail) };
  }
  if (!token || token.expiresAt <= Date.now() + TOKEN_SKEW_MS)
    return failed({
      code: 'cloud-sign-in-required',
      message: `${CLOUD} did not provide a credential to list brains. ${signInHint()}`,
      exit: EXIT.service,
    });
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
        return failed({
          code: 'api-unreadable',
          message: `${CLOUD} did not answer with the selected brain.`,
          exit: EXIT.service,
        });
      const read = BrainSchema.safeParse(answer);
      const brain = read.success && read.data.kind === 'cloud' ? read.data : undefined;
      return brain?.status === 'ready'
        ? { ok: true, id: selector }
        : { ok: true, id: selector, setup: { first: brain } };
    } catch (error) {
      if (deps.signal?.aborted) return { ok: false, exit: EXIT.cancelled };
      const refusal = classifyPublicApiError(error);
      if (refusal.source !== 'api' || refusal.code !== 'NOT_FOUND') {
        if (refusal.kind === 'network') return unreachable();
        return failed(operationFailure(error, { effect: 'read' }));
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
  if (listSignal.aborted) return failed(operationFailure(listSignal.reason, { effect: 'read' }));
  if (listed === undefined) return unreachable();
  const parsed = federatedBrainsOutputSchema.safeParse(listed.structuredContent);
  const brains = parsed.success ? parsed.data.brains : undefined;
  if (!brains) {
    const error = parsed.success ? parsed.data.error : undefined;
    if (error?.code === 'client-outdated')
      return failed({
        code: 'client-outdated',
        message: `${clientOutdatedGuidance().what} ${clientOutdatedGuidance().next}`,
        exit: EXIT.outdated,
      });
    if (error === undefined)
      return failed({
        code: 'brains-unavailable',
        message: `${CLOUD} could not list brains. Try again shortly.`,
        exit: EXIT.service,
        detail: { retryable: true },
      });
    const { code, message, ...detail } = error;
    return failed({
      code: isErrorName(code) ? code : 'brains-unavailable',
      message,
      detail,
      exit: errorCodeExit(code, error.retryable) ?? EXIT.service,
    });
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
    : failed({
        code: resolution.error.code,
        message: resolution.error.message,
        exit: EXIT.usage,
      });
}

async function defaultBrainId(
  resource: string,
  deps: ReportingDeps & { readonly auth: UploadAuth },
): Promise<Resolved> {
  const { resolveCloudBrain } = await import('../brain/routing.ts');
  const selected = await resolveCloudBrain({
    startupCwd: deps.cwd ?? process.cwd(),
    home: deps.home,
    env: deps.env,
    fetch: deps.fetch,
  });
  if (!selected.ok)
    return {
      ok: false,
      exit: deps.fail({
        code: selected.code,
        message: selected.message,
        shown: selected.code,
        detail: {
          ...(selected.retryable === undefined ? {} : { retryable: selected.retryable }),
          ...(selected.status === undefined ? {} : { status: selected.status }),
        },
        exit: brainErrorExitCode(selected.code, selected.retryable, selected.status),
      }),
    };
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
  deps: ReportingDeps,
): Promise<number | undefined> {
  const { fail } = deps;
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
          return fail({
            code: 'brain-creation-failed',
            message: `${CLOUD} could not create the brain, so nothing was uploaded.`,
            exit: EXIT.refused,
          });
        case 'suspended':
          return fail({
            code: 'brain-access-denied',
            message: `${CLOUD} has suspended this brain, so nothing was uploaded. Contact support@openknowledge.com to find out why.`,
            exit: EXIT.refused,
          });
        default:
          return fail({
            code: 'brain-unavailable',
            message: `${CLOUD} says this brain is unavailable, so nothing was uploaded.`,
            exit: EXIT.service,
          });
      }
    }
  } catch (error) {
    if (deps.signal?.aborted) return interruptedBeforeStart(file, fail);
    if (deadline.aborted) {
      const notReady = {
        code: 'brain-setting-up',
        exit: EXIT.retry,
        detail: { retryable: true },
      } as const;
      if (lastReadError === undefined)
        return fail({
          ...notReady,
          message: `${waiting === undefined ? 'Could not confirm that the brain is ready' : `${CLOUD} is still ${waiting} the brain`}, so nothing was uploaded. Run the upload again later.`,
        });
      const lastFailure =
        classifyPublicApiError(lastReadError).kind === 'network'
          ? `${CLOUD} could not be reached.`
          : operationFailure(lastReadError, { effect: 'read' }).message;
      return fail({
        ...notReady,
        message: `Could not confirm that the brain is ready, so nothing was uploaded; run the upload again later. ${lastFailure}`,
      });
    }
    if (error instanceof FederatedBrainError) return credentialRefusal(error, fail);
    if (classifyPublicApiError(error).kind === 'network') return fail(CLOUD_UNREACHABLE);
    return fail(operationFailure(error, { effect: 'read' }));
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

function refusalText(refusal: UploadRefusal, retryable = true): string | undefined {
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
      return retryable
        ? `Too many uploads are running in this brain, so ${file} was not uploaded. Wait a moment, then upload it again.`
        : undefined;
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

function problemMessage(problem: UploadProblem, name: string, retryable: boolean): string {
  if (problem.type === 'urn:openknowledge:error:invalid-request' && problem.field !== undefined)
    return `The upload request is malformed: \`${TARGET_FIELD_OPTIONS.get(problem.field) ?? problem.field}\` is missing or invalid.`;
  const figures = storageQuotaFigures(problem);
  if (figures !== undefined)
    return `This brain's storage limit is ${formatDecimalByteSize(figures.limitBytes)} and ${formatDecimalByteSize(figures.usedBytes)} is in use, so this ${formatDecimalByteSize(figures.requestedBytes)} file does not fit.`;
  const refusal = uploadRefusalOfProblem(name, problem);
  const text = refusal === undefined ? undefined : refusalText(refusal, retryable);
  return text ?? problem.title;
}

const PROBLEM_MEMBERS: ReadonlySet<string> = new Set([
  'type',
  'title',
  'status',
  'detail',
  'instance',
  'retryable',
]);

function problemFailure(
  problem: UploadProblem,
  message: string,
  exit: number,
  retryable: boolean,
): UploadFailure {
  const data = Object.fromEntries(
    Object.entries(problem).filter(([member]) => !PROBLEM_MEMBERS.has(member)),
  );
  return {
    code: problemTypeName(problem.type),
    message,
    shown: problem.type,
    exit,
    detail: {
      retryable,
      ...(Object.keys(data).length === 0 ? {} : { data }),
    },
  };
}

function refusalExit(
  outcome: Extract<RunUploadOutcome, { kind: 'refused' }>,
  file: string,
  name: string,
  fail: Fail,
): number {
  const failure = outcome.failure;
  const code = uploadFailureCode(failure);
  const retryable = isRetryableUploadFailure(failure);
  if (failure.kind === 'network') return fail(CLOUD_UNREACHABLE);
  if (failure.kind === 'unserved')
    return fail({ code, message: OLDER_CLOUD, exit: EXIT.service, detail: { retryable } });
  if (failure.kind === 'unexpected' && failure.clientOutdated !== undefined)
    return fail({
      code,
      message: `${clientOutdatedGuidance().what} ${clientOutdatedGuidance().next}`,
      exit: EXIT.outdated,
      detail: { retryable },
    });
  const rawExit =
    failure.kind === 'problem'
      ? exitForUploadProblem(failure.problem.type)
      : exitForStatus(failure.status);
  const exit =
    !retryable && rawExit === EXIT.retry
      ? failure.status >= 500
        ? EXIT.service
        : EXIT.refused
      : rawExit;
  if (failure.status === 401)
    return fail({
      code,
      message: `${cloudAuthGuidance().unauthorized.what} ${signInHint()}`,
      exit,
      detail: { retryable, status: failure.status },
    });
  if (failure.status === 403) {
    if (failure.kind === 'problem') {
      const refused = problemFailure(
        failure.problem,
        nothingUploaded(failure.problem),
        exit,
        retryable,
      );
      return fail({ ...refused, detail: { ...refused.detail, status: failure.status } });
    }
    return fail({
      code,
      message: uploadForbiddenMessage(),
      exit,
      detail: { retryable, status: failure.status },
    });
  }

  if (failure.kind === 'problem' && isChangedWhileSent(outcome))
    return fail(
      problemFailure(
        failure.problem,
        `${file} changed while it was sent, so it was not uploaded. Upload it again once it stops changing.`,
        EXIT.retry,
        true,
      ),
    );
  if (failure.kind === 'problem')
    return fail(
      problemFailure(
        failure.problem,
        isCapacityWaitExhausted(outcome)
          ? `${CLOUD} stayed busy for too long, so ${file} was not uploaded. Run the upload again later.`
          : failure.problem.type === BRAIN_ACTION_PERMISSION
            ? nothingUploaded(failure.problem)
            : problemMessage(failure.problem, name, retryable),
        exit,
        retryable,
      ),
    );
  return fail({
    code,
    message: `${CLOUD} answered HTTP ${failure.status}.`,
    exit,
    detail: { retryable, status: failure.status },
  });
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
  readonly fail: Fail;
  readonly signal: AbortSignal | undefined;
  readonly waitForBrain: () => Promise<number | undefined>;
  readonly file: string;
}

function importFailureExit(
  error: unknown,
  name: string,
  fail: Fail,
  effect: 'read' | 'create',
): number {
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
    const invalidRequest =
      data.reason === 'invalid_request' ||
      (failure.cause === undefined && failure.code === 'BAD_REQUEST');
    return fail({
      code,
      message,
      shown: code,
      exit: invalidRequest ? EXIT.usage : EXIT.refused,
      detail: {
        retryable: relayedApiRetryable(error, false),
        ...(failure.data === undefined ? {} : { data: failure.data }),
      },
    });
  }
  if (failure.source === 'api' && failure.kind === 'forbidden')
    return fail({
      code: 'brain-access-denied',
      message: uploadForbiddenMessage(),
      exit: EXIT.refused,
      ...(failure.status === undefined ? {} : { detail: { status: failure.status } }),
    });
  return fail(operationFailure(error, { effect }));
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

function savedFile(io: CloudCliIo, json: boolean, raw: Readonly<Record<string, unknown>>): number {
  io.out(json ? JSON.stringify(raw) : 'The file is saved. Update the CLI to see its details.');
  return EXIT.ok;
}

function importedShortfall(
  imported: ImportedFile,
  bytes: Uint8Array,
): DocumentBytesShortfall | undefined {
  if (imported.kind !== 'asset') return undefined;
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

function refuseMarkdownFolder(name: string, fail: Fail): number {
  return fail({
    code: 'invalid-arguments',
    message: `A brain cannot hold that folder, so ${escapeNameForDisplay(name)} was not uploaded. Pass another --folder.`,
    exit: EXIT.usage,
  });
}

async function importMarkdown(markdown: MarkdownImport): Promise<number> {
  const { api, io, fail, name, brainId } = markdown;
  const options = markdown.signal === undefined ? undefined : { signal: markdown.signal };
  const stopped = await markdown.waitForBrain();
  if (stopped !== undefined) return stopped;
  let answer: PublicApiOutputs['brains']['files']['import'];
  let requestedPath: string;
  let sentTo: string | undefined;
  try {
    const folder =
      markdown.explicitFolder ??
      (await resolveUploadPlacement(
        { parentPath: markdown.parent, placement: markdown.placement },
        () => brainAttachmentFolder(markdown.settingsApi, brainId, options),
      ));
    if (folder === undefined) return refuseMarkdownFolder(name, fail);
    requestedPath = folder === '' ? name : `${folder}/${name}`;
    markdown.signal?.throwIfAborted();
    sentTo = requestedPath;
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
    const failure = classifyPublicApiError(error);
    if (markdown.signal?.aborted) {
      if (sentTo === undefined || !publicApiChangeMayHaveApplied(failure))
        return interruptedBeforeStart(markdown.file, fail);
      if (failure.kind === 'aborted')
        return fail({
          code: UPLOAD_LANDING_CODES.unconfirmed,
          shown: INTERRUPTED,
          message: `The upload of ${escapeNameForDisplay(markdown.file)} was interrupted before ${CLOUD} answered. The change may already have been applied, so check for ${escapeNameForDisplay(sentTo)} in the brain before running the command again.`,
          exit: EXIT.failed,
          detail: { retryable: false },
        });
    }
    if (
      sentTo !== undefined &&
      !(failure.defined && publicApiRefusalSavedChanges(failure.data)) &&
      !(failure.kind === 'network' && wasNotSent(error)) &&
      publicApiChangeMayHaveApplied(failure)
    )
      return fail({
        code: UPLOAD_LANDING_CODES.unconfirmed,
        shown: UPLOAD_LANDING_CODES.unconfirmed,
        message: `${CLOUD} did not confirm whether it took ${escapeNameForDisplay(markdown.file)}, so it may already be in the brain at ${escapeNameForDisplay(sentTo)}, or, if a different page already held that name, at a numbered name beside it such as ${escapeNameForDisplay(numberedBeside(sentTo))}. Check those paths before uploading it again.`,
        exit: EXIT.failed,
        detail: { retryable: false },
      });
    return importFailureExit(error, name, fail, sentTo === undefined ? 'read' : 'create');
  }
  const { body: imported, status } = answer;
  if (imported.kind === 'unknown') return savedFile(io, markdown.json, imported.raw);
  if (status === 200) io.err(alreadyHeld(imported.path));
  const renamed = status === 201 && basename(imported.path) !== name;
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
  const device = selectedCloudServer(deps.env) === null;
  let parsed: ReturnType<typeof parseUploadArgs>;
  try {
    parsed = parseUploadArgs(argv, device);
  } catch (error) {
    const { message } = error as Error;
    if (asksForJson(argv)) return uploadFailureReporter(io, true)(invalidArguments(message));
    io.err(`error: ${message}`);
    io.err(usage());
    return EXIT.usage;
  }
  if (parsed.values.help) {
    io.out(usage());
    return EXIT.ok;
  }
  const json = outputFormat(parsed.values) === 'json';
  const fail = uploadFailureReporter(io, json);
  if (device)
    return fail({
      code: 'cloud-unavailable',
      message: DEVICE_ADVICE,
      text: DEVICE_ADVICE,
      exit: EXIT.service,
    });
  if (!json) return uploadParsed(parsed, json, fail, deps);
  try {
    return await uploadParsed(parsed, json, fail, deps);
  } catch (error) {
    return fail(thrownFailure(error));
  }
}

const failedWhileSending = new WeakSet<object>();

function thrownFailure(error: unknown): UploadFailure {
  const { code, message, exitCode } = classifyCloudCommandError(error, 'upload-failed');
  const sentPartly = typeof error === 'object' && error !== null && failedWhileSending.has(error);
  return {
    code,
    message,
    exit: exitCode,
    detail: {
      retryable: code === 'cloud-unavailable' || (code === 'upload-failed' && sentPartly),
    },
  };
}

const invalidArguments = (message: string): UploadFailure => ({
  code: 'invalid-arguments',
  message,
  exit: EXIT.usage,
});

async function uploadParsed(
  { values, positionals }: ReturnType<typeof parseUploadArgs>,
  json: boolean,
  fail: Fail,
  deps: CloudUploadDeps,
): Promise<number> {
  const { io } = deps;
  const [file] = positionals;
  const selector = values.brain ?? deps.brain;
  if (file === undefined || positionals.length > 1)
    return fail({
      ...invalidArguments('Pass exactly one file to upload.'),
      text: usage(),
    });
  if (deps.signal?.aborted) return interruptedBeforeStart(file, fail);
  const replacing = values.replace !== undefined;
  if (replacing !== (values['if-match'] !== undefined))
    return fail(
      invalidArguments(
        'Pass --replace and --if-match together: the file to overwrite and its etag.',
      ),
    );
  if (
    replacing &&
    (values.folder !== undefined || values.parent !== undefined || values.placement !== undefined)
  )
    return fail(
      invalidArguments(
        '--replace keeps the file where it is, so it takes no --folder, --parent or --placement.',
      ),
    );
  if (values.folder !== undefined && values.placement !== undefined)
    return fail(
      invalidArguments(
        '--folder names the folder the file goes in, so it takes no --placement. Pass one of --folder or --placement.',
      ),
    );
  if (
    values.parent !== undefined &&
    !NewUploadTargetSchema.shape.parentDocumentPath.safeParse(values.parent).success
  )
    return fail(
      invalidArguments(
        `--parent takes the full path of a page, ending in .md or .mdx, such as notes/plan.md, not ${values.parent}.`,
      ),
    );
  const placement =
    values.placement === undefined ? undefined : UploadPlacementSchema.safeParse(values.placement);
  if (placement !== undefined && !placement.success)
    return fail(
      invalidArguments(
        `--placement takes ${UploadPlacementSchema.options.join(' or ')}, not ${values.placement}.`,
      ),
    );
  const path = resolve(deps.cwd ?? '.', file);
  let missing = false;
  const stats = await stat(path).catch((error: unknown) => {
    missing = (error as { code?: unknown }).code === 'ENOENT';
    return undefined;
  });
  if (!stats?.isFile())
    return fail({
      ...invalidArguments(`${escapeNameForDisplay(file)} is not a file.`),
      ...(missing ? { code: 'file-not-found' } : {}),
    });
  const real = await realpath(path);
  const protectedFile = () =>
    fail({
      code: 'path-not-allowed',
      shown: 'path-not-allowed',
      message: `${escapeNameForDisplay(path)} is a protected file (keys, credentials and environment files are never uploaded), so nothing was uploaded. Credentials stay on your computer; if this file holds none, rename it and upload it again.`,
      exit: EXIT.refused,
    });
  if (isProtectedUploadSource(path) || isProtectedUploadSource(real)) return protectedFile();
  const name = values.name ?? basename(file);
  const head = await fileHead(path);
  if (isProtectedUploadSource(path, head) || isProtectedUploadSource(real, head))
    return protectedFile();

  const identity = publicAgentIdentityHeaders(deps.env ?? process.env);
  if (identity.kind === 'unrepresentable')
    return fail({
      code: 'agent-header-invalid',
      message: unrepresentableIdentityMessage(identity),
      exit: EXIT.usage,
    });
  const headers = {
    ...identity.headers,
    ...cloudAppVersionHeaders(),
  };
  const auth = deps.auth ?? (await signedInAuth(deps.home, deps.start));
  let pointer: Awaited<ReturnType<UploadAuth['pointer']>>;
  try {
    pointer = await auth.pointer();
  } catch (error) {
    return credentialRefusal(error, fail);
  }
  if (!pointer)
    return fail({
      code: 'cloud-sign-in-required',
      message: `This computer is not signed in to ${CLOUD}. ${signInHint()}`,
      exit: EXIT.service,
    });
  const importsDocument = !replacing && takesDocumentImport(name, stats.size);
  let explicitMarkdownFolder: string | undefined;
  if (importsDocument) {
    if (!isStorableAssetName(name)) {
      const refused = 'urn:openknowledge:error:asset-name-refused';
      return fail({
        code: problemTypeName(refused),
        shown: refused,
        message: `${refusalText(uploadRefusal({ cause: 'name', fileName: name, nameReason: 'invalid-name' }))}`,
        exit: exitForUploadProblem(refused),
      });
    }
    if (values.folder !== undefined) {
      explicitMarkdownFolder = await resolveUploadPlacement({ folder: values.folder }, undefined);
      if (explicitMarkdownFolder === undefined) return refuseMarkdownFolder(name, fail);
    }
  }
  const unlessInterrupted: Fail = (failure) =>
    deps.signal?.aborted ? EXIT.cancelled : fail(failure);
  const origin = new URL(pointer.resource).origin;
  const brain =
    selector === undefined
      ? await defaultBrainId(pointer.resource, { ...deps, auth, fail: unlessInterrupted })
      : await resolveBrainId(selector, pointer.resource, {
          ...deps,
          auth,
          fail: unlessInterrupted,
        });
  if (deps.signal?.aborted) return interruptedBeforeStart(file, fail);
  if (!brain.ok) return brain.exit;
  const brainUrl = cloudBrainBaseUrl(origin, brain.id);
  const token = accountToken(auth, pointer.resource);
  let first: string | undefined;
  try {
    first = await token();
  } catch (error) {
    return credentialRefusal(error, fail);
  }
  if (first === undefined)
    return fail({
      code: 'cloud-sign-in-required',
      message: `${CLOUD} did not provide an API credential. ${signInHint()}`,
      exit: EXIT.service,
    });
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
          { ...deps, fail },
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
      fail,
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
    if (deps.signal?.aborted) return interruptedBeforeStart(file, fail);
    if (classifyPublicApiError(error).kind === 'network') return fail(CLOUD_UNREACHABLE);
    return fail(operationFailure(error, { effect: 'read' }));
  }
  const transfer = new AbortController();
  let credentialFailure: FederatedBrainError | undefined;
  const uploadsUrl = brainUploadsUrl(brainUrl, brain.id);
  const sentClient = createUploadClient({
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
  const { client, completionMayHaveCommitted } = watchingCompletion(sentClient);

  const uploadPath = await realpath(path);
  if (isProtectedUploadSource(uploadPath)) return protectedFile();
  const handle = await open(uploadPath, 'r');
  let reserved: string | undefined;
  let reservedAt: string | undefined;
  let storageWarnings: readonly string[] = [];
  let outcome: RunUploadOutcome;
  let landedEtag: string | undefined;
  try {
    const uploadHead = await readHead(handle);
    if (isProtectedUploadSource(uploadPath, uploadHead)) return protectedFile();
    const hashed = await hashUploadFile(handle, stats.size, limits);
    if (hashed === undefined)
      return fail({
        code: 'file-changed',
        shown: 'file-changed',
        message: `${escapeNameForDisplay(file)} changed while it was read, so nothing was uploaded. Upload it again once it stops changing.`,
        exit: EXIT.retry,
        detail: { retryable: true },
      });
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
            ...(values.parent === undefined ? {} : { parentPath: values.parent }),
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
          const { bytesRead } = await handle
            .read(bytes, 0, bytes.byteLength, start)
            .catch((error: unknown) => {
              if (typeof error === 'object' && error !== null) failedWhileSending.add(error);
              throw error;
            });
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
        reservedAt = created.path;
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
  const unread = (landedAt: string | undefined): number => {
    if (landedAt === undefined)
      return fail({
        code: UPLOAD_LANDING_CODES.unread,
        message: `${CLOUD} stored ${shownFile}, but did not return its path or version tag (etag). It is saved, so it does not need uploading again; look for it at ${escapeNameForDisplay(reservedAt ?? name)}, where it was reserved.`,
        exit: EXIT.failed,
        detail: { retryable: false },
      });
    const stored = `${CLOUD} stored ${shownFile} at ${escapeNameForDisplay(landedAt)}, but did not return its version tag (etag).`;
    if (json)
      return fail({
        code: UPLOAD_LANDING_CODES.unread,
        message: `${stored} It is saved, so it does not need uploading again.`,
        exit: EXIT.failed,
        detail: { retryable: false },
      });
    io.err(`warning: ${stored}`);
    io.out(escapeNameForDisplay(landedAt));
    return EXIT.ok;
  };
  const gone = (): number =>
    fail({
      code: UPLOAD_LANDING_CODES.gone,
      message: `${CLOUD} stored ${shownFile}, but it has since been moved to the trash or deleted, so there is no path to show. Someone may have removed it on purpose, so check before restoring it or uploading it again; an agent should do either only if the user asks.`,
      exit: EXIT.service,
    });
  const landedFile = (
    asset: UploadAssetResult['asset'],
    etag: string | null,
    deduped: boolean,
  ): number => {
    if (asset === null) return gone();
    if (etag === null) return unread(asset.path);
    io.out(printed({ kind: 'asset', asset, storedEtag: etag, deduped }, json));
    return EXIT.ok;
  };
  const landed = (result: UploadResult): number => {
    if (result.kind === 'unknown') return savedFile(io, json, result.raw);
    if (result.kind === 'asset') return landedFile(result.asset, result.storedEtag, result.deduped);
    if (result.document === null) return gone();
    io.out(printed({ kind: 'document', document: result.document, deduped: result.deduped }, json));
    return EXIT.ok;
  };
  switch (outcome.kind) {
    case 'unknown':
      return savedFile(io, json, outcome.raw);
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
      return landed(result);
    }
    case 'deduped': {
      const { asset } = outcome.deduped;
      io.err(alreadyHeld(asset.path));
      return landedFile(asset, landedEtag ?? asset.etag, true);
    }
    case 'existing-document': {
      const { document } = outcome.existing;
      io.err(alreadyHeld(document.path));
      io.out(printed({ kind: 'document', document, deduped: true }, json));
      return EXIT.ok;
    }
    case 'refused':
    case 'aborted': {
      const ended = await endEarly(client, outcome, deps.signal);
      if (ended.kind === 'landed') return landed(ended.landed.result);
      if (ended.kind === 'landed-unread') return unread(ended.landed.path);
      if (ended.kind === 'ended' && !ended.discarded && completionMayHaveCommitted())
        return fail({
          code: UPLOAD_LANDING_CODES.unconfirmed,
          shown: UPLOAD_LANDING_CODES.unconfirmed,
          message: `${CLOUD} did not confirm whether it stored ${shownFile}, so it may already be in the brain at ${escapeNameForDisplay(reservedAt ?? name)}. Check the brain before uploading it again.`,
          exit: EXIT.failed,
          detail: { retryable: false },
        });
      const failedCredential = credentialFailure;
      const exit =
        outcome.kind === 'refused'
          ? refusalExit(outcome, shownFile, name, fail)
          : failedCredential === undefined
            ? undefined
            : credentialRefusal(failedCredential, fail);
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
      return fail({
        code: INTERRUPTED_CODE,
        shown: INTERRUPTED,
        message:
          pending === undefined
            ? `The upload of ${shownFile} was interrupted, so it was discarded and nothing was added to the brain.`
            : `The upload of ${shownFile} was interrupted, and ${pending}`,
        exit: EXIT.cancelled,
      });
    }
    case 'digest-mismatch':
      return fail({
        code: 'upload-failed',
        message: `${CLOUD} stored a damaged copy of ${shownFile}. Try uploading it again.`,
        exit: EXIT.failed,
      });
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

const UPLOAD_OPTIONS = {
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
} as const;

function parseUploadArgs(argv: readonly string[], device: boolean) {
  return parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: device ? { ...UPLOAD_OPTIONS, format: { type: 'string' as const } } : UPLOAD_OPTIONS,
  });
}

function asksForJson(argv: readonly string[]): boolean {
  const end = argv.indexOf('--');
  return (end === -1 ? argv : argv.slice(0, end)).some(
    (arg) => arg === '--json' || arg.startsWith('--json='),
  );
}
