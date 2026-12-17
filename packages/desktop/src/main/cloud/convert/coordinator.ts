import { currentCloudBrainUrl, parseCloudBrainUrl } from '@inkeep/openknowledge-core';
import {
  CLOUD_IMPORT_MAX_CONCURRENT_UPLOADS,
  CLOUD_IMPORT_SHARED_UPLOAD_MAX_BYTES,
  CLOUD_UPLOAD_SLOT_HOLD_SECONDS,
} from '@inkeep/openknowledge-core/asset-constants';
import { LOCAL_BRAIN_OPEN_ERROR_CODES } from '@inkeep/openknowledge-core/brain-discovery';
import { describeCloudError } from '@inkeep/openknowledge-core/cloud-auth';
import {
  CLOUD_RELEASE_PATH,
  type CloudReleaseUnreadReason,
  parseCloudMigrationFingerprint,
  parseCloudReleaseUploadMaxSize,
} from '@inkeep/openknowledge-core/cloud-constants';
import { ownerProduct } from '@inkeep/openknowledge-core/constants/product';
import { CLOUD_INTAKE_MAX_ASSET_BYTES } from '@inkeep/openknowledge-core/constants/upload';
import type {
  CloudConvertAliasPreviewInput,
  CloudConvertAliasPreviewResult,
  CloudConvertBlocker,
  CloudConvertCategory,
  CloudConvertOtherApp,
  CloudConvertPreview,
  CloudConvertProblem,
  CloudConvertReleaseResult,
  CloudConvertStartInput,
  CloudConvertStartResult,
  CloudConvertStatus,
  CloudConvertWaiting,
  CloudFolderBindResult,
  CloudFolderBranchProposal,
  CloudFolderBranchSelection,
  CloudOpenResult,
} from '@inkeep/openknowledge-core/desktop-bridge';
import {
  cloudConvertWaitingFileCount,
  cloudFolderLinked,
  isCloudFolderPolicyRootFailureReason,
  mergeCloudConvertWaiting,
} from '@inkeep/openknowledge-core/desktop-bridge';
import type { DeviceBrainId } from '@inkeep/openknowledge-core/names';
import {
  BrainAudienceSchema,
  classifyPublicApiError,
  createPublicApiClient,
  isAccountDeactivatedRefusal,
  onlyCloudBrain,
  retryAfterMs,
} from '@inkeep/openknowledge-core/public-api';
import { AliasSchema } from '@inkeep/openknowledge-core/public-api-alias';
import type { OtherInstallSync } from '@inkeep/openknowledge-core/server';
import type { BrainLockHold } from '@inkeep/openknowledge-daemon';
import { parseBranchSelections } from '@inkeep/openknowledge-daemon/bindings';
import { mapWithConcurrency } from '@inkeep/openknowledge-daemon/concurrency';
import {
  BRAIN_POLICY_ROOT_FAILURE_MESSAGES,
  type RetireOutcome,
} from '@inkeep/openknowledge-server';
import { migrations } from '@inkeep/openknowledge-sqlite-storage/db/migrations.generated';
import type { IpcMainInvokeEvent } from 'electron';
import type {
  ConvertBrainRef,
  ConvertExportSummary,
  ConvertHostRequest,
  ConvertHostResults,
  ConvertInventory,
  ConvertReceipt,
} from '../../../shared/convert-host-protocol.ts';
import type { CloudConvertController } from '../ipc.ts';
import {
  accountRequest,
  type ConvertAccountApi,
  ConvertAccountRequestError,
  ConvertCreateError,
  type ConvertFetch,
  ConvertPlanLimitError,
  createConvertAccountApi,
  createImportBrain,
  previewConvertAlias,
  readConvertAccount,
  removeImportBrain,
  storageLimitRefusal,
} from './account.ts';
import {
  type ConvertAttemptEvent,
  type ConvertAttemptState,
  convertOutcome,
  convertStage,
  convertStopAllowed,
  convertStopRequested,
  describeConvertAttempt,
  inheritedLocalHold,
  isConvertAttemptActive,
  keptHandoff,
  startConvertAttempt,
  transitionConvertAttempt,
} from './attempt-state.ts';
import { ConvertProblemError, ConvertStoppedError } from './errors.ts';
import {
  type CloudImportClient,
  CloudImportHttpError,
  createCloudImportClient,
} from './import-client.ts';
import { awaitingClear, type ConversionJournal, type ConversionJournalEntry } from './journal.ts';
import {
  type ConvertDestinationRequest,
  type ConvertLeftover,
  claimConvertLeftover,
  keepsAlias,
  NO_LEFTOVER,
} from './leftover-state.ts';
import { firstCrossedStorageLimit, type WorkspaceStorageRoom } from './storage-preflight.ts';

const BRAIN_NAME_MAX = 120;
const TOKEN_RENEW_LEAD_MS = 60_000;
const RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000] as const;
const CLOUD_RELEASE_READ_TIMEOUT_MS = 10_000;

export interface ConvertWindowBrain {
  readonly brainId: DeviceBrainId;
  readonly windowId: number;
  readonly projectPath: string;
  readonly lockDir: string;
  readonly project: ConvertBrainRef;
}

export interface ConvertBearer {
  readonly accessToken: string;
  readonly expiresAt: number;
}

interface ConvertApiBearer extends ConvertBearer {
  readonly issuer: string;
}

export interface ConvertHostClient {
  request<K extends ConvertHostRequest['kind']>(
    request: Extract<ConvertHostRequest, { kind: K }>,
    onProgress?: (done: number, total: number) => void,
  ): Promise<ConvertHostResults[K]>;
  dispose(): void;
}

interface ConvertLogger {
  info(payload: Record<string, unknown>, message: string): void;
  warn(payload: Record<string, unknown>, message: string): void;
}

export interface CloudConvertCoordinatorDeps {
  readonly logger: ConvertLogger;
  readonly holdLocalBrain: (window: ConvertWindowBrain) => Promise<BrainLockHold>;
  readonly windowProject: (webContentsId: number) => ConvertWindowBrain | null;
  readonly shownBrainPath: (webContentsId: number) => string | null;
  readonly cloudOrigin: () => string | undefined;
  readonly apiToken: (origin: string, interactive: boolean) => Promise<ConvertApiBearer | null>;
  readonly apiTokenForProject: (brainUrl: string) => Promise<ConvertBearer>;
  readonly fetch: ConvertFetch;
  readonly host: () => ConvertHostClient;
  readonly retire: (lockDir: string) => Promise<RetireOutcome>;
  readonly boundFolders: () => readonly string[];
  readonly otherAppSyncing: (
    folder: string,
  ) => Pick<OtherInstallSync, 'channel' | 'folder' | 'projectUrl'> | undefined;
  readonly realpath: (path: string) => string;
  readonly showRecoveredBrain: (brain: RecoveredBrain) => Promise<void>;
  readonly openCloudBrain: (
    brainUrl: string,
    movingWebContentsId: number,
  ) => Promise<CloudOpenResult>;
  readonly bindingTarget: (
    brainUrl: string,
    folder: string,
  ) => Promise<{
    readonly stateDir: string;
    readonly workspaceId: string;
    readonly folder: string;
  }>;
  readonly bindPrepared: (input: {
    readonly projectUrl: string;
    readonly projectName: string;
    readonly folder: string;
    readonly projectDir: string;
    readonly attemptId: string;
    readonly branches?: readonly CloudFolderBranchSelection[];
  }) => Promise<CloudFolderBindResult>;
  readonly branchProposal?: (folder: string) => Promise<CloudFolderBranchProposal | null>;
  readonly closeWindow: (webContentsId: number) => Promise<void>;
  readonly reopenLocalBrain: (
    source: ConvertWindowBrain,
    recipient: 'origin' | 'folder',
  ) => Promise<void>;
  readonly forgetLocalRecent: (brainPath: string) => void;
  readonly journal: ConversionJournal;
  readonly readBytes: (path: string) => Promise<Uint8Array>;
  readonly readText: (path: string) => Promise<string>;
  readonly makeTempDir: () => Promise<string>;
  readonly removeDir: (path: string) => Promise<void>;
  readonly pathExists: (path: string) => boolean;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
  readonly randomUUID: () => string;
}

interface Attempt extends ConvertWindowBrain {
  readonly id: string;
  localAvailable: boolean;
  readonly input: CloudConvertStartInput;
  readonly description: string;
  readonly origin: string;
  readonly abort: AbortController;
  state: ConvertAttemptState;
  progress: { done: number; total: number } | null;
  projectUrl: string | null;
  projectId: string | null;
  createIdempotencyKey: string | null;
  account: (ConvertAccountApi & { readonly userId: string }) | null;
  importApiBearer: ConvertBearer | null;
  outDir: string | null;
  localWindow: 'open' | 'closed';
  cloudWindow: 'unopened' | 'opened';
  assetIds: Map<string, string>;
  folderLinked: boolean;
  waiting: CloudConvertWaiting;
  readonly maxFileBytes: number;
}

const ENDING_EVENTS: ReadonlySet<ConvertAttemptEvent['kind']> = new Set([
  'handed-off',
  'went-wrong',
  'cleaned-up',
]);

type CloudReleaseRead =
  | {
      readonly kind: 'read';
      readonly migrationHashes: readonly string[];
      readonly uploadMaxSize: number | null;
    }
  | {
      readonly kind: 'unread';
      readonly reason: CloudReleaseUnreadReason | 'no-fingerprint';
      readonly err: string | null;
    };

function cloudIsAhead(cloudHashes: readonly string[]): boolean {
  return (
    cloudHashes.length > migrations.length &&
    migrations.every(({ hash }, index) => hash === cloudHashes[index])
  );
}

function waitingCounts(
  waiting: CloudConvertWaiting,
): { readonly cause: string; readonly count: number }[] {
  return waiting.map((group) => ({ cause: group.cause, count: group.paths.length }));
}

function gitOperationInProgress(branches: CloudFolderBranchProposal | null): boolean {
  return (
    branches?.blockers.some(
      (blocker) => blocker.kind === 'unverified' && blocker.cause === 'operation-in-progress',
    ) ?? false
  );
}

function isRunning(attempt: Attempt | null): boolean {
  return attempt !== null && isConvertAttemptActive(attempt.state);
}

function destinationOf(attempt: Attempt, userId: string): ConvertDestinationRequest {
  return {
    userId,
    localBrainId: attempt.brainId,
    projectPath: attempt.projectPath,
    origin: attempt.origin,
    workspaceId: attempt.input.workspaceId,
    name: attempt.input.name.trim(),
    description: attempt.description,
    alias: attempt.input.alias,
    audience: attempt.input.audience,
  };
}

function errorName(err: unknown): string {
  return typeof err === 'object' && err !== null && typeof (err as Error).name === 'string'
    ? (err as Error).name
    : '';
}

function errorCode(err: unknown): string | null {
  if (typeof err !== 'object' || err === null) return null;
  const code = (err as { code?: unknown }).code;
  return typeof code === 'string' ? code : null;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function httpStatusOf(err: unknown): number | null {
  if (typeof err !== 'object' || err === null) return null;
  const status = (err as { status?: unknown }).status;
  return typeof status === 'number' ? status : null;
}

function isCloudUnavailable(err: unknown): boolean {
  if (err instanceof ConvertAccountRequestError) return err.cloudUnavailable;
  const status = httpStatusOf(err);
  return status !== null && (status >= 500 || status === 429);
}

const IMPORT_REFUSAL_PROBLEMS: ReadonlyMap<string, CloudConvertProblem> = new Map([
  ['BRAIN_ACTION_SUPERSEDED', 'brain-action-superseded'],
  ['BRAIN_ACTION_STALE', 'brain-action-stale'],
  ['INSUFFICIENT_ROLE', 'brain-action-permission'],
  ['DOCUMENT_SHARE_ONLY', 'brain-action-permission'],
  ['WORKSPACE_READ_ONLY', 'workspace-read-only'],
  ['IMPORT_RECEIPT_MISMATCH', 'receipt-mismatch'],
  ['STORAGE_LIMIT_REACHED', 'plan-limit'],
  ['IMPORT_VERSION_INCOMPATIBLE', 'schema-mismatch'],
]);

function isTransient(err: unknown): boolean {
  if (err instanceof CloudImportHttpError) return err.retryAfterMs !== undefined;
  if (err instanceof ConvertAccountRequestError) return err.transient;
  const status = httpStatusOf(err);
  if (status !== null) return status >= 500 || status === 429;
  if (err instanceof TypeError) return true;
  const code = errorCode(err);
  return code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'UND_ERR_SOCKET';
}

function isRateLimited(
  err: unknown,
): err is CloudImportHttpError & { readonly code: 'TOO_MANY_REQUESTS' } {
  return err instanceof CloudImportHttpError && err.code === 'TOO_MANY_REQUESTS';
}

function isRetryableRename(err: unknown): boolean {
  if (isTransient(err)) return true;
  if (!(err instanceof ConvertAccountRequestError)) return false;
  const failure = classifyPublicApiError(err.cause);
  if (!failure.defined) return false;
  return (
    failure.cause === 'CONCURRENT_OPERATION' ||
    (failure.code === 'CONFLICT' && failure.data === undefined)
  );
}

export function classifyConvertError(err: unknown): {
  readonly problem: CloudConvertProblem;
  readonly message: string;
} {
  if (err instanceof ConvertPlanLimitError) return { problem: 'plan-limit', message: err.message };
  if (err instanceof ConvertProblemError) return { problem: err.problem, message: err.message };
  if (err instanceof ConvertCreateError)
    return {
      problem:
        err.reason === 'conflict'
          ? 'create-conflict'
          : err.reason === 'forbidden'
            ? 'permission-denied'
            : 'unexpected',
      message: err.message,
    };
  if (err instanceof CloudImportHttpError) {
    const problem = err.code === null ? undefined : IMPORT_REFUSAL_PROBLEMS.get(err.code);
    if (problem !== undefined) return { problem, message: err.message };
    if (err.status === 401) return { problem: 'sign-in-required', message: err.message };
    if (err.status === 403) return { problem: 'permission-denied', message: err.message };
    if (isCloudUnavailable(err)) return { problem: 'cloud-unavailable', message: err.message };
    return { problem: 'unexpected', message: err.message };
  }
  const name = errorName(err);
  const code = errorCode(err);
  if (code === 'sign-in-required')
    return { problem: 'sign-in-required', message: errorMessage(err) };
  if (code === 'source-schema-newer' || code === 'source-schema-older')
    return { problem: 'schema-mismatch', message: errorMessage(err) };
  if (
    name === 'FolderLockedError' ||
    code === LOCAL_BRAIN_OPEN_ERROR_CODES.converted ||
    code === 'project-converted' ||
    code === 'folder-locked'
  )
    return { problem: 'local-busy', message: errorMessage(err) };
  const status = httpStatusOf(err);
  if (status === 401) return { problem: 'sign-in-required', message: errorMessage(err) };
  if (status === 403) return { problem: 'permission-denied', message: errorMessage(err) };
  if (isCloudUnavailable(err)) return { problem: 'cloud-unavailable', message: errorMessage(err) };
  if (isTransient(err)) return { problem: 'network', message: errorMessage(err) };
  return { problem: 'unexpected', message: errorMessage(err) };
}

export function compareConvertReceipts(
  expected: ConvertReceipt,
  actual: ConvertReceipt,
): readonly string[] {
  if (expected.digest === actual.digest) return [];
  const differences: string[] = [];
  for (const [key, value] of Object.entries(expected.counts))
    if (actual.counts[key] !== value)
      differences.push(`${key}: expected ${value}, got ${actual.counts[key] ?? 0}`);
  const actualDocs = new Map(actual.documents.map((doc) => [doc.documentId, doc.digest]));
  for (const doc of expected.documents) {
    const digest = actualDocs.get(doc.documentId);
    if (digest === undefined) differences.push(`document ${doc.documentId} is missing`);
    else if (digest !== doc.digest) differences.push(`document ${doc.documentId} differs`);
  }
  if (differences.length === 0) differences.push('catalog, comments or folders differ');
  return differences;
}

function moves(inventory: ConvertInventory): CloudConvertCategory[] {
  const settings = Object.keys(inventory.settings).length;
  return [
    { key: 'documents', count: inventory.counts.documents },
    { key: 'read-only-pages', ...inventory.readOnlyPages },
    { key: 'attachments', count: inventory.counts.attachments },
    { key: 'comments', count: inventory.counts.comments },
    { key: 'history', count: inventory.counts.historyEntries },
    { key: 'settings', count: settings },
  ];
}

export interface CloudConvertCoordinator extends CloudConvertController {
  movingLocalBrain(brainId: DeviceBrainId): boolean;
  recover(): Promise<void>;
  windowClosed(webContentsId: number): void;
  dispose(): void;
}

function otherApp({
  channel,
  projectUrl,
}: Pick<OtherInstallSync, 'channel' | 'projectUrl'>): CloudConvertOtherApp {
  const product = ownerProduct(channel);
  const stopCommand = `${product.cliCommandName} folder-sync off --brain ${projectUrl}`;
  return channel === 'stable'
    ? {
        kind: 'command-line-tool',
        command: product.cliCommandName,
        brainUrl: projectUrl,
        stopCommand,
      }
    : { kind: 'app', name: product.productName, brainUrl: projectUrl, stopCommand };
}

type RecoveredBrain = Pick<ConversionJournalEntry, 'projectUrl' | 'projectName'>;

type CloudBrainRecovery =
  | { readonly kind: 'pending' }
  | { readonly kind: 'settled' }
  | { readonly kind: 'offer'; readonly brain: RecoveredBrain };

export function createCloudConvertCoordinator(
  deps: CloudConvertCoordinatorDeps,
): CloudConvertCoordinator {
  let current: Attempt | null = null;
  const dismissing = new Set<Attempt>();
  const interruptedAttempts = new Set<string>();
  const restoredMoves = new Map<string, Promise<void> | 'awaiting-access'>();
  let noticeTurn: Promise<void> = Promise.resolve();
  let restoringFolders = new Map<string, Promise<void>>();
  let disposed = false;
  let leftover: ConvertLeftover<ConvertAccountApi> = NO_LEFTOVER;

  function snapshot(attempt: Attempt): CloudConvertStatus {
    const outcome = convertOutcome(attempt.state);
    return {
      attemptId: attempt.id,
      stage: convertStage(attempt.state),
      progress: attempt.progress === null ? null : { ...attempt.progress },
      problem: outcome === null ? null : outcome.problem,
      planLimit: outcome === null || outcome.planLimit === null ? null : { ...outcome.planLimit },
      message: outcome === null ? null : outcome.message,
      projectUrl: attempt.projectUrl,
      canStop: convertStopAllowed(attempt.state),
      canResume: keptHandoff(attempt.state) !== null,
      waiting: attempt.waiting,
    };
  }

  function send(attempt: Attempt, event: ConvertAttemptEvent): void {
    const from = attempt.state;
    const to = transitionConvertAttempt(from, event);
    if (to === from) {
      if (ENDING_EVENTS.has(event.kind))
        deps.logger.warn(
          { attemptId: attempt.id, trigger: event.kind, state: describeConvertAttempt(from) },
          'cloud.convert.transition-refused',
        );
      return;
    }
    attempt.state = to;
    deps.logger.info(
      {
        attemptId: attempt.id,
        trigger: event.kind,
        from: describeConvertAttempt(from),
        to: describeConvertAttempt(to),
        local: to.holds.local,
        cloud: to.holds.cloud,
      },
      'cloud.convert.transition',
    );
    const stage = convertStage(to);
    if (stage === convertStage(from)) return;
    attempt.progress = null;
    deps.logger.info({ attemptId: attempt.id, stage }, 'cloud.convert.stage');
  }

  function checkStop(attempt: Attempt): void {
    if (convertStopRequested(attempt.state) || disposed)
      throw new ConvertStoppedError('Setup was stopped');
  }

  function sleepUnlessStopped(attempt: Attempt, ms: number): Promise<void> {
    const { signal } = attempt.abort;
    if (signal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const onAbort = () => resolve();
      signal.addEventListener('abort', onAbort, { once: true });
      void deps.sleep(ms).then(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      });
    });
  }

  async function withRetry<T>(
    attempt: Attempt,
    task: () => Promise<T>,
    retryable: (err: unknown) => boolean = isTransient,
  ): Promise<T> {
    for (let index = 0; ; index++) {
      try {
        return await task();
      } catch (err) {
        const delay = RETRY_DELAYS_MS[index];
        if (delay === undefined || !retryable(err) || convertStopRequested(attempt.state))
          throw err;
        const retryAfter =
          err instanceof ConvertAccountRequestError
            ? retryAfterMs(err.retryAfter, deps.now())
            : err instanceof CloudImportHttpError
              ? err.retryAfterMs
              : undefined;
        deps.logger.warn(
          { attemptId: attempt.id, retry: index + 1, err: errorMessage(err) },
          'cloud.convert.retry',
        );
        await sleepUnlessStopped(attempt, Math.max(delay, retryAfter ?? 0));
        checkStop(attempt);
      }
    }
  }

  async function withRateLimitWait(
    attempt: Attempt,
    sha256: string,
    task: () => Promise<void>,
    abandoned: () => boolean,
  ): Promise<'sent' | 'abandoned'> {
    let waitingSince: number | undefined;
    for (let refusals = 0; ; refusals++) {
      try {
        return await withRetry(
          attempt,
          async (): Promise<'sent' | 'abandoned'> => {
            if (abandoned()) return 'abandoned';
            await task();
            return 'sent';
          },
          (err) => !abandoned() && !isRateLimited(err) && isTransient(err),
        );
      } catch (err) {
        if (convertStopRequested(attempt.state)) throw err;
        if (abandoned()) {
          deps.logger.warn(
            { attemptId: attempt.id, sha256, err: errorMessage(err) },
            'cloud.convert.attachment-upload-also-failed',
          );
          return 'abandoned';
        }
        if (!isRateLimited(err)) throw err;
        waitingSince ??= deps.now();
        const waitedMs = deps.now() - waitingSince;
        if (waitedMs >= CLOUD_UPLOAD_SLOT_HOLD_SECONDS * 1000) throw err;
        deps.logger.warn(
          {
            attemptId: attempt.id,
            sha256,
            refusals: refusals + 1,
            waitedMs,
            err: errorMessage(err),
          },
          'cloud.convert.attachment-awaits-capacity',
        );
        await sleepUnlessStopped(
          attempt,
          Math.max(
            RETRY_DELAYS_MS[Math.min(refusals, RETRY_DELAYS_MS.length - 1)],
            err.retryAfterMs ?? 0,
          ),
        );
        checkStop(attempt);
      }
    }
  }

  async function freshApiToken(origin: string): Promise<ConvertApiBearer> {
    const token = await deps.apiToken(origin, false);
    if (token === null)
      throw new ConvertProblemError('sign-in-required', 'Sign in to OpenKnowledge Cloud again.');
    return token;
  }

  function accountApi(origin: string): ConvertAccountApi {
    return createConvertAccountApi({
      apiOrigin: origin,
      token: async () => (await freshApiToken(origin)).accessToken,
      fetch: deps.fetch,
    });
  }

  async function apiTokenForBrain(attempt: Attempt): Promise<string> {
    const brainUrl = attempt.projectUrl;
    if (brainUrl === null) throw new Error('The cloud brain is not created yet');
    const cached = attempt.importApiBearer;
    if (cached && cached.expiresAt - TOKEN_RENEW_LEAD_MS > deps.now()) return cached.accessToken;
    const fresh = await deps.apiTokenForProject(brainUrl);
    attempt.importApiBearer = fresh;
    return fresh.accessToken;
  }

  function importClient(attempt: Attempt, signal: AbortSignal | undefined): CloudImportClient {
    const brainUrl = attempt.projectUrl;
    const brainId = attempt.projectId;
    if (brainUrl === null || brainId === null)
      throw new Error('The cloud brain is not created yet');
    return createCloudImportClient({
      projectUrl: brainUrl,
      brainId,
      token: () => apiTokenForBrain(attempt),
      fetch: deps.fetch,
      ...(signal ? { signal } : {}),
    });
  }

  function folderBlocker(brain: ConvertBrainRef): CloudConvertBlocker | null {
    const folder = brain.contentDir;
    if (folder === null) return null;
    let resolved: string;
    try {
      resolved = deps.realpath(folder);
    } catch {
      return null;
    }
    const bound = deps.boundFolders().some((candidate) => {
      try {
        return deps.realpath(candidate) === resolved;
      } catch {
        return candidate === folder;
      }
    });
    if (bound) return { reason: 'folder-already-synced', items: [folder] };
    const other = deps.otherAppSyncing(resolved);
    return other === undefined
      ? null
      : { reason: 'folder-synced-by-other-app', items: [other.folder], otherApp: otherApp(other) };
  }

  function journalEntry(
    attempt: Attempt,
    state: ConversionJournalEntry['state'],
  ): ConversionJournalEntry {
    return {
      attemptId: attempt.id,
      state,
      projectPath: attempt.projectPath,
      project: { ...attempt.project },
      projectUrl: attempt.projectUrl ?? '',
      cloudProjectId: attempt.projectId ?? '',
      projectName: attempt.input.name.trim(),
      at: deps.now(),
    };
  }

  async function mark(
    host: ConvertHostClient,
    attempt: Attempt,
    state: 'converting' | 'converted',
  ): Promise<void> {
    await host.request({
      kind: 'mark',
      project: attempt.project,
      state,
      projectUrl: attempt.projectUrl ?? '',
      cloudProjectId: attempt.projectId ?? '',
      attemptId: attempt.id,
    });
  }

  async function applySettings(
    attempt: Attempt,
    settings: ConvertExportSummary['settings'],
  ): Promise<void> {
    const brainUrl = attempt.projectUrl;
    const brainId = attempt.projectId;
    if (brainUrl === null || brainId === null) return;
    if (Object.keys(settings).length === 0) return;
    const client = createPublicApiClient({
      connection: { connectionType: 'desktop' },
      validation: 'except-outputs',
      origin: new URL(brainUrl).origin,
      token: () => apiTokenForBrain(attempt),
      fetch: (url, init) => deps.fetch(String(url), init),
    });
    await client.brains.settings.update({ brainId, set: settings });
  }

  function logStep(
    attempt: Attempt,
    step: 'exported' | 'pages-sent' | 'attachments-sent' | 'sealed',
    counts: Readonly<Record<string, number>>,
  ): void {
    deps.logger.info({ attemptId: attempt.id, step, ...counts }, 'cloud.convert.step');
  }

  async function readWorkspaceStorage(
    attempt: Attempt,
    account: ConvertAccountApi,
  ): Promise<WorkspaceStorageRoom | undefined> {
    const workspace = await accountRequest(account, 'Checking workspace storage', (client) =>
      client.workspaces.get({ workspaceId: attempt.input.workspaceId, includeUsage: true }),
    );
    if (workspace.kind === 'unknown') throw new Error('Unrecognized workspace type.');
    return workspace.usage;
  }

  async function refuseWithoutStorageRoom(
    attempt: Attempt,
    account: ConvertAccountApi,
    sizes: ConvertExportSummary['storageBytes'],
  ): Promise<void> {
    const workspace = await withRetry(attempt, () => readWorkspaceStorage(attempt, account));
    checkStop(attempt);
    if (workspace === undefined)
      throw new ConvertProblemError(
        'cloud-unavailable',
        'The cloud did not report how much storage this workspace uses.',
      );
    const crossed = firstCrossedStorageLimit(sizes, workspace);
    if (crossed === null) return;
    if (crossed.kind === 'brain')
      throw new ConvertProblemError(
        'brain-attachment-limit',
        `This brain's attachments are more than one cloud brain holds (${crossed.maximum} bytes).`,
      );
    throw await storageLimitRefusal(
      account,
      attempt.input.workspaceId,
      crossed.limit,
      crossed.maximum,
    );
  }

  async function currentAssetStorageLimit(
    attempt: Attempt,
    account: ConvertAccountApi,
  ): Promise<number | null> {
    try {
      return (await readWorkspaceStorage(attempt, account))?.assetStorage.limit ?? null;
    } catch (err) {
      deps.logger.warn(
        { attemptId: attempt.id, err: errorMessage(err) },
        'cloud.convert.asset-limit-read-failed',
      );
      return null;
    }
  }

  async function attachmentRefusal(
    attempt: Attempt,
    account: ConvertAccountApi,
    err: unknown,
  ): Promise<unknown> {
    if (!(err instanceof CloudImportHttpError)) return err;
    if (err.code === 'STORAGE_FULL' && err.data.capacity === undefined)
      return new ConvertProblemError('brain-attachment-limit', err.message, { cause: err });
    if (err.code !== 'STORAGE_LIMIT_REACHED') return err;
    await abortImport(attempt);
    const maximum = await currentAssetStorageLimit(attempt, account);
    if (maximum === null) return err;
    return storageLimitRefusal(account, attempt.input.workspaceId, 'assetStorage', maximum);
  }

  function attachmentBytes(exported: ConvertExportSummary): number {
    return exported.attachments.reduce((sum, attachment) => sum + attachment.size, 0);
  }

  async function upload(
    host: ConvertHostClient,
    attempt: Attempt,
    exported: ConvertExportSummary,
    client: CloudImportClient,
    account: ConvertAccountApi,
  ): Promise<ConvertReceipt> {
    const { attachments } = exported;
    const total = exported.batchFiles.length + attachments.length;
    attempt.progress = { done: 0, total };
    const manifest: unknown = JSON.parse(await deps.readText(exported.manifestFile));
    const registered = await withRetry(attempt, () => client.register(attempt.id, manifest));
    send(attempt, { kind: 'import-begun' });
    const expected = host.request({
      kind: 'expected-receipt',
      manifestFile: exported.manifestFile,
      batchFiles: exported.batchFiles,
      ownerSubject: registered.ownerPrincipalId,
    });
    expected.catch(() => {});
    const batchCount = exported.batchFiles.length;
    let batchNumber = registered.nextBatchNumber;
    while (batchNumber <= batchCount) {
      checkStop(attempt);
      const sending = batchNumber;
      const file = exported.batchFiles[sending - 1];
      if (file === undefined) break;
      const batchJson = await deps.readText(file);
      try {
        batchNumber = (await withRetry(attempt, () => client.batch(attempt.id, sending, batchJson)))
          .nextBatchNumber;
      } catch (err) {
        const expectedBatchNumber =
          err instanceof CloudImportHttpError ? err.data.expectedBatchNumber : undefined;
        if (
          err instanceof CloudImportHttpError &&
          err.code === 'IMPORT_BATCH_OUT_OF_ORDER' &&
          typeof expectedBatchNumber === 'number' &&
          expectedBatchNumber !== sending
        ) {
          batchNumber = expectedBatchNumber;
          continue;
        }
        throw err;
      }
      attempt.progress = { done: Math.min(batchNumber - 1, batchCount), total };
    }
    logStep(attempt, 'pages-sent', { batches: exported.batchFiles.length });
    let done = exported.batchFiles.length;
    const sendAttachment = async (
      attachment: ConvertExportSummary['attachments'][number],
      abandoned: () => boolean,
    ): Promise<'sent' | 'abandoned'> => {
      checkStop(attempt);
      const bytes = await deps.readBytes(attachment.absPath);
      const outcome = await withRateLimitWait(
        attempt,
        attachment.sha256,
        () =>
          client.asset(attempt.id, {
            relPath: attachment.relPath,
            bytes,
            sha256: attachment.sha256,
            contentType: attachment.contentType,
            ...(attachment.skillFile ? { skillFile: true as const } : {}),
          }),
        abandoned,
      );
      if (outcome === 'sent') {
        done++;
        attempt.progress = { done, total };
      }
      return outcome;
    };
    const sharesUplink = (attachment: ConvertExportSummary['attachments'][number]): boolean =>
      attachment.size <= CLOUD_IMPORT_SHARED_UPLOAD_MAX_BYTES;
    const sameBytes = Map.groupBy(
      attachments.filter(sharesUplink),
      (attachment) => attachment.sha256,
    );
    let sharedUploadFailed = false;
    try {
      await mapWithConcurrency(
        [...sameBytes.values()],
        CLOUD_IMPORT_MAX_CONCURRENT_UPLOADS,
        async (group) => {
          for (const attachment of group) {
            if (sharedUploadFailed) return;
            try {
              if ((await sendAttachment(attachment, () => sharedUploadFailed)) === 'abandoned')
                return;
            } catch (err) {
              sharedUploadFailed = true;
              if (!convertStopRequested(attempt.state))
                deps.logger.warn(
                  { attemptId: attempt.id, sha256: attachment.sha256, err: errorMessage(err) },
                  'cloud.convert.attachment-upload-failed',
                );
              throw err;
            }
          }
        },
      );
      for (const attachment of attachments)
        if (!sharesUplink(attachment)) await sendAttachment(attachment, () => false);
    } catch (err) {
      throw await attachmentRefusal(attempt, account, err);
    }
    logStep(attempt, 'attachments-sent', {
      attachments: attachments.length,
      attachmentBytes: attachmentBytes(exported),
    });
    return await expected;
  }

  async function seal(
    attempt: Attempt,
    client: CloudImportClient,
    expected: ConvertReceipt,
  ): Promise<void> {
    send(attempt, { kind: 'seal-started' });
    let sealed: Awaited<ReturnType<CloudImportClient['seal']>>;
    try {
      sealed = await withRetry(attempt, () => client.seal(attempt.id, expected.digest));
    } catch (err) {
      send(attempt, { kind: 'seal-refused' });
      if (err instanceof CloudImportHttpError && err.code === 'IMPORT_RECEIPT_MISMATCH') {
        const actual = err.data.receipt as ConvertReceipt | undefined;
        const differences = actual ? compareConvertReceipts(expected, actual) : [];
        deps.logger.warn(
          { attemptId: attempt.id, differences: differences.slice(0, 20) },
          'cloud.convert.receipt-mismatch',
        );
        throw new ConvertProblemError(
          'receipt-mismatch',
          differences.length > 0 ? differences.slice(0, 5).join('; ') : err.message,
        );
      }
      throw err;
    }
    send(attempt, { kind: 'sealed' });
    for (const record of sealed.assetRecords) attempt.assetIds.set(record.path, record.assetId);
    const differences = compareConvertReceipts(expected, sealed.receipt);
    if (differences.length > 0) {
      deps.logger.warn(
        { attemptId: attempt.id, differences: differences.slice(0, 20) },
        'cloud.convert.sealed-receipt-mismatch',
      );
      throw new ConvertProblemError('receipt-mismatch', differences.slice(0, 5).join('; '));
    }
  }

  async function previewBranches(
    brain: ConvertBrainRef,
  ): Promise<CloudFolderBranchProposal | null> {
    const propose = deps.branchProposal;
    if (brain.kind !== 'folder' || brain.contentDir === null || propose === undefined) return null;
    try {
      return await propose(brain.contentDir);
    } catch (err) {
      deps.logger.warn({ err: errorMessage(err) }, 'cloud.convert.branch-proposal-failed');
      return null;
    }
  }

  async function connectFolder(
    host: ConvertHostClient,
    attempt: Attempt,
    exported: ConvertExportSummary,
  ): Promise<void> {
    const folder = attempt.project.contentDir;
    const brainUrl = attempt.projectUrl;
    const brainId = attempt.projectId;
    if (attempt.project.kind !== 'folder' || folder === null) return;
    if (brainUrl === null || brainId === null) return;
    const target = await deps.bindingTarget(brainUrl, folder);
    if (exported.seedFile !== null && !attempt.folderLinked) {
      const assets = exported.attachments.map((attachment) => ({
        relPath: attachment.relPath,
        assetId: attempt.assetIds.get(attachment.relPath) ?? null,
        sha256: attachment.sha256,
        byteLength: attachment.size,
      }));
      const seeded = await host.request({
        kind: 'seed',
        stateDir: target.stateDir,
        workspaceId: target.workspaceId,
        folder: target.folder,
        attemptId: attempt.id,
        seedFile: exported.seedFile,
        localOnly: exported.localOnlyAttachments,
        keptAttachments: exported.keptAttachments,
        assets,
      });
      const notCarried = new Set(seeded.holdsNotCarried);
      attempt.waiting = mergeCloudConvertWaiting(
        mergeCloudConvertWaiting(
          exported.waiting
            .map((group) => ({
              ...group,
              paths: group.paths.filter((path) => !notCarried.has(path)),
            }))
            .filter((group) => group.paths.length > 0),
          seeded.notConnected,
        ),
        seeded.stranded,
      );
      if (attempt.waiting.length > 0)
        deps.logger.info(
          {
            attemptId: attempt.id,
            changedDocuments: seeded.changedDocuments,
            holds: seeded.held.length + cloudConvertWaitingFileCount(seeded.stranded),
            waiting: waitingCounts(attempt.waiting),
          },
          'cloud.convert.waiting-outcome',
        );
    }
    const bound = await deps.bindPrepared({
      projectUrl: brainUrl,
      projectName: attempt.input.name.trim(),
      folder: target.folder,
      projectDir: attempt.project.projectDir,
      attemptId: attempt.id,
      ...(attempt.input.branches === undefined ? {} : { branches: attempt.input.branches }),
    });
    if (cloudFolderLinked(bound)) attempt.folderLinked = true;
    if (!bound.ok) {
      if (attempt.folderLinked) {
        deps.logger.warn(
          { attemptId: attempt.id, reason: bound.reason },
          'cloud.convert.folder-sync-not-started',
        );
        throw new ConvertProblemError(
          'folder-sync-not-started',
          'The cloud brain is ready, but folder sync could not start.',
        );
      }
      const policyMessage = isCloudFolderPolicyRootFailureReason(bound.policyRootFailure)
        ? BRAIN_POLICY_ROOT_FAILURE_MESSAGES[bound.policyRootFailure]
        : undefined;
      throw new ConvertProblemError(
        'unexpected',
        policyMessage !== undefined
          ? `The cloud brain is ready, but the folder could not start syncing. ${policyMessage}`
          : `The cloud brain is ready, but the folder could not start syncing (${bound.reason}).`,
      );
    }
  }

  async function handOff(
    host: ConvertHostClient,
    attempt: Attempt,
    exported: ConvertExportSummary,
  ): Promise<void> {
    const brainUrl = attempt.projectUrl;
    if (brainUrl === null) throw new Error('The cloud brain address is missing');
    if (attempt.cloudWindow === 'unopened') {
      const opened = await deps.openCloudBrain(brainUrl, attempt.windowId);
      if (!opened.ok) {
        deps.logger.warn(
          { attemptId: attempt.id, reason: opened.reason },
          'cloud.convert.open-cloud-failed',
        );
        throw new ConvertProblemError('cloud-open-failed', opened.message);
      }
      attempt.cloudWindow = 'opened';
    }
    await connectFolder(host, attempt, exported);
    send(attempt, { kind: 'handed-off' });
    deps.logger.info({ attemptId: attempt.id, brainId: attempt.projectId }, 'cloud.convert.ready');
  }

  async function removeOutDir(attempt: Attempt): Promise<void> {
    const outDir = attempt.outDir;
    if (outDir === null) return;
    attempt.outDir = null;
    await deps
      .removeDir(outDir)
      .catch((err: unknown) =>
        deps.logger.warn(
          { attemptId: attempt.id, err: errorMessage(err) },
          'cloud.convert.temp-cleanup-failed',
        ),
      );
  }

  async function settleHandoff(attempt: Attempt): Promise<void> {
    if (keptHandoff(attempt.state) !== null) {
      if (attempt.localWindow === 'open') return;
      send(attempt, { kind: 'handoff-released' });
      if (current === attempt) current = null;
    }
    await removeOutDir(attempt);
  }

  async function resumeHandoff(attempt: Attempt, exported: ConvertExportSummary): Promise<void> {
    const host = deps.host();
    try {
      await handOff(host, attempt, exported);
    } catch (err) {
      const { problem, message } = classifyConvertError(err);
      deps.logger.warn(
        {
          attemptId: attempt.id,
          stage: convertStage(attempt.state),
          problem,
          err: errorMessage(err),
        },
        'cloud.convert.resume-failed',
      );
      send(attempt, {
        kind: 'went-wrong',
        outcome: { problem, message, planLimit: null },
        stopped: false,
        handoff: exported,
      });
    } finally {
      host.dispose();
      await settleHandoff(attempt);
    }
  }

  async function removeClosedBrain(
    account: ConvertAccountApi,
    brainId: string,
    attemptId: string,
    keepReady: boolean,
  ): Promise<boolean> {
    try {
      const outcome = await removeImportBrain(account, brainId, keepReady);
      if (outcome === 'kept-ready')
        deps.logger.info({ attemptId, brainId }, 'cloud.convert.kept-ready-brain');
      if (outcome !== 'removed') return false;
      deps.journal.remove(attemptId);
      return true;
    } catch (err) {
      deps.logger.warn(
        { attemptId, err: errorMessage(err) },
        'cloud.convert.remove-project-failed',
      );
      return false;
    }
  }

  async function restoreInterruptedFolder(
    host: ConvertHostClient,
    entry: ConversionJournalEntry,
  ): Promise<boolean> {
    if (!deps.pathExists(entry.project.contentDir ?? entry.project.projectDir)) {
      deps.logger.info(
        { attemptId: entry.attemptId, state: entry.state },
        'cloud.convert.recovery-awaits-folder',
      );
      return false;
    }
    try {
      const marker = await host.request({ kind: 'read-conversion', project: entry.project });
      if (marker === null) {
        deps.logger.warn(
          { attemptId: entry.attemptId, state: entry.state },
          'cloud.convert.recovery-found-no-marker',
        );
        return entry.state !== 'clearing';
      }
      if (marker.attemptId !== entry.attemptId) {
        deps.logger.warn(
          { attemptId: entry.attemptId, state: entry.state, foreignAttemptId: marker.attemptId },
          'cloud.convert.recovery-dropped-foreign-marker',
        );
        return true;
      }
      await host.request({ kind: 'clear', project: entry.project });
      deps.logger.warn(
        { attemptId: entry.attemptId, state: entry.state, markerState: marker.state },
        'cloud.convert.recovered-interrupted-attempt',
      );
      return true;
    } catch (err) {
      deps.logger.warn(
        { attemptId: entry.attemptId, err: errorMessage(err) },
        'cloud.convert.recover-failed',
      );
      return false;
    }
  }

  async function cancelImportUnlessSealed(
    entry: ConversionJournalEntry,
  ): Promise<'sealed' | 'not-sealed'> {
    const client = createCloudImportClient({
      projectUrl: entry.projectUrl,
      brainId: entry.cloudProjectId,
      token: async () => (await deps.apiTokenForProject(entry.projectUrl)).accessToken,
      fetch: deps.fetch,
    });
    for (let index = 0; ; index++) {
      try {
        await client.cancel(entry.attemptId);
        return 'not-sealed';
      } catch (err) {
        if (err instanceof CloudImportHttpError && err.code === 'IMPORT_ALREADY_SEALED')
          return 'sealed';
        if (
          err instanceof CloudImportHttpError &&
          (err.code === 'IMPORT_NOT_ACTIVE' ||
            (err.code === 'NOT_FOUND' && err.data.resource === 'import'))
        )
          return 'not-sealed';
        const delay = RETRY_DELAYS_MS[index];
        if (delay === undefined || !isTransient(err) || disposed) throw err;
        const retryAfter = err instanceof CloudImportHttpError ? err.retryAfterMs : undefined;
        deps.logger.warn(
          { attemptId: entry.attemptId, retry: index + 1, err: errorMessage(err) },
          'cloud.convert.recovery-cancel-retry',
        );
        await deps.sleep(Math.max(delay, retryAfter ?? 0));
      }
    }
  }

  async function recoverCloudBrain(
    entry: ConversionJournalEntry,
    folderRestored: boolean,
  ): Promise<CloudBrainRecovery> {
    if (entry.state === 'clearing') return { kind: 'settled' };
    if (entry.state === 'sealed' && !folderRestored) return { kind: 'pending' };
    const brainId = entry.cloudProjectId;
    const address = parseCloudBrainUrl(entry.projectUrl);
    if (address?.projectId !== brainId) return { kind: 'pending' };
    const onLauncherServer = address.origin === deps.cloudOrigin();
    if (entry.state === 'sealed' && !onLauncherServer) return { kind: 'pending' };
    try {
      const account = accountApi(address.origin);
      const brain = onlyCloudBrain(
        await accountRequest(account, 'Checking the interrupted cloud move', (client) =>
          client.brains.get({ brainId }),
        ),
      );
      if (brain.id !== brainId) return { kind: 'pending' };
      if (entry.state === 'sealed' || (await cancelImportUnlessSealed(entry)) === 'sealed') {
        if (entry.state === 'converting')
          deps.journal.upsert({ ...entry, state: 'sealed', at: deps.now() });
        if (
          !folderRestored ||
          !onLauncherServer ||
          brain.status !== 'ready' ||
          brain.origin === null ||
          currentCloudBrainUrl(brain.origin) !== entry.projectUrl
        ) {
          deps.logger.info(
            { attemptId: entry.attemptId, brainId, status: brain.status, folderRestored },
            'cloud.convert.recovery-offer-deferred',
          );
          return { kind: 'pending' };
        }
        return { kind: 'offer', brain: { projectUrl: entry.projectUrl, projectName: brain.name } };
      }
      await accountRequest(account, 'Deleting the unfinished cloud brain', (client) =>
        client.brains.delete({
          params: { brainId },
          query: { expectedWorkspaceId: brain.workspaceId },
        }),
      );
    } catch (err) {
      deps.logger.warn(
        { attemptId: entry.attemptId, brainId, err: errorMessage(err) },
        'cloud.convert.recovery-brain-failed',
      );
      return { kind: 'pending' };
    }
    deps.logger.info(
      { attemptId: entry.attemptId, brainId },
      'cloud.convert.recovery-removed-brain',
    );
    return { kind: 'settled' };
  }

  function showInTurn(brain: RecoveredBrain): Promise<void> {
    const shown = noticeTurn.then(() => deps.showRecoveredBrain(brain));
    noticeTurn = shown.catch(() => {});
    return shown;
  }

  async function recoverRestoredMove(attemptId: string): Promise<'settled' | 'awaiting-access'> {
    const entry = deps.journal.list().find((candidate) => candidate.attemptId === attemptId);
    if (entry === undefined) return 'settled';
    const outcome = await recoverCloudBrain(entry, true);
    if (outcome.kind === 'pending') return 'awaiting-access';
    if (outcome.kind === 'offer') await showInTurn(outcome.brain);
    deps.journal.remove(attemptId);
    return 'settled';
  }

  function settleRestoredMove(attemptId: string): Promise<void> {
    const running = restoredMoves.get(attemptId);
    if (running instanceof Promise) return running;
    const settled = recoverRestoredMove(attemptId).then(
      (outcome) => {
        if (outcome === 'settled') restoredMoves.delete(attemptId);
        else restoredMoves.set(attemptId, outcome);
      },
      (err: unknown) => {
        restoredMoves.set(attemptId, 'awaiting-access');
        deps.logger.warn(
          { attemptId, err: errorMessage(err) },
          'cloud.convert.restored-move-recovery-failed',
        );
      },
    );
    restoredMoves.set(attemptId, settled);
    return settled;
  }

  async function settleRestoredMovesOf(projectPath: string): Promise<void> {
    await restoringFolders.get(projectPath);
    for (const entry of deps.journal.list())
      if (entry.projectPath === projectPath && restoredMoves.has(entry.attemptId))
        await settleRestoredMove(entry.attemptId);
  }

  async function restoreFolderMoves(entries: readonly ConversionJournalEntry[]) {
    const restored: ConversionJournalEntry[] = [];
    const host = deps.host();
    try {
      for (const entry of entries)
        if (await restoreInterruptedFolder(host, entry)) restored.push(entry);
    } finally {
      host.dispose();
    }
    const settling = entries.filter(
      (entry) => restored.includes(entry) || restoredMoves.has(entry.attemptId),
    );
    return { settling, settled: settling.map((entry) => settleRestoredMove(entry.attemptId)) };
  }

  async function claimLeftover(
    attempt: Attempt,
    destination: ConvertDestinationRequest,
  ): Promise<
    | { readonly kind: 'reuse'; readonly projectId: string; readonly projectUrl: string }
    | {
        readonly kind: 'create';
        readonly idempotencyKey: string;
        readonly knownBrainId?: string;
      }
  > {
    const claim = claimConvertLeftover(leftover, destination);
    leftover = NO_LEFTOVER;
    switch (claim.kind) {
      case 'reuse':
        return claim;
      case 'resume-create':
        deps.logger.info(
          {
            attemptId: attempt.id,
            brainId: claim.projectId,
            resumedAttemptId: claim.idempotencyKey,
          },
          'cloud.convert.resumed-create',
        );
        return {
          kind: 'create',
          idempotencyKey: claim.idempotencyKey,
          knownBrainId: claim.projectId,
        };
      case 'remove': {
        const account = attempt.account ?? claim.account;
        if (account !== null)
          await removeClosedBrain(account, claim.projectId, claim.attemptId, claim.keepReady);
        return { kind: 'create', idempotencyKey: attempt.id };
      }
      case 'nothing':
        return { kind: 'create', idempotencyKey: attempt.id };
    }
  }

  async function releaseLeftover(account: ConvertAccountApi | null): Promise<void> {
    const reusable = leftover;
    if (reusable.kind !== 'reusable') return;
    leftover = NO_LEFTOVER;
    await removeClosedBrain(
      account ?? reusable.account,
      reusable.projectId,
      reusable.attemptId,
      false,
    );
  }

  async function clearMovingMarker(host: ConvertHostClient, attempt: Attempt): Promise<void> {
    try {
      await host.request({ kind: 'clear', project: attempt.project });
    } catch (err) {
      deps.logger.warn(
        { attemptId: attempt.id, err: errorMessage(err) },
        'cloud.convert.clear-markers-failed',
      );
      throw err;
    }
    send(attempt, { kind: 'local-restored' });
    attempt.localAvailable = true;
    deps.logger.info({ attemptId: attempt.id }, 'cloud.convert.markers-cleared');
    dropSealedRecords(attempt);
  }

  function dropSealedRecords(attempt: Attempt): void {
    try {
      for (const entry of deps.journal.list()) {
        if (
          entry.state !== 'sealed' ||
          entry.projectPath !== attempt.projectPath ||
          interruptedAttempts.has(entry.attemptId)
        )
          continue;
        deps.journal.remove(entry.attemptId);
        deps.logger.info(
          {
            attemptId: attempt.id,
            droppedAttemptId: entry.attemptId,
            brainId: entry.cloudProjectId,
          },
          'cloud.convert.sealed-record-dropped',
        );
      }
    } catch (err) {
      deps.logger.warn(
        { attemptId: attempt.id, err: errorMessage(err) },
        'cloud.convert.sealed-record-drop-failed',
      );
    }
  }

  async function abortImport(attempt: Attempt): Promise<boolean> {
    try {
      await importClient(attempt, undefined).cancel(attempt.id);
      send(attempt, { kind: 'import-aborted' });
      return true;
    } catch (err) {
      deps.logger.warn(
        { attemptId: attempt.id, err: errorMessage(err) },
        'cloud.convert.abort-import-failed',
      );
      return false;
    }
  }

  async function cleanupBeforeSeal(
    host: ConvertHostClient,
    attempt: Attempt,
    cause: unknown,
  ): Promise<void> {
    const aborted =
      attempt.state.holds.cloud === 'none' ||
      (attempt.state.holds.cloud === 'importing' && (await abortImport(attempt)));
    if (attempt.projectId !== null && attempt.account !== null) {
      if (aborted && attempt.projectUrl !== null) {
        leftover = {
          kind: 'reusable',
          request: destinationOf(attempt, attempt.account.userId),
          projectId: attempt.projectId,
          projectUrl: attempt.projectUrl,
          attemptId: attempt.id,
          account: attempt.account,
        };
      } else {
        const unconfirmed = attempt.projectUrl === null;
        const deferCheck =
          unconfirmed &&
          cause instanceof ConvertAccountRequestError &&
          cause.kind === 'rate-limited';
        const removed =
          !deferCheck &&
          (await removeClosedBrain(attempt.account, attempt.projectId, attempt.id, unconfirmed));
        if (!removed && unconfirmed)
          leftover = {
            kind: 'unconfirmed-create',
            request: destinationOf(attempt, attempt.account.userId),
            projectId: attempt.projectId,
            attemptId: attempt.id,
            idempotencyKey: attempt.createIdempotencyKey ?? attempt.id,
          };
      }
    }
    if (attempt.state.holds.local === 'moving') {
      await clearMovingMarker(host, attempt).catch(() => {});
    } else if (attempt.state.holds.local === 'stopped') {
      try {
        attempt.localAvailable =
          (await host.request({ kind: 'read-conversion', project: attempt.project })) === null;
      } catch (err) {
        deps.logger.warn(
          { attemptId: attempt.id, err: errorMessage(err) },
          'cloud.convert.read-marker-failed',
        );
      }
    }
  }

  async function fail(
    host: ConvertHostClient,
    attempt: Attempt,
    err: unknown,
    exported: ConvertExportSummary | null,
  ): Promise<void> {
    const stage = convertStage(attempt.state);
    const { problem, message } = classifyConvertError(err);
    send(attempt, {
      kind: 'went-wrong',
      outcome: {
        problem,
        message,
        planLimit: err instanceof ConvertPlanLimitError ? err.planLimit : null,
      },
      stopped: err instanceof ConvertStoppedError,
      handoff: exported,
    });
    const { state } = attempt;
    const stopped = state.kind === 'cleaning-up' && state.ending.kind === 'stopped';
    deps.logger.warn(
      {
        attemptId: attempt.id,
        stage,
        problem: stopped ? null : problem,
        err: errorMessage(err),
        sealed: state.holds.cloud === 'sealed',
      },
      'cloud.convert.failed',
    );
    if (state.kind !== 'cleaning-up') return;
    await cleanupBeforeSeal(host, attempt, err);
    send(attempt, { kind: 'cleaned-up' });
  }

  async function run(attempt: Attempt, host = deps.host()): Promise<void> {
    let exported: ConvertExportSummary | null = null;
    try {
      deps.logger.info({ attemptId: attempt.id, stage: 'preparing' }, 'cloud.convert.stage');
      await freshApiToken(attempt.origin);
      const account = accountApi(attempt.origin);
      const { id: userId } = await withRetry(attempt, () =>
        accountRequest(account, 'Checking your cloud account', (client) => client.me.get()),
      );
      attempt.account = { ...account, userId };
      const owner = await host.request({ kind: 'owner-ids', project: attempt.project });
      checkStop(attempt);

      send(attempt, { kind: 'stage-reached', stage: 'creating' });
      const destination = destinationOf(attempt, userId);
      const claimed = await claimLeftover(attempt, destination);
      if (claimed.kind === 'reuse') {
        attempt.projectId = claimed.projectId;
        attempt.projectUrl = claimed.projectUrl;
        deps.journal.upsert(journalEntry(attempt, 'converting'));
        await withRetry(
          attempt,
          async () => {
            const brain = onlyCloudBrain(
              await accountRequest(account, 'Checking the cloud brain name', (client) =>
                client.brains.get({ brainId: claimed.projectId }),
              ),
            );
            checkStop(attempt);
            if (brain.name === attempt.input.name && brain.description === attempt.description)
              return;
            try {
              await accountRequest(account, 'Updating the cloud brain name', (client) =>
                client.brains.update({
                  brainId: claimed.projectId,
                  name: attempt.input.name,
                  description: attempt.description,
                }),
              );
            } catch (err) {
              if (
                err instanceof ConvertAccountRequestError &&
                classifyPublicApiError(err.cause).cause === 'WORKSPACE_READ_ONLY'
              )
                throw new ConvertProblemError(
                  'workspace-read-only',
                  'This workspace is read-only until a workspace owner subscribes.',
                );
              if (err instanceof ConvertAccountRequestError && err.status === 403) {
                throw new ConvertProblemError(
                  'unexpected',
                  `You don't have permission to rename this cloud brain. Ask a brain owner for access, or choose Close. ${err.message}`,
                );
              }
              throw err;
            }
          },
          isRetryableRename,
        );
        deps.logger.info(
          { attemptId: attempt.id, brainId: claimed.projectId },
          'cloud.convert.reused-closed-project',
        );
      } else {
        attempt.createIdempotencyKey = deps.journal.beginCreate({
          state: 'creating',
          attemptId: attempt.id,
          request: destination,
          idempotencyKey: claimed.idempotencyKey,
        });
        if (claimed.knownBrainId !== undefined) attempt.projectId = claimed.knownBrainId;
        const created = await createImportBrain(account, {
          workspaceId: attempt.input.workspaceId,
          name: attempt.input.name.trim(),
          description: attempt.description,
          alias: attempt.input.alias,
          audience: attempt.input.audience,
          idempotencyKey: attempt.createIdempotencyKey,
          signal: attempt.abort.signal,
          sleep: (ms) => sleepUnlessStopped(attempt, ms),
          onAccepted: (brainId) => {
            attempt.projectId = brainId;
          },
          onEnded: () => {
            attempt.projectId = null;
            attempt.createIdempotencyKey = null;
            deps.journal.remove(attempt.id);
          },
          now: deps.now,
        });
        attempt.projectId = created.projectId;
        attempt.projectUrl = created.projectUrl;
        deps.journal.upsert(journalEntry(attempt, 'converting'));
      }
      checkStop(attempt);

      send(attempt, { kind: 'stage-reached', stage: 'uploading' });
      const retired = await deps.retire(attempt.lockDir);
      if (retired.kind === 'refused') throw new ConvertProblemError('local-busy', retired.message);
      if (retired.kind === 'timeout')
        throw new ConvertProblemError('local-busy', 'The local brain did not stop in time.');
      send(attempt, { kind: 'local-stopped' });
      if (retired.kind === 'retired' && !retired.clean)
        throw new ConvertProblemError(
          'local-busy',
          `The local brain could not save everything before stopping (${retired.phaseErrors.join(', ') || 'unknown'}).`,
        );
      checkStop(attempt);
      await mark(host, attempt, 'converting');
      send(attempt, { kind: 'local-marked-moving' });
      attempt.outDir = await deps.makeTempDir();
      const summary = await host.request({
        kind: 'export',
        project: attempt.project,
        ownerLocalIds: owner.ids,
        include: attempt.input.include,
        outDir: attempt.outDir,
        maxFileBytes: attempt.maxFileBytes,
      });
      attempt.waiting = summary.waiting;
      exported = summary;
      logStep(attempt, 'exported', {
        batches: summary.batchFiles.length,
        attachments: summary.attachments.length,
        attachmentBytes: attachmentBytes(summary),
        folderSyncFiles: summary.folderSyncFiles.length,
      });
      checkStop(attempt);
      await refuseWithoutStorageRoom(attempt, account, summary.storageBytes);
      const client = importClient(attempt, attempt.abort.signal);
      const expected = await upload(host, attempt, summary, client, account);
      checkStop(attempt);

      send(attempt, { kind: 'stage-reached', stage: 'checking' });
      await seal(attempt, client, expected);
      logStep(attempt, 'sealed', { attachments: attempt.assetIds.size });
      deps.journal.upsert(journalEntry(attempt, 'sealed'));

      send(attempt, { kind: 'stage-reached', stage: 'connecting' });
      await mark(host, attempt, 'converted');
      send(attempt, { kind: 'local-moved' });
      deps.journal.upsert(journalEntry(attempt, 'converted'));
      deps.forgetLocalRecent(attempt.projectPath);
      if (attempt.input.include.settings) {
        try {
          await applySettings(attempt, summary.settings);
        } catch (err) {
          deps.logger.warn(
            { attemptId: attempt.id, err: errorMessage(err) },
            'cloud.convert.settings-failed',
          );
        }
      }
      await handOff(host, attempt, summary);
    } catch (err) {
      await fail(host, attempt, err, exported);
    } finally {
      host.dispose();
      await settleHandoff(attempt);
    }
  }

  async function signedInAccount(
    origin: string,
    interactive: boolean,
  ): Promise<
    | { readonly ok: true; readonly bearer: ConvertApiBearer }
    | {
        readonly ok: false;
        readonly reason: 'sign-in-required' | 'sign-in-failed' | 'account-deactivated';
        readonly message?: string;
        readonly err?: unknown;
      }
  > {
    try {
      const bearer = await deps.apiToken(origin, interactive);
      return bearer === null ? { ok: false, reason: 'sign-in-required' } : { ok: true, bearer };
    } catch (err) {
      return {
        ok: false,
        reason:
          describeCloudError(err).code === 'account-deactivated'
            ? 'account-deactivated'
            : 'sign-in-failed',
        message: errorMessage(err),
        err,
      };
    }
  }

  async function readCloudRelease(origin: string): Promise<CloudReleaseRead> {
    const timeout = AbortSignal.timeout(CLOUD_RELEASE_READ_TIMEOUT_MS);
    let response: Response;
    try {
      response = await deps.fetch(origin + CLOUD_RELEASE_PATH, {
        headers: { accept: 'application/json' },
        signal: timeout,
      });
    } catch (error) {
      return {
        kind: 'unread',
        reason: timeout.aborted ? 'timeout' : 'network',
        err: errorMessage(error),
      };
    }
    if (!response.ok) return { kind: 'unread', reason: response.status, err: null };
    let body: unknown;
    try {
      body = await response.json();
    } catch (error) {
      return {
        kind: 'unread',
        reason: timeout.aborted ? 'timeout' : 'invalid-body',
        err: errorMessage(error),
      };
    }
    const fingerprint = parseCloudMigrationFingerprint(body);
    if (fingerprint === null) return { kind: 'unread', reason: 'no-fingerprint', err: null };
    return {
      kind: 'read',
      migrationHashes: fingerprint.migrationHashes,
      uploadMaxSize: parseCloudReleaseUploadMaxSize(body),
    };
  }

  async function inventoryWithBlockers(
    host: ConvertHostClient,
    brain: ConvertBrainRef,
  ): Promise<{
    inventory: ConvertInventory;
    blockers: CloudConvertBlocker[];
    maxFileBytes: number;
  }> {
    const origin = deps.cloudOrigin();
    const release = origin === undefined ? null : await readCloudRelease(origin);
    if (release?.kind === 'unread')
      deps.logger.warn(
        { reason: release.reason, err: release.err },
        'cloud.convert.release-fingerprint-unread',
      );
    const maxFileBytes =
      (release?.kind === 'read' ? release.uploadMaxSize : null) ?? CLOUD_INTAKE_MAX_ASSET_BYTES;
    const inventory = await host.request({ kind: 'inventory', project: brain, maxFileBytes });
    const blockers = [...inventory.blockers];
    const folder = folderBlocker(brain);
    if (folder !== null) blockers.push(folder);
    if (release?.kind === 'read' && cloudIsAhead(release.migrationHashes))
      blockers.push({ reason: 'schema-mismatch', items: [] });
    return { inventory, blockers, maxFileBytes };
  }

  return {
    async preview(event: IpcMainInvokeEvent, interactive: boolean): Promise<CloudConvertPreview> {
      const window = deps.windowProject(event.sender.id);
      if (window === null) return { ok: false, reason: 'not-local-project' };
      if (isRunning(current)) return { ok: false, reason: 'converting' };
      const origin = deps.cloudOrigin();
      if (origin === undefined)
        return { ok: false, reason: 'unavailable', message: 'No cloud service is configured.' };
      const signedIn = await signedInAccount(origin, interactive);
      if (!signedIn.ok)
        return {
          ok: false,
          reason: signedIn.reason,
          ...(signedIn.message === undefined ? {} : { message: signedIn.message }),
        };
      const host = deps.host();
      try {
        await settleRestoredMovesOf(window.projectPath);
        const conversion = await host.request({ kind: 'read-conversion', project: window.project });
        if (conversion?.state === 'converted') return { ok: false, reason: 'already-converted' };
        const [account, { inventory, blockers, maxFileBytes }, branches] = await Promise.all([
          readConvertAccount(accountApi(origin)),
          inventoryWithBlockers(host, window.project),
          previewBranches(window.project),
        ]);
        if (blockers.length > 0)
          deps.logger.info(
            {
              blockers: blockers.map((blocker) => ({
                reason: blocker.reason,
                count: blocker.items.length,
              })),
            },
            'cloud.convert.preview-blocked',
          );
        if (inventory.waiting.length > 0)
          deps.logger.info(
            { waiting: waitingCounts(inventory.waiting) },
            'cloud.convert.preview-waiting',
          );
        const pendingCreations = deps.journal
          .pendingCreates()
          .filter(
            ({ request }) =>
              request.userId === account.userId &&
              request.localBrainId === window.brainId &&
              request.projectPath === window.projectPath &&
              request.origin === origin &&
              request.description === inventory.projectDescription,
          )
          .map(({ request: { workspaceId, name, alias, audience } }) => ({
            workspaceId,
            name,
            alias,
            audience,
          }));
        return {
          ok: true,
          projectName: inventory.projectName,
          ...(pendingCreations.length > 0 && { pendingCreations }),
          projectKind: window.project.kind,
          folder: window.project.contentDir,
          account: { email: account.email, origin },
          workspaces: account.workspaces,
          moves: moves(inventory),
          staysLocal: inventory.staysLocal,
          blockers,
          waiting: inventory.waiting,
          privateCommentsFromOthers: inventory.privateCommentsFromOthers,
          branches,
          maxFileBytes,
        };
      } catch (err) {
        if (errorCode(err) === 'local-brain-held-by-open') {
          deps.logger.info(
            { folder: window.project.contentDir, err: errorMessage(err) },
            'cloud.convert.preview-held-by-open',
          );
          return { ok: false, reason: 'held-by-open' };
        }
        if (isAccountDeactivatedRefusal(err))
          return { ok: false, reason: 'account-deactivated', message: errorMessage(err) };
        deps.logger.warn({ err: errorMessage(err) }, 'cloud.convert.preview-failed');
        if (err instanceof ConvertProblemError && err.problem === 'journal-unreadable')
          return { ok: false, reason: err.problem };
        return { ok: false, reason: 'unavailable', message: errorMessage(err) };
      } finally {
        host.dispose();
      }
    },

    async aliasPreview(
      event: IpcMainInvokeEvent,
      input: CloudConvertAliasPreviewInput,
    ): Promise<CloudConvertAliasPreviewResult> {
      const window = deps.windowProject(event.sender.id);
      const name = typeof input.name === 'string' ? input.name.trim() : '';
      if (
        window === null ||
        typeof input.workspaceId !== 'string' ||
        input.workspaceId.length === 0 ||
        name.length === 0 ||
        name.length > BRAIN_NAME_MAX
      )
        return { ok: false, reason: 'failed' };
      const origin = deps.cloudOrigin();
      if (origin === undefined) return { ok: false, reason: 'failed' };
      const wanted = {
        localBrainId: window.brainId,
        projectPath: window.projectPath,
        origin,
        workspaceId: input.workspaceId,
        name,
      };
      const reusable =
        leftover.kind === 'reusable' && keepsAlias(leftover.request, wanted)
          ? leftover.request
          : undefined;
      const signedIn = await signedInAccount(origin, false);
      if (!signedIn.ok && signedIn.reason === 'sign-in-failed') {
        deps.logger.warn({ err: signedIn.err }, 'cloud.convert.alias-preview-sign-in-failed');
        return { ok: false, reason: 'failed' };
      }
      if (!signedIn.ok) return { ok: false, reason: 'sign-in-required' };
      return previewConvertAlias(
        accountApi(origin),
        { workspaceId: input.workspaceId, name },
        deps.logger,
        reusable,
      );
    },

    async start(
      event: IpcMainInvokeEvent,
      input: CloudConvertStartInput,
    ): Promise<CloudConvertStartResult> {
      if (isRunning(current)) return { ok: false, reason: 'busy' };
      const window = deps.windowProject(event.sender.id);
      if (window === null) return { ok: false, reason: 'not-local-project' };
      const name = input.name.trim();
      const branches =
        input.branches === undefined ? undefined : parseBranchSelections(input.branches);
      if (
        name.length === 0 ||
        name.length > BRAIN_NAME_MAX ||
        input.workspaceId.length === 0 ||
        !AliasSchema.safeParse(input.alias).success ||
        !BrainAudienceSchema.safeParse(input.audience).success ||
        branches === null ||
        !Number.isSafeInteger(input.maxFileBytes)
      )
        return { ok: false, reason: 'invalid' };
      const origin = deps.cloudOrigin();
      if (origin === undefined) return { ok: false, reason: 'sign-in-required' };
      const signedIn = await signedInAccount(origin, false);
      if (!signedIn.ok) return { ok: false, reason: 'sign-in-required' };
      const lifecycle = await deps.holdLocalBrain(window);
      if ('heldBy' in lifecycle) return { ok: false, reason: 'busy' };
      let started = false;
      try {
        const host = deps.host();
        let attempt: Attempt;
        let attemptHost: ConvertHostClient | undefined;
        try {
          let blockers: CloudConvertBlocker[];
          let inventory: ConvertInventory;
          let maxFileBytes: number;
          try {
            ({ blockers, inventory, maxFileBytes } = await inventoryWithBlockers(
              host,
              window.project,
            ));
          } catch (err) {
            return { ok: false, reason: 'blocked', message: errorMessage(err) };
          }
          if (blockers.length > 0 || maxFileBytes !== input.maxFileBytes)
            return { ok: false, reason: 'blocked' };
          if (gitOperationInProgress(await previewBranches(window.project)))
            return { ok: false, reason: 'blocked' };
          if (isRunning(current)) return { ok: false, reason: 'busy' };
          const previous = current;
          const sameBrain = previous !== null && previous.projectPath === window.projectPath;
          const overtaken =
            [...dismissing].find((other) => other.projectPath === window.projectPath) ?? null;
          if (overtaken !== null) dismissing.delete(overtaken);
          const predecessor = sameBrain ? previous : overtaken;
          attempt = {
            id: deps.randomUUID(),
            ...window,
            localAvailable: false,
            input: { ...input, name, ...(branches === undefined ? {} : { branches }) },
            description: inventory.projectDescription,
            origin,
            abort: new AbortController(),
            state: startConvertAttempt(
              predecessor === null ? 'serving' : inheritedLocalHold(predecessor.state),
            ),
            progress: null,
            projectUrl: null,
            projectId: null,
            createIdempotencyKey: null,
            account: null,
            importApiBearer: null,
            outDir: null,
            localWindow: 'open',
            cloudWindow: 'unopened',
            assetIds: new Map(),
            folderLinked: false,
            waiting: [],
            maxFileBytes,
          };
          current = attempt;
          if (previous !== null && keptHandoff(previous.state) !== null) {
            send(previous, { kind: 'handoff-released' });
            void removeOutDir(previous);
          }
          deps.logger.info(
            { attemptId: attempt.id, kind: attempt.project.kind },
            'cloud.convert.started',
          );
          if (window.project.kind === 'folder' && !sameBrain && leftover.kind === 'none') {
            attemptHost = host;
          }
        } finally {
          if (!attemptHost) host.dispose();
        }
        void run(attempt, attemptHost).finally(lifecycle.release);
        started = true;
        return { ok: true, attemptId: attempt.id };
      } finally {
        if (!started) lifecycle.release();
      }
    },

    status(event: IpcMainInvokeEvent): CloudConvertStatus | null {
      const attempt = current;
      if (attempt === null) return null;
      const shown = deps.shownBrainPath(event.sender.id);
      const ranHere = attempt.windowId === event.sender.id;
      return shown === attempt.projectPath || (ranHere && shown === null)
        ? snapshot(attempt)
        : null;
    },

    async stop(): Promise<void> {
      const attempt = current;
      if (attempt === null || !convertStopAllowed(attempt.state)) return;
      send(attempt, { kind: 'stop-requested' });
      attempt.abort.abort();
    },

    async dismiss(event: IpcMainInvokeEvent): Promise<void> {
      const attempt = current;
      if (attempt === null || isRunning(attempt)) return;
      current = null;
      if (attempt.state.holds.local === 'moved') {
        const cloudNeverOpened =
          keptHandoff(attempt.state) !== null && attempt.cloudWindow === 'unopened';
        send(attempt, { kind: 'handoff-released' });
        await removeOutDir(attempt);
        if (cloudNeverOpened) await deps.closeWindow(attempt.windowId).catch(() => {});
        return;
      }
      dismissing.add(attempt);
      if (attempt.state.holds.local !== 'serving' && !attempt.localAvailable) {
        const host = deps.host();
        try {
          await clearMovingMarker(host, attempt);
        } catch (err) {
          if (dismissing.delete(attempt)) current ??= attempt;
          throw err;
        } finally {
          host.dispose();
        }
      }
      await releaseLeftover(attempt.account);
      if (!dismissing.delete(attempt) || attempt.state.holds.local === 'serving') return;
      await deps.reopenLocalBrain(
        attempt,
        event.sender.id === attempt.windowId ? 'origin' : 'folder',
      );
    },

    async resume(): Promise<void> {
      const attempt = current;
      if (attempt === null) return;
      const exported = keptHandoff(attempt.state);
      if (exported === null) return;
      send(attempt, { kind: 'resumed' });
      void resumeHandoff(attempt, exported);
    },

    async release(brainUrl: string): Promise<CloudConvertReleaseResult> {
      const entry = deps.journal.findConverted(brainUrl);
      const folder = entry?.project.kind === 'folder' ? entry.project.contentDir : null;
      if (entry === null || folder === null) return { ok: true, folder: null };
      deps.journal.upsert(awaitingClear(entry, deps.now()));
      if (!deps.pathExists(folder)) {
        deps.logger.info({ attemptId: entry.attemptId }, 'cloud.convert.release-awaits-folder');
        return { ok: true, folder: null };
      }
      const host = deps.host();
      try {
        await host.request({ kind: 'clear', project: entry.project });
      } catch (err) {
        deps.logger.warn({ err: errorMessage(err) }, 'cloud.convert.release-failed');
        return { ok: false, reason: 'unavailable', message: errorMessage(err) };
      } finally {
        host.dispose();
      }
      deps.journal.remove(entry.attemptId);
      deps.logger.info({ attemptId: entry.attemptId }, 'cloud.convert.released');
      return { ok: true, folder };
    },

    async recover(): Promise<void> {
      const unfinished = deps.journal.list().filter((entry) => entry.state !== 'converted');
      if (unfinished.length === 0) return;
      for (const entry of unfinished) interruptedAttempts.add(entry.attemptId);
      const folders = Map.groupBy(unfinished, (entry) => entry.projectPath);
      const restoring = [...folders.values()].map(restoreFolderMoves);
      restoringFolders = new Map(
        [...folders.keys()].map((projectPath, index) => [
          projectPath,
          restoring[index].then(
            () => {},
            () => {},
          ),
        ]),
      );
      const restored = await Promise.all(restoring);
      const settling = restored.flatMap((folder) => folder.settling);
      for (const entry of unfinished) {
        if (settling.includes(entry)) continue;
        const outcome = await recoverCloudBrain(entry, false);
        if (outcome.kind === 'settled' && entry.state === 'converting')
          deps.journal.upsert(awaitingClear(entry, deps.now()));
      }
      await Promise.all(restored.flatMap((folder) => folder.settled));
    },

    movingLocalBrain(brainId: DeviceBrainId): boolean {
      const attempt = current;
      return attempt !== null && attempt.brainId === brainId && isRunning(attempt);
    },

    windowClosed(webContentsId: number): void {
      const attempt = current;
      if (attempt === null || attempt.windowId !== webContentsId) return;
      attempt.localWindow = 'closed';
      if (!isRunning(attempt)) void settleHandoff(attempt);
    },

    dispose(): void {
      disposed = true;
      current?.abort.abort();
    },
  };
}
