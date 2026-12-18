import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { agentSignInUrl, CLOUD_DESKTOP, type DesktopProduct } from '@inkeep/openknowledge-core';
import { agentConnectionType } from '@inkeep/openknowledge-core/client-version';
import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import { cloudBrainMcpUrl, cloudMcpUrl } from '@inkeep/openknowledge-core/cloud-constants';
import { requestAgentUploadFolders } from '@inkeep/openknowledge-core/cloud-token-client';
import {
  classifyPublicApiError,
  createPublicApiClient,
  isPublicApiAnswerObject,
  readingOwnIdFrom,
  WorkspaceFieldsSchema,
} from '@inkeep/openknowledge-core/public-api';
import { CloudBrainSchema } from '@inkeep/openknowledge-core/public-api/schemas';
import { isSafePathSegment } from '@inkeep/openknowledge-core/resource-ids';
import {
  type FederatedMcpPointer,
  readFederatedMcpPointer,
  rejectCloudToken,
  requestCloudTokenResult,
} from '@inkeep/openknowledge-core/server';
import {
  UploadDiscardCauseSchema,
  UploadEndReasonSchema,
} from '@inkeep/openknowledge-core/uploads';
import {
  accountCloudMcpOperation,
  isCloudMcpWithheldCall,
} from '@inkeep/openknowledge-server/brain-cloud-api-tools';
import {
  apiCallFailed,
  type CallToolResult,
  type ToolError,
  toolResult,
} from '@inkeep/openknowledge-server/brain-forwarding';
import {
  type FederatedBrain,
  type ForwardedToolCall,
  federatedBrainsOutputSchema,
  loadFederatedTools,
  type SyncedFolder,
} from '@inkeep/openknowledge-server/brain-mcp';
import { z } from 'zod';
import { callCloudApiTool } from '../../../brain/api-call.ts';
import { openCloudAppSignIn } from '../../../brain/app-sign-in.ts';
import { cloudAppVersionHeaders } from '../../../brain/app-version.ts';
import { cliSignInUnavailable, standaloneCliSignIn } from '../../../brain/cloud.ts';
import {
  BLOCKED_SIGN_IN_MESSAGE,
  UNSAFE_SIGN_IN_SOCKET_MESSAGE,
} from '../../../brain/connection-errors.ts';
import {
  type AgentEnvironment,
  forwardedTypeHeaders,
  publicForwardedAgentIdentityHeaders,
  resolveAgentIdentity,
  unrepresentableIdentityMessage,
} from '../../../brain/identity.ts';
import { isLocalPathUpload } from '../../../brain/is-local-path-upload.ts';
import {
  type AnswerTimer,
  createLocalUploads,
  type PathUploadReports,
} from '../../../brain/local-upload.ts';
import { brainCliProduct, brainCliUpdateAdvice } from '../../../brain/running-product.ts';
import { savedCloudBrains } from '../../../brain/saved-cloud-brains.ts';
import {
  cliLoginAdvice,
  notSignedIn as notSignedInAdvice,
  terminalSignInAdvice,
} from '../../../brain/sign-in-advice.ts';
import { catalogAccount, tokenSubject } from '../../../brain/token-subject.ts';
import type { UploadSleep } from '../../../brain/upload-part-digests.ts';
import { createCliCloudAuth } from '../../../commands/cli-auth.ts';
import {
  cliCloudPointerPath,
  cliCloudStateDirectory,
  peekCliCloudPointer,
  readCliCloudPointer,
} from '../../../commands/pointer.ts';
import type { DiscoveryCatalog } from '../../../integrations/discovery-skill-index.ts';
import { parseSpawnTimeoutEnv } from '../../shared/server-url.ts';
import type { CloudReachState, RemoteBrains } from '../federated-brains.ts';

const CLOUD_ID_PREFIX = 'cloud:';
const TOKEN_SKEW_MS = 5_000;
const LIST_TIMEOUT_MS = 10_000;
const LIST_REUSE_MS = 30_000;
const LOCAL_UPLOAD_ANSWER_MS = 45_000;
const LOCAL_UPLOAD_FOLDERS_MS = 10_000;
const runningAgentSignInUrl = () => agentSignInUrl(brainCliProduct().protocolScheme);
const app = () => brainCliProduct().productName;
const SUPERSEDED = { signIn: 'never' } as const;
const CLOUD = CLOUD_DESKTOP.productName;
const OFFLINE_NOTICE = `Cloud brains are unavailable (cloud-offline): ${CLOUD} cannot be reached from this computer, so calls to them fail until the connection is back. Local brains still work.`;

const uploadIdPoll = z.strictObject({ kind: z.literal('get'), uploadId: z.string() });
const exactBrainRead = readingOwnIdFrom(
  'brainId',
  CloudBrainSchema.pick({
    id: true,
    alias: true,
    name: true,
    workspaceId: true,
    kind: true,
  }),
);
const endedAfterChange = z.object({
  error: z.object({
    code: z.literal('upload-not-found'),
    status: z.literal(404),
    data: z.union([
      z.object({
        uploadEnd: UploadEndReasonSchema.extract(['discarded']),
        discardCause: UploadDiscardCauseSchema.extract(['uploader_discard']),
      }),
      z.object({ uploadEnd: UploadEndReasonSchema.extract(['expired']) }),
    ]),
  }),
});

export interface CloudBrainsOptions {
  readonly home?: string;
  readonly product?: DesktopProduct;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly listReuseMs?: number;
  readonly readToken?: (pointer: FederatedMcpPointer) => Promise<string | undefined>;
  readonly openSignIn?: () => Promise<boolean>;
  readonly cliSignIn?: () => Promise<
    { readonly pointer: FederatedMcpPointer; readonly token: string } | undefined
  >;
  readonly cliAuth?: () => Promise<ReturnType<typeof createCliCloudAuth>>;
  readonly log?: (message: string) => void;
  readonly rejectToken?: (pointer: FederatedMcpPointer, token: string) => Promise<unknown>;
  readonly localUploadAnswerMs?: number;
  readonly localUploadAnswerTimer?: AnswerTimer;
  readonly localUploadClock?: () => number;
  readonly localUploadSleep?: UploadSleep;
  readonly holdUpload?: () => () => void;
  readonly syncedFolder?: (brainUrl: string, principal: string) => SyncedFolder | undefined;
  readonly folderFor?: (
    brainId: string,
  ) => { readonly syncedFolder?: string; readonly lastSyncedAt?: number } | undefined;
  readonly onListed?: (catalog: DiscoveryCatalog) => void;
  readonly onBrainDeleted?: (brainUrl: string) => void;
  readonly env?: AgentEnvironment;
}

export type CloudBrains = RemoteBrains & { forget(): void };

interface ListOutcome {
  readonly settled: CloudReachState | undefined;
  readonly notice: string | undefined;
}

const NO_OUTCOME: ListOutcome = { settled: undefined, notice: undefined };
const OFFLINE: ListOutcome = { settled: { reach: 'offline' }, notice: OFFLINE_NOTICE };

function catalogUnavailable(retryable: boolean, code?: ToolError['code']): CloudReachState {
  if (code === 'client-outdated') return { reach: 'unavailable', code, retryable: false };
  return { reach: 'unavailable', retryable, ...(code === undefined ? {} : { code }) };
}

interface HeldList {
  readonly names: readonly FederatedBrain[];
  readonly byId: ReadonlyMap<string, FederatedBrain>;
  readonly listedAt: number | null;
  readonly outcome: ListOutcome;
}

type CredentialFailure =
  | { readonly kind: 'cli'; readonly code: string; readonly refusal: ToolError }
  | { readonly kind: 'offline'; readonly code: string }
  | {
      readonly kind: 'local';
      readonly code: 'local-connection-blocked' | 'cloud-token-permission-denied';
      readonly message: string;
    }
  | { readonly kind: 'incompatible'; readonly code: string; readonly message: string }
  | { readonly kind: 'app-away'; readonly code: string }
  | { readonly kind: 'unavailable'; readonly code: string };

const APP_AWAY = 'app-not-running';

function brokerError(failure: CredentialFailure, stage?: 'before-sending'): ToolError {
  if (failure.kind === 'cli') {
    const { refusal } = failure;
    return stage === 'before-sending'
      ? { ...refusal, data: { ...refusal.data, appliedNothing: true } }
      : refusal;
  }
  if (failure.kind === 'incompatible')
    return { code: 'client-outdated', message: failure.message, retryable: false };
  if (failure.kind === 'local')
    return { code: failure.code, message: failure.message, retryable: false };
  if (failure.kind === 'app-away')
    return {
      code: 'cloud-unavailable',
      message: 'OpenKnowledge is not running. Open the app and retry.',
      retryable: true,
    };
  return {
    code: 'cloud-unavailable',
    message: `The ${CLOUD} account broker is temporarily unavailable. Retry shortly.`,
    retryable: true,
  };
}

function credentialFailure(error: unknown): CredentialFailure {
  const code =
    error instanceof Error && 'code' in error && typeof error.code === 'string'
      ? error.code
      : 'unknown';
  if (code === 'cloud-unreachable') return { kind: 'offline', code };
  if (code === 'local-connection-blocked')
    return { kind: 'local', code: 'local-connection-blocked', message: BLOCKED_SIGN_IN_MESSAGE };
  if (code === 'cloud-token-permission-denied')
    return {
      kind: 'local',
      code: 'cloud-token-permission-denied',
      message: UNSAFE_SIGN_IN_SOCKET_MESSAGE,
    };
  if (code === 'cloud-incompatible' && error instanceof Error)
    return { kind: 'incompatible', code, message: error.message };
  if (code === APP_AWAY) return { kind: 'app-away', code };
  return { kind: 'unavailable', code };
}

function errorClass(error: unknown): string {
  if (error instanceof Error && 'code' in error && typeof error.code === 'string')
    return error.code;
  return error instanceof Error ? error.name : String(error);
}

function cliOwnSignIn(
  home: string,
  log: ((message: string) => void) | undefined,
  shared: CloudBrainsOptions['cliAuth'],
): NonNullable<CloudBrainsOptions['cliSignIn']> {
  let cliAuth: Promise<ReturnType<typeof createCliCloudAuth>> | undefined;
  const loadCliAuth = async () => shared?.() ?? createCliCloudAuth(home);
  const unreadable = (error: unknown) => {
    log?.(`cloud CLI sign-in unreadable (${errorClass(error)})`);
    throw error;
  };
  return () =>
    standaloneCliSignIn(
      home,
      () => {
        cliAuth ??= loadCliAuth();
        return cliAuth;
      },
      { onUnreadable: unreadable },
    );
}

export function createCloudBrains(options: CloudBrainsOptions = {}): CloudBrains {
  const localSignIn =
    process.env.OK_LOCAL_DEV_PROFILE === undefined
      ? undefined
      : 'Tell the user to run `pnpm run local-dev desktop` and sign in from the local Desktop window, then retry.';
  const home = options.home ?? homedir();
  const fetchImpl = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const cliSignIn = options.cliSignIn ?? cliOwnSignIn(home, options.log, options.cliAuth);
  const listReuseMs = options.listReuseMs ?? LIST_REUSE_MS;
  const readToken =
    options.readToken ??
    (async (pointer: FederatedMcpPointer) => {
      const result = await requestCloudTokenResult(home, pointer.resource);
      if (result.kind === 'signed-out') return undefined;
      if (result.kind === 'no-app')
        throw Object.assign(new Error('Desktop account broker is not running.'), {
          code: APP_AWAY,
        });
      if (result.kind === 'blocked' || result.kind === 'permission-denied')
        throw Object.assign(new Error(`Desktop account broker is ${result.kind}.`), {
          code:
            result.kind === 'blocked'
              ? 'local-connection-blocked'
              : 'cloud-token-permission-denied',
        });
      if (result.kind !== 'token') throw new Error(`Desktop account broker is ${result.kind}.`);
      if (result.expiresAt <= now() + TOKEN_SKEW_MS)
        throw new Error('Desktop account broker returned an expired token.');
      return result.token;
    });
  const rejectToken =
    options.rejectToken ??
    ((pointer: FederatedMcpPointer, token: string) =>
      rejectCloudToken(home, pointer.resource, token));
  const authenticatedFetch =
    (signedIn: { pointer: FederatedMcpPointer; token: string; cli: boolean }): typeof fetch =>
    async (input, init) => {
      const response = await fetchImpl(input, init);
      if (response.status === 401 && !signedIn.cli)
        await rejectToken(signedIn.pointer, signedIn.token).catch(() => {});
      return response;
    };
  const failed = (error: unknown, attempt: { key?: string | undefined }) => {
    const failure: CredentialFailure =
      attempt.key === undefined
        ? {
            kind: 'cli',
            code: errorClass(error),
            refusal: cliSignInUnavailable(home, error).detail,
          }
        : credentialFailure(error);
    options.log?.(`cloud credential unavailable (${failure.code})`);
    return failure;
  };
  const openSignIn = options.openSignIn ?? openCloudAppSignIn;
  let signInOpened: Promise<boolean> | undefined;

  const credentialKey = (pointer: FederatedMcpPointer, cli: boolean) =>
    JSON.stringify([cli ? 'cli' : 'app', pointer.issuer, pointer.resource]);
  const appKey = (pointer: FederatedMcpPointer | undefined) =>
    pointer ? credentialKey(pointer, false) : undefined;

  const readCredential = async (attempt: { key?: string | undefined } = {}) => {
    const pointer = readFederatedMcpPointer(home);
    const app = appKey(pointer);
    attempt.key = app;
    if (pointer) {
      const token = await readToken(pointer);
      return token === undefined
        ? undefined
        : { pointer, token, cli: false, source: { key: credentialKey(pointer, false), app } };
    }
    const standalone = await cliSignIn();
    if (!standalone) return undefined;
    return {
      ...standalone,
      cli: true,
      source: { key: credentialKey(standalone.pointer, true), app },
    };
  };

  let account: string | undefined;
  let reportsByCaller = new WeakMap<AbortSignal, PathUploadReports>();
  const credential = async (attempt?: { key?: string | undefined }) => {
    const signedIn = await readCredential(attempt);
    const subject = tokenSubject(signedIn?.token);
    return (
      signedIn && {
        ...signedIn,
        subject,
        selectionIdentity:
          subject === undefined ? undefined : JSON.stringify([signedIn.source.key, subject]),
      }
    );
  };
  type Credential = Awaited<ReturnType<typeof credential>>;
  const byBrainId = new Map<string, FederatedBrain>();
  const selectionOf = ({ selectionIdentity, pointer, subject }: NonNullable<Credential>) =>
    selectionIdentity === undefined || subject === undefined
      ? undefined
      : { identity: selectionIdentity, origin: new URL(pointer.resource).origin, subject };
  const selectedUnder = new WeakMap<FederatedBrain, NonNullable<ReturnType<typeof selectionOf>>>();
  const rememberSelection = (brain: FederatedBrain, selection: ReturnType<typeof selectionOf>) => {
    if (selection !== undefined) selectedUnder.set(brain, selection);
    return brain;
  };
  const localUploads = createLocalUploads({
    fence: {
      folders: async (brainUrl) => {
        const answer = await requestAgentUploadFolders(home, brainUrl, {
          timeoutMs: LOCAL_UPLOAD_FOLDERS_MS,
        });
        if (answer.kind !== 'folders')
          options.log?.(`agent upload folders unavailable (${answer.kind})`);
        return answer;
      },
    },
    log: options.log,
    ...(options.localUploadAnswerTimer === undefined
      ? {}
      : { answerTimer: options.localUploadAnswerTimer }),
    ...(options.localUploadClock === undefined ? {} : { clock: options.localUploadClock }),
    ...(options.localUploadSleep === undefined ? {} : { sleep: options.localUploadSleep }),
    ...(options.holdUpload === undefined ? {} : { holdUpload: options.holdUpload }),
    answerWithinMs:
      options.localUploadAnswerMs ??
      parseSpawnTimeoutEnv(process.env.OK_LOCAL_UPLOAD_ANSWER_MS) ??
      LOCAL_UPLOAD_ANSWER_MS,
  });
  const signInRefusedFor =
    (
      signedIn: { readonly cli: boolean },
      toolError: Awaited<ReturnType<typeof loadFederatedTools>>['toolError'],
    ) =>
    () => {
      reusable = undefined;
      return toolError(
        'cloud-sign-in-refused',
        signedIn.cli
          ? `${CLOUD} refused the CLI sign-in (HTTP 401), so nothing ran. ${cliLoginAdvice()}`
          : `${CLOUD} refused this computer's sign-in (HTTP 401), so nothing ran. Signing in again in ${app()} renews it.`,
        true,
      );
    };
  const callCloudApi = async (
    brainId: string | undefined,
    call: ForwardedToolCall,
    signedIn: {
      readonly pointer: FederatedMcpPointer;
      readonly token: string;
      readonly cli: boolean;
    },
    refused: () => CallToolResult,
    unsent: (error: unknown) => CallToolResult | undefined,
  ) => {
    const { toolError } = await loadFederatedTools();
    const identity = publicForwardedAgentIdentityHeaders(call.identity);
    if (identity.kind === 'unrepresentable')
      return toolError('invalid-identity', unrepresentableIdentityMessage(identity), false);
    return callCloudApiTool(call.tool, call.arguments, call.signal, {
      resource: signedIn.pointer.resource,
      brainId,
      token: signedIn.token,
      headers: identity.headers,
      fetch: authenticatedFetch(signedIn),
      refused,
      unsent,
    });
  };
  const uploadFromPath = async (
    brainId: string,
    call: ForwardedToolCall,
    signedIn: { readonly pointer: FederatedMcpPointer; readonly selectionIdentity: string },
    refusals: {
      readonly refused: (error: unknown, attempt: { key?: string | undefined }) => CallToolResult;
      readonly signInRequired: () => CallToolResult;
    },
    reports: PathUploadReports | undefined,
  ) => {
    const identity = publicForwardedAgentIdentityHeaders(call.identity);
    if (identity.kind === 'unrepresentable') {
      const { toolError } = await loadFederatedTools();
      return toolError('invalid-identity', unrepresentableIdentityMessage(identity), false);
    }
    const origin = new URL(signedIn.pointer.resource).origin;
    const minted = new Map<
      string,
      { readonly pointer: FederatedMcpPointer; readonly cli: boolean }
    >();
    return localUploads.upload(
      {
        ...(reports && { reports }),
        brainUrl: cloudBrainBaseUrl(origin, brainId),
        brainId,
        headers: {
          ...forwardedTypeHeaders(call.identity),
          ...identity.headers,
          ...cloudAppVersionHeaders(),
        },
        credential: async () => {
          const attempt: { key?: string | undefined } = {};
          try {
            const read = beginRead();
            const fresh = await credential(attempt);
            if (
              !observeCredential(read, fresh) ||
              fresh?.selectionIdentity !== signedIn.selectionIdentity
            )
              return { refused: refusals.signInRequired() };
            minted.set(fresh.token, { pointer: fresh.pointer, cli: fresh.cli });
            return { token: fresh.token };
          } catch (error) {
            return { refused: refusals.refused(error, attempt) };
          }
        },
        fetch: async (input, init) => {
          const response = await fetchImpl(input, init);
          if (response.status !== 401) return response;
          const sent = new Headers(init?.headers).get('authorization')?.replace(/^Bearer /, '');
          const by = sent === undefined ? undefined : minted.get(sent);
          if (sent !== undefined && by !== undefined && !by.cli)
            await rejectToken(by.pointer, sent).catch(() => {});
          return response;
        },
      },
      call.arguments,
    );
  };
  let lastListed: FederatedBrain[] = [];
  let listedAt: number | null = null;
  let committedOutcome = NO_OUTCOME;
  let outcomeId = 0;
  let forgotten = 0;
  let started = 0;
  let committed = 0;
  let observed: { readonly ticket: number; readonly identity: string | null } | undefined;
  let listedUnder:
    | {
        readonly key: string;
        readonly app: string | undefined;
        readonly selectionIdentity?: string;
      }
    | undefined;
  let reusable: { readonly signIn: string; readonly at: number } | undefined;
  const signInKey = () => {
    const app = appKey(readFederatedMcpPointer(home)) ?? '';
    try {
      const account = statSync(join(cliCloudStateDirectory(home), 'account.json'));
      return `${app}|${account.mtimeMs}:${account.size}:${account.ino}`;
    } catch {
      return `${app}|`;
    }
  };
  const beginRead = () => ({ ticket: ++started, generation: forgotten, signIn: signInKey() });
  type CatalogRead = ReturnType<typeof beginRead>;
  const sameSignIn = (read: CatalogRead) =>
    read.generation === forgotten && read.signIn === signInKey();
  const claim = (read: CatalogRead) => {
    if (!sameSignIn(read) || committed > read.ticket) return false;
    committed = read.ticket;
    return true;
  };
  const claimCredentialFailure = (read: CatalogRead) =>
    (observed === undefined || observed.ticket <= read.ticket) && claim(read);

  const accountOf = (principal: string | undefined) => {
    const pointer = readFederatedMcpPointer(home) ?? peekCliCloudPointer(home);
    return pointer && catalogAccount(pointer, principal);
  };
  const notifyListed = (outcome: ListOutcome, principal: string | undefined) => {
    if (options.onListed === undefined || outcome.settled === undefined) return;
    const reach = outcome.settled.reach;
    const account = accountOf(principal);
    const catalog: DiscoveryCatalog =
      reach === 'signed-out' || account === undefined
        ? { kind: 'signed-out' }
        : reach === 'online'
          ? {
              kind: 'complete',
              account,
              projects: lastListed.map((brain) => ({
                ...(brain.projectId !== undefined ? { id: brain.projectId } : {}),
                name: brain.name,
                qualifiedName: `${brain.scope}/${brain.name}`,
                ...(brain.description ? { description: brain.description } : {}),
              })),
            }
          : { kind: 'incomplete', account };
    try {
      options.onListed(catalog);
    } catch (error) {
      options.log?.(`discovery skill refresh failed (${errorClass(error)})`);
    }
  };
  const settle = (outcome: ListOutcome) => {
    outcomeId++;
    committedOutcome = outcome;
    reusable = undefined;
  };
  const commit = (outcome: ListOutcome, principal?: string) => {
    settle(outcome);
    notifyListed(outcome, principal);
  };
  const settleAppAway = (key: string | undefined) => {
    const saved = savedCloudBrains(home, options.product ?? brainCliProduct(), account);
    if (saved !== undefined) {
      byBrainId.clear();
      for (const brain of saved)
        if (brain.projectId !== undefined) byBrainId.set(brain.projectId, brain);
      lastListed = saved;
      listedAt = null;
      listedUnder = { key: key ?? '', app: key };
    }
    settle({
      settled: { reach: 'unavailable', appAway: true, retryable: true },
      notice: 'OpenKnowledge is not running. Open the app and retry.',
    });
  };
  const forgetListed = () => {
    byBrainId.clear();
    lastListed = [];
    listedAt = null;
    listedUnder = undefined;
    commit(NO_OUTCOME);
  };
  const cliKey = () => {
    try {
      const cli = readCliCloudPointer(home);
      return cli ? credentialKey(cli, true) : undefined;
    } catch (error) {
      options.log?.(
        `cloud CLI sign-in unreadable (${errorClass(error)}) at ${cliCloudPointerPath(home)}; dropping the Cloud brains it listed`,
      );
      return undefined;
    }
  };
  const stillSelected = (source: { readonly key: string; readonly app: string | undefined }) =>
    appKey(readFederatedMcpPointer(home)) === source.app &&
    (source.key === source.app || cliKey() === source.key);
  const held = (): HeldList => ({
    names: lastListed,
    byId: byBrainId,
    listedAt,
    outcome: committedOutcome,
  });
  const forgetUnless = (keep: (under: NonNullable<typeof listedUnder>) => boolean) => {
    if (listedUnder !== undefined && !keep(listedUnder)) forgetListed();
  };
  const current = (): HeldList => {
    forgetUnless(stillSelected);
    return held();
  };
  const observeCredential = (read: CatalogRead, signedIn: Credential): boolean => {
    if (!sameSignIn(read)) return false;
    const identity =
      signedIn === undefined ? null : (signedIn.selectionIdentity ?? signedIn.source.key);
    if (committed > read.ticket || (observed !== undefined && observed.ticket > read.ticket))
      return observed?.identity === identity;
    if (observed !== undefined && observed.identity !== identity) committed = read.ticket;
    observed = { ticket: read.ticket, identity };
    if (signedIn === undefined) return true;
    const nextAccount =
      signedIn.subject === undefined
        ? undefined
        : catalogAccount(signedIn.pointer, signedIn.subject);
    if (nextAccount !== undefined && nextAccount !== account) {
      account = nextAccount;
      reportsByCaller = new WeakMap();
    }
    forgetUnless(
      (under) =>
        under.key === signedIn.source.key &&
        under.selectionIdentity === signedIn.selectionIdentity &&
        stillSelected(under),
    );
    const settled = committedOutcome.settled;
    if (settled?.reach === 'unavailable' && settled.appAway) settle(NO_OUTCOME);
    return true;
  };
  const committedNames = () => {
    const { names, outcome } = current();
    const reach = outcome.settled?.reach;
    return reach === 'online' || reach === 'offline' ? [...names] : [];
  };
  const askedToSignIn = `Cloud brains are not listed yet: this computer is not signed in to ${CLOUD}, so the ${app()} app was asked to sign in. Tell the user to finish signing in in their browser, then call \`brains\` again; calling \`brains\` also reopens the sign-in if it was closed.`;
  const terminal = terminalSignInAdvice();
  const notSignedIn =
    localSignIn ??
    `Cloud brains are not listed: this computer is not signed in to ${CLOUD}. Ask the user to sign in through the ${app()} app, open ${runningAgentSignInUrl()}, or run \`${terminal.command} login\` in a terminal.${terminal.selection ? ` ${terminal.selection}` : ''} After the user signs in, call \`brains\` again.`;
  const needsRenewal =
    localSignIn ??
    `Cloud brains are not listed: the ${CLOUD} sign-in on this computer needs renewing. Signing in again in ${app()} renews it.`;
  const recordSignOut = (notice: string) => {
    forgetListed();
    commit({ settled: { reach: 'signed-out' }, notice });
  };

  const cloud: CloudBrains = {
    forget() {
      forgotten++;
      observed = undefined;
      forgetListed();
    },
    owns: (brain) => brain.id.startsWith(CLOUD_ID_PREFIX),
    syncedFolder(brain) {
      const selection = selectedUnder.get(brain);
      if (selection === undefined || brain.projectId === undefined) return undefined;
      return options.syncedFolder?.(
        cloudBrainBaseUrl(selection.origin, brain.projectId),
        selection.subject,
      );
    },
    bound(brainId, folder) {
      const brain = current().byId.get(brainId);
      if (
        brain === undefined ||
        !selectedUnder.has(brain) ||
        current().outcome.settled?.reach === 'unavailable'
      )
        return undefined;
      return folder === undefined
        ? brain
        : rememberSelection({ ...brain, folder }, selectedUnder.get(brain));
    },
    notice: () => current().outcome.notice,
    signedOutHint: localSignIn ?? notSignedInAdvice(),
    complete: () => current().outcome.settled?.reach === 'online',
    settled: () => current().outcome.settled,
    outcomeId: () => outcomeId,
    committed: () => current().names,
    unreachable: () => current().outcome.settled?.reach === 'offline',
    snapshot: () => {
      const held = current();
      const pointer = readFederatedMcpPointer(home);
      return {
        ...(!pointer ? { reach: 'signed-out' } : (held.outcome.settled ?? { reach: 'unknown' })),
        listedAt: held.listedAt,
        origin: pointer ? new URL(pointer.resource).origin : null,
        brains: [...held.byId].map(([backendId, brain]) => ({ backendId, brain })),
      };
    },
    async findById(brainId) {
      if (!isSafePathSegment(brainId)) return undefined;
      const attempt: { key?: string | undefined } = {};
      const read = beginRead();
      const superseded = {
        ok: false as const,
        error: {
          code: 'cloud-unavailable' as const,
          message: 'The Cloud sign-in changed while the brain was being looked up. Retry.',
          retryable: true,
        },
      };
      let signedIn: Credential;
      try {
        signedIn = await credential(attempt);
      } catch (error) {
        const failure = failed(error, attempt);
        if (failure.kind === 'offline') return 'offline';
        if (failure.kind === 'app-away') {
          if (claimCredentialFailure(read)) settleAppAway(attempt.key);
          return 'app-away';
        }
        return { ok: false, error: brokerError(failure, 'before-sending') };
      }
      if (!observeCredential(read, signedIn)) return superseded;
      if (!signedIn) {
        if (claim(read)) recordSignOut(attempt.key === undefined ? notSignedIn : needsRenewal);
        return 'signed-out';
      }
      const api = createPublicApiClient({
        connection: { connectionType: agentConnectionType(process.env, 'mcp') },
        origin: new URL(signedIn.pointer.resource).origin,
        token: () => signedIn.token,
        fetch: authenticatedFetch(signedIn),
        headers: cloudAppVersionHeaders(),
        timeoutMs: LIST_TIMEOUT_MS,
        validation: 'except-outputs',
      });
      try {
        const answer = await api.brains.get({ brainId }).catch((error: unknown) => {
          const refusal = classifyPublicApiError(error);
          if (refusal.source === 'api' && refusal.code === 'NOT_FOUND') return undefined;
          throw error;
        });
        if (!observeCredential(read, signedIn)) return superseded;
        if (answer === undefined) return 'not-found';
        const brain = exactBrainRead.parse(answer);
        if (brain.id !== brainId || brain.kind !== 'cloud')
          throw new Error('The Cloud API did not return the selected brain.');
        const workspace = WorkspaceFieldsSchema.pick({ alias: true }).parse(
          await api.workspaces.get({ workspaceId: brain.workspaceId }),
        );
        if (!observeCredential(read, signedIn)) return superseded;
        const project = {
          id: `${CLOUD_ID_PREFIX}${workspace.alias}/${brain.alias}`,
          projectId: brainId,
          scope: workspace.alias,
          name: brain.alias,
          displayName: brain.name,
        };
        return { ok: true, project: rememberSelection(project, selectionOf(signedIn)) };
      } catch (error) {
        const failure = classifyPublicApiError(error);
        if (failure.source === 'transport' && failure.kind === 'network') return 'offline';
        return { ok: false, error: apiCallFailed(error, true).structuredContent.error };
      }
    },
    async target(selector) {
      await cloud.list({ signIn: 'never' });
      const { names, outcome } = current();
      const reach = outcome.settled?.reach;
      const listed = names.filter(
        (brain) => selectedUnder.has(brain) && `${brain.scope}/${brain.name}` === selector,
      );
      if (reach === 'online') return listed.length === 1 ? listed[0] : undefined;
      if (reach !== 'offline') return undefined;
      const [known] = listed;
      if (known) return known;
      const slash = selector.indexOf('/');
      return {
        id: `${CLOUD_ID_PREFIX}${selector}`,
        scope: selector.slice(0, slash),
        name: selector.slice(slash + 1),
      };
    },
    async list(listOptions = {}) {
      if (
        listOptions.signIn !== 'ask-again' &&
        listOptions.fresh !== true &&
        reusable !== undefined &&
        now() - reusable.at < listReuseMs &&
        reusable.signIn === signInKey() &&
        listedUnder !== undefined &&
        stillSelected(listedUnder)
      )
        return committedNames();
      reusable = undefined;
      const read = beginRead();
      const signIn = listOptions.signIn ?? 'if-needed';
      const interactive = signIn !== 'never';
      const attempt: { key?: string | undefined } = {};
      let signedIn: Credential;
      let principal: string | undefined;
      const commitListed = (outcome: ListOutcome) => commit(outcome, principal);
      try {
        signedIn = await credential(attempt);
      } catch (error) {
        if (read.generation !== forgotten) return cloud.list(SUPERSEDED);
        if (!claimCredentialFailure(read)) return committedNames();
        const failure = failed(error, attempt);
        current();
        if (failure.kind === 'app-away') {
          settleAppAway(attempt.key);
          return interactive ? [...current().names] : [];
        }
        if (failure.kind === 'offline') {
          settle(OFFLINE);
          return committedNames();
        }
        const refusal = brokerError(failure);
        settle({
          settled: catalogUnavailable(refusal.retryable ?? true, refusal.code),
          notice: `Cloud brains are not listed: ${refusal.message}`,
        });
        return committedNames();
      }
      if (read.generation !== forgotten) return cloud.list(SUPERSEDED);
      const accepted = observeCredential(read, signedIn);
      if (!signedIn && !readFederatedMcpPointer(home)) {
        if (signIn === 'ask-again') signInOpened = undefined;
        if (interactive) signInOpened ??= openSignIn().catch(() => false);
        const opened = interactive && (await signInOpened);
        if (accepted && claim(read)) {
          recordSignOut(opened ? askedToSignIn : notSignedIn);
          return committedNames();
        }
        const standing = held().outcome;
        if (opened && standing.settled?.reach === 'signed-out' && !readFederatedMcpPointer(home))
          commitListed({ ...standing, notice: askedToSignIn });
        return committedNames();
      }
      if (!accepted) return committedNames();
      if (!signedIn) {
        if (!claim(read)) return committedNames();
        recordSignOut(needsRenewal);
        return committedNames();
      }
      const { source } = signedIn;
      principal = signedIn.subject;
      const { forwardToolCall, isCloudUnreachable, toolError } = await loadFederatedTools();
      let unreachable = false;
      const listUnreadable = () =>
        toolError('cloud-unavailable', 'The cloud brain list could not be read.', true);
      const listed = await forwardToolCall(
        authenticatedFetch(signedIn),
        cloudMcpUrl(signedIn.pointer.resource),
        { authorization: `Bearer ${signedIn.token}` },
        {
          tool: 'brains',
          readOnly: true,
          arguments: {},
          client: undefined,
          identity: resolveAgentIdentity(options.env ?? process.env, 'mcp'),
          signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
        },
        listUnreadable,
        listUnreadable,
        { updateAdvice: brainCliUpdateAdvice() },
      ).catch((error: unknown) => {
        unreachable = isCloudUnreachable(error);
        return undefined;
      });
      if (read.generation !== forgotten) return cloud.list(SUPERSEDED);
      const parsed = federatedBrainsOutputSchema.safeParse(listed?.structuredContent);
      const content = parsed.success ? parsed.data : undefined;
      const brains = content?.brains;
      if (!brains) {
        if (!claim(read)) return committedNames();
        if (unreachable) {
          commitListed(OFFLINE);
          return committedNames();
        }
        const answered = content?.error;
        commitListed(
          answered !== undefined
            ? {
                settled: catalogUnavailable(
                  answered.retryable !== false,
                  answered.code === 'client-outdated' ? answered.code : undefined,
                ),
                notice: `Cloud brains are not listed: ${CLOUD} answered: ${answered.message}`,
              }
            : listed === undefined
              ? {
                  settled: { reach: 'unavailable', retryable: true },
                  notice: `Cloud brains are not listed: ${CLOUD} could not be reached. Try again shortly.`,
                }
              : {
                  settled: { reach: 'unavailable', retryable: false },
                  notice: `Cloud brains are not listed: ${CLOUD} sent a brain list this version of OpenKnowledge cannot read, so trying again will not help. Tell the user to update OpenKnowledge.`,
                },
        );
        return committedNames();
      }
      const selection = selectionOf(signedIn);
      const entries = brains.flatMap((entry) => {
        const { qualifiedName: qualified, id, displayName, description } = entry;
        const slash = qualified.indexOf('/');
        if (slash <= 0) return [];
        const brain = {
          id: `${CLOUD_ID_PREFIX}${qualified}`,
          projectId: id,
          scope: qualified.slice(0, slash),
          name: qualified.slice(slash + 1),
          ...(displayName === undefined ? {} : { displayName }),
          ...(description ? { description } : {}),
        };
        return [[id, rememberSelection(brain, selection)] as const];
      });
      if (!claim(read)) return committedNames();
      byBrainId.clear();
      for (const [id, brain] of entries) byBrainId.set(id, brain);
      listedAt = Date.now();
      listedUnder = {
        ...source,
        ...(signedIn.selectionIdentity === undefined
          ? {}
          : { selectionIdentity: signedIn.selectionIdentity }),
      };
      lastListed = entries.map(([, brain]) => brain);
      commitListed({
        settled: { reach: 'online' },
        notice:
          brains.length === 0
            ? `Signed in to ${CLOUD}, but this account has no cloud brains yet. Tell the user to create one in ${CLOUD} or ask to be added to one.`
            : undefined,
      });
      reusable = { signIn: read.signIn, at: now() };
      return committedNames();
    },
    async callAccount(call) {
      const { toolError, wasNotSent } = await loadFederatedTools();
      const offline = () =>
        toolError(
          'cloud-offline',
          `${CLOUD} cannot be reached from this computer, so nothing ran. Retrying is safe once the connection is back.`,
          true,
        );
      const read = beginRead();
      const attempt: { key?: string | undefined } = {};
      let signedIn: Credential;
      try {
        signedIn = await credential(attempt);
      } catch (error) {
        const failure = failed(error, attempt);
        return failure.kind === 'offline'
          ? offline()
          : toolResult({ error: brokerError(failure, 'before-sending') });
      }
      if (!observeCredential(read, signedIn))
        return toolError(
          'cloud-unavailable',
          `The ${CLOUD} sign-in changed while this call was being prepared, so nothing ran. Retry.`,
          true,
        );
      if (!signedIn)
        return toolError('cloud-sign-in-required', localSignIn ?? notSignedInAdvice(), true);
      return callCloudApi(
        undefined,
        call,
        signedIn,
        signInRefusedFor(signedIn, toolError),
        (error) => (wasNotSent(error) ? offline() : undefined),
      );
    },
    async call(brain, call, callOptions) {
      const {
        cloudOffline,
        forwardToolCall,
        toolError,
        unknownProject: unknownBrain,
        wasNotSent,
      } = await loadFederatedTools();
      const qualified = brain.id.slice(CLOUD_ID_PREFIX.length);
      const brainId = brain.projectId;
      const offline = () =>
        cloudOffline(
          qualified,
          (brainId === undefined ? undefined : options.folderFor?.(brainId)) ?? {},
        );
      const refused = (
        error: unknown,
        attempt: { key?: string | undefined },
        stage?: 'before-sending',
      ) => {
        const failure = failed(error, attempt);
        if (failure.kind === 'offline') return offline();
        return toolResult({ error: brokerError(failure, stage) });
      };
      const signInRequired = () =>
        toolError('cloud-sign-in-required', localSignIn ?? notSignedInAdvice(), true);
      const read = beginRead();
      const attempt: { key?: string | undefined } = {};
      let signedIn: Credential;
      try {
        signedIn = await credential(attempt);
      } catch (error) {
        return refused(error, attempt, 'before-sending');
      }
      if (!observeCredential(read, signedIn)) return unknownBrain(qualified);
      if (!signedIn) {
        if (claim(read)) recordSignOut(attempt.key === undefined ? notSignedIn : needsRenewal);
        return signInRequired();
      }
      if (brainId === undefined || !isSafePathSegment(brainId))
        return cloud.unreachable?.() ? offline() : unknownBrain(qualified);
      const identity = signedIn.selectionIdentity;
      if (identity === undefined || selectedUnder.get(brain)?.identity !== identity)
        return unknownBrain(qualified);
      const scope = callOptions?.callerScope;
      const owner = scope && !scope.aborted ? scope : undefined;
      let reports = owner && reportsByCaller.get(owner);
      if (isLocalPathUpload(call.tool, call.arguments)) {
        if (owner && !reports) {
          reports = new Map();
          reportsByCaller.set(owner, reports);
        }
        return uploadFromPath(
          brainId,
          call,
          { ...signedIn, selectionIdentity: identity },
          { refused, signInRequired },
          reports,
        );
      }
      const signInRefused = signInRefusedFor(signedIn, toolError);
      if (isCloudMcpWithheldCall(call.tool, call.arguments))
        return callCloudApi(brainId, call, signedIn, signInRefused, (error) =>
          wasNotSent(error) ? offline() : undefined,
        );
      const accountOperation = accountCloudMcpOperation(call.tool, call.arguments);
      const result = await forwardToolCall(
        authenticatedFetch(signedIn),
        accountOperation !== undefined
          ? cloudMcpUrl(signedIn.pointer.resource)
          : cloudBrainMcpUrl(signedIn.pointer.resource, brainId),
        {
          authorization: `Bearer ${signedIn.token}`,
          ...forwardedTypeHeaders(call.identity),
        },
        { ...call, arguments: { ...call.arguments, brain: brainId } },
        () => {
          reusable = undefined;
          return unknownBrain(qualified);
        },
        signInRefused,
        { updateAdvice: brainCliUpdateAdvice() },
      ).catch((error: unknown) => {
        if (call.signal.aborted || !wasNotSent(error)) throw error;
        return offline();
      });
      if (
        accountOperation === 'brains_delete' &&
        result.isError !== true &&
        isPublicApiAnswerObject(result.structuredContent) &&
        result.structuredContent.brainId === brainId
      ) {
        options.onBrainDeleted?.(
          cloudBrainBaseUrl(new URL(signedIn.pointer.resource).origin, brainId),
        );
        if (sameSignIn(read) && listedUnder?.selectionIdentity === identity) {
          committed = ++started;
          byBrainId.delete(brainId);
          lastListed = lastListed.filter((entry) => entry.projectId !== brainId);
          commit(committedOutcome, signedIn.subject);
        }
      }
      if (
        call.tool === 'upload' &&
        result.isError === true &&
        owner &&
        !owner.aborted &&
        reports &&
        reportsByCaller.get(owner) === reports
      ) {
        const poll = uploadIdPoll.safeParse(call.arguments.op);
        const report = poll.success ? reports.get(poll.data.uploadId) : undefined;
        if (
          report?.changedPart !== undefined &&
          report.brainId === brain.projectId &&
          endedAfterChange.safeParse(result.structuredContent).success
        )
          return toolError(
            report.changedPart,
            'The file changed while it was sent, so it was not uploaded. Upload it again once it stops changing.',
            true,
          );
      }
      return result;
    },
  };
  return cloud;
}
