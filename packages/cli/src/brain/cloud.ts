import {
  AGENT_ASKS_USER,
  type FederatedMcpPointer,
  readFederatedMcpPointer,
} from '@inkeep/openknowledge-core/brain-discovery';
import {
  agentConnectionType,
  CONNECTION_TYPE_HEADER,
} from '@inkeep/openknowledge-core/client-version';
import { describeCloudError } from '@inkeep/openknowledge-core/cloud-auth';
import { cloudBrainBaseUrl } from '@inkeep/openknowledge-core/cloud-brain-url';
import {
  allowsCloudContentScheme,
  CLOUD_CONTENT_ORIGIN_PATH,
  cloudMcpUrl,
  parseCloudContentOrigin,
} from '@inkeep/openknowledge-core/cloud-constants';
import {
  CLOUD_SIGN_IN_FILE_ENV,
  type CloudTokenResult,
  requestCloudTokenResult,
  unsafeSignInSocketMessage,
} from '@inkeep/openknowledge-core/cloud-token-client';
import { DESKTOP_PRODUCTS } from '@inkeep/openknowledge-core/constants/product';
import type { ErrorName } from '@inkeep/openknowledge-core/public-api';
import type { AppCloudToken } from '@inkeep/openknowledge-core/server';
import type { BrainHrefBase } from '@inkeep/openknowledge-core/utils/asset-href';
import { isCloudMcpWithheldCall } from '@inkeep/openknowledge-server/brain-cloud-api-tools';
import {
  type CallToolResult,
  cloudBrain,
  cloudOffline,
  type FederatedBrain,
  FederatedBrainError,
  type ForwardedToolCall,
  forwardToolCall,
  isCloudUnreachable,
  parseCloudBrains,
  requestCloudBrainList,
  toolError,
  toolResult,
  unknownProject,
  wasNotSent,
} from '@inkeep/openknowledge-server/brain-forwarding';
import type { GatewayStart } from '../background-host/host/gateway-client.ts';
import { isCredentialStoreFailure, printableCause } from '../commands/command-error.ts';
import {
  cliCloudStateDirectory,
  peekCliCloudPointer,
  readCliCloudPointer,
} from '../commands/pointer.ts';
import type { DiscoveryCatalog } from '../integrations/discovery-skill-index.ts';
import {
  BLOCKED_STATUS_MESSAGE,
  blockedConnection,
  blockedConnectionError,
  blockedConnectionMessage,
  UNSAFE_SIGN_IN_SOCKET_MESSAGE,
} from './connection-errors.ts';
import {
  DownloadConfigurationError,
  downloadFilesRead,
  type FileDownloadAccess,
  saveReadFile,
} from './files-read.ts';
import {
  type AgentEnvironment,
  publicForwardedAgentIdentityHeaders,
  resolveAgentIdentity,
  unrepresentableIdentityMessage,
} from './identity.ts';
import { brainCliProduct, brainCliUpdateAdvice } from './running-product.ts';
import {
  appNotRunning,
  appSignInAdvice,
  cliLoginAdvice,
  notSignedIn,
  signInNotInChat,
  signInOpened,
} from './sign-in-advice.ts';
import { catalogAccount, tokenSubject } from './token-subject.ts';

type CliCloudAuth = {
  token(resource: string): Promise<AppCloudToken | undefined>;
};

const cliSignIn = () =>
  `This CLI has no usable sign-in for this Cloud server. ${appSignInAdvice()} ${cliLoginAdvice()}`;
const TOKEN_SKEW_MS = 5_000;

const UNWRITABLE_CODES = new Set(['EACCES', 'EPERM', 'EROFS']);
const SQLITE_UNWRITABLE_CODES = new Set([3, 8, 14]);

function errorCode(error: unknown): unknown {
  return error instanceof Error && 'code' in error ? error.code : undefined;
}

function unwritable(error: unknown): boolean {
  const code = errorCode(error);
  if (typeof code === 'string' && UNWRITABLE_CODES.has(code)) return true;
  return (
    code === 'ERR_SQLITE_ERROR' &&
    error instanceof Error &&
    'errcode' in error &&
    typeof error.errcode === 'number' &&
    SQLITE_UNWRITABLE_CODES.has(error.errcode & 0xff)
  );
}

export function cliSignInUnavailable(home: string, error: unknown): FederatedBrainError {
  const unavailable = (message: string, retryable: boolean) =>
    new FederatedBrainError({ code: 'cloud-cli-auth-unavailable', message, retryable });
  if (error instanceof Error && error.name === 'CliAuthBusyError')
    return unavailable(
      'Another CLI sign-in is still waiting for a browser, so this CLI could not read its saved Cloud sign-in. Finish or cancel that sign-in, then retry; an agent should ask the user.',
      true,
    );
  const cause = printableCause(error);
  const cloudCode = describeCloudError(error).code;
  if (cloudCode === 'cloud-unreachable')
    return unavailable(
      `The CLI could not reach ${DESKTOP_PRODUCTS.cloud.productName} to read its saved sign-in, so nothing ran. Retry once Cloud can be reached. Cause: ${cause}`,
      true,
    );
  if (cloudCode === 'token-refresh-failed')
    return unavailable(
      `${DESKTOP_PRODUCTS.cloud.productName} could not renew the CLI's saved sign-in just now, so nothing ran. Retry shortly. Cause: ${cause}`,
      true,
    );
  if (unwritable(error))
    return unavailable(
      `The CLI could not read its saved Cloud sign-in because its state folder \`${cliCloudStateDirectory(home)}\` is not writable here, so nothing ran. An agent can use the ${DESKTOP_PRODUCTS.cloud.productName} MCP tools instead of this CLI. Making that folder writable is the user's step, so an agent should ask the user rather than change its permissions. Cause: ${cause}`,
      false,
    );
  if (isCredentialStoreFailure(error))
    return unavailable(
      `The CLI could not reach the system credential store that holds its saved Cloud sign-in, so nothing ran. ${appSignInAdvice()} Otherwise the credential store must be available to this process. ${AGENT_ASKS_USER} Cause: ${cause}`,
      false,
    );
  return unavailable(
    `The CLI could not read its saved Cloud sign-in, so nothing ran. ${appSignInAdvice()} ${cliLoginAdvice()} Cause: ${cause}`,
    true,
  );
}

function appTokenFailure(
  kind: Exclude<CloudTokenResult['kind'], 'token' | 'blocked' | 'permission-denied'>,
): { readonly message: string; readonly retryable: boolean } {
  const app = `The ${brainCliProduct().productName} app`;
  switch (kind) {
    case 'no-app':
      return { message: appNotRunning(), retryable: true };
    case 'signed-out':
      return { message: notSignedIn(), retryable: true };
    case 'renewal-failed':
      return {
        message: `${app} could not renew its sign-in just now (renewal-failed), so nothing ran. Retry shortly; if it keeps failing, sign in again in the app.`,
        retryable: true,
      };
    case 'bad-request':
      return {
        message: `This sign-in request was rejected as invalid (bad-request), so nothing ran. The Cloud server it names may not be one the ${brainCliProduct().productName} app signs in to. Retrying the same request will not help.`,
        retryable: false,
      };
    case 'timeout':
    case 'unavailable':
    case 'invalid-response':
      return {
        message: `${app} did not provide sign-in (${kind}), so nothing ran. Retry shortly; if it keeps failing, \`${brainCliProduct().cliCommandName} ps\` shows whether its background process is running.`,
        retryable: true,
      };
  }
}

export type AppTokenRefusalKind = Exclude<CloudTokenResult['kind'], 'token' | 'no-app'>;

export function appStatusRemedy(kind: AppTokenRefusalKind): string {
  const app = `The ${brainCliProduct().productName} app`;
  switch (kind) {
    case 'blocked':
      return blockedConnectionMessage(process.env, 'app', BLOCKED_STATUS_MESSAGE);
    case 'permission-denied':
      return unsafeSignInSocketMessage('sent');
    case 'signed-out':
      return `${app} is running but not signed in, so commands cannot use its sign-in. Sign in in the app.`;
    case 'renewal-failed':
      return `${app} could not renew its sign-in just now. Commands retry it; if it keeps failing, sign in again in the app.`;
    case 'bad-request':
      return `${app} rejected the sign-in request as invalid. The Cloud server it names may not be one the app signs in to, so checking again will not help.`;
    case 'timeout':
    case 'unavailable':
    case 'invalid-response':
      return `${app} did not provide its sign-in (${kind}). Check again shortly; if it keeps failing, \`${brainCliProduct().cliCommandName} ps\` shows whether its background process is running.`;
  }
}

export function appTokenRefusal(
  kind: Exclude<CloudTokenResult['kind'], 'token'>,
  env?: AgentEnvironment,
): { readonly code: ErrorName; readonly message: string; readonly retryable: boolean } {
  switch (kind) {
    case 'blocked':
      return {
        code: 'local-connection-blocked',
        message: blockedConnectionMessage(env),
        retryable: false,
      };
    case 'permission-denied':
      return {
        code: 'cloud-token-permission-denied',
        message: UNSAFE_SIGN_IN_SOCKET_MESSAGE,
        retryable: false,
      };
    default:
      return { code: `cloud-token-${kind}`, ...appTokenFailure(kind) };
  }
}

export async function standaloneCliSignIn(
  home: string,
  cliAuth: () => Promise<CliCloudAuth>,
  options: { readonly audience?: string; readonly onUnreadable?: (error: unknown) => void } = {},
): Promise<
  | { readonly pointer: FederatedMcpPointer; readonly token: string; readonly expiresAt: number }
  | undefined
> {
  let pointer: FederatedMcpPointer | undefined;
  try {
    pointer = readCliCloudPointer(home);
  } catch (error) {
    options.onUnreadable?.(error);
    return undefined;
  }
  if (!pointer) return undefined;
  const token = await (await cliAuth()).token(options.audience ?? pointer.resource);
  return token && token.expiresAt > Date.now() + TOKEN_SKEW_MS
    ? { pointer, token: token.token, expiresAt: token.expiresAt }
    : undefined;
}

export function createAppCloudBrains(options: {
  readonly home: string;
  readonly fetch?: typeof fetch;
  readonly tokenTimeoutMs?: number;
  readonly cliAuth?: CliCloudAuth;
  readonly env?: AgentEnvironment;
  readonly onListed?: (catalog: DiscoveryCatalog) => void | Promise<void>;
  readonly start?: () => Promise<GatewayStart>;
  readonly openSignIn?: () => Promise<boolean>;
}) {
  const send = options.fetch ?? fetch;
  const agentEnv = options.env ?? process.env;
  let cliAuth = options.cliAuth;
  const standaloneAuth = async (): Promise<CliCloudAuth> => {
    cliAuth ??= (await import('../commands/cli-auth.ts')).createCliCloudAuth(options.home);
    return cliAuth;
  };
  const cliPointer = () => peekCliCloudPointer(options.home);
  const pointer = () => readFederatedMcpPointer(options.home) ?? cliPointer();
  let cached: (ReturnType<typeof parseCloudBrains> & { readonly resource: string }) | undefined;
  const notifyListed = async (
    catalog: DiscoveryCatalog | ((account: string) => DiscoveryCatalog),
    principal?: string,
  ) => {
    if (options.onListed === undefined) return;
    const selected = pointer();
    try {
      await options.onListed(
        typeof catalog !== 'function'
          ? catalog
          : selected
            ? catalog(catalogAccount(selected, principal))
            : { kind: 'signed-out' },
      );
    } catch {}
  };
  const appToken = async (resource: string) => {
    const request = () =>
      requestCloudTokenResult(options.home, resource, {
        timeoutMs: options.tokenTimeoutMs,
        env: agentEnv,
      });
    const result = await request();
    if (result.kind !== 'no-app' || options.start === undefined) return result;
    const started = await options.start();
    if (started.kind === 'failed')
      throw new FederatedBrainError(
        started.code === 'older'
          ? { code: 'server-outdated', message: started.cause, retryable: false }
          : {
              code: started.code === 'blocked' ? 'local-connection-blocked' : 'gateway-unavailable',
              message: started.cause,
              retryable: started.code !== 'blocked' && started.code !== 'refused',
            },
      );
    return request();
  };
  let signInOpening: Promise<boolean> | undefined;
  const signedOut = async (code: 'cloud-sign-in-required' | 'cloud-token-signed-out') => {
    const { openSignIn } = options;
    if (openSignIn !== undefined) signInOpening ??= openSignIn().catch(() => false);
    return new FederatedBrainError({
      code,
      message: (await signInOpening) === true ? signInOpened() : notSignedIn(),
      retryable: true,
    });
  };
  const credential = async (audience?: string) => {
    const appPointer = readFederatedMcpPointer(options.home);
    const selected = appPointer ?? cliPointer();
    if (!selected) throw await signedOut('cloud-sign-in-required');
    const resource = audience ?? selected.resource;
    if (appPointer) {
      const result = await appToken(resource);
      if (result.kind === 'signed-out') throw await signedOut('cloud-token-signed-out');
      if (
        result.kind === 'blocked' &&
        agentEnv[CLOUD_SIGN_IN_FILE_ENV] &&
        resource === selected.resource
      )
        throw new FederatedBrainError({
          code: 'cloud-token-unavailable',
          message: signInNotInChat(),
          retryable: true,
        });
      if (result.kind !== 'token')
        throw new FederatedBrainError(appTokenRefusal(result.kind, agentEnv));
      return {
        resource,
        token: result.token,
        expiresAt: result.expiresAt,
        source: 'app' as const,
      };
    }
    let standalone: Awaited<ReturnType<typeof standaloneCliSignIn>>;
    try {
      standalone = await standaloneCliSignIn(options.home, standaloneAuth, { audience: resource });
    } catch (error) {
      throw cliSignInUnavailable(options.home, error);
    }
    if (!standalone)
      throw new FederatedBrainError({
        code: 'cloud-cli-sign-in-required',
        message: cliSignIn(),
        retryable: true,
      });
    return {
      resource,
      token: standalone.token,
      expiresAt: standalone.expiresAt,
      source: 'cli' as const,
    };
  };
  const brainHref = async (
    brain: FederatedBrain,
  ): Promise<{ readonly resource: string; readonly brain: BrainHrefBase } | undefined> => {
    const selected = pointer();
    if (!selected) return undefined;
    if (!cached) await cloud.list({ fresh: false });
    for (const [id, entry] of cached?.byProjectId ?? []) {
      if (entry.id === brain.id)
        return {
          resource: selected.resource,
          brain: { base: cloudBrainBaseUrl(new URL(selected.resource).origin, id), brainId: id },
        };
    }
    return undefined;
  };
  const tokenForResource = async (resource: string) => {
    const signedIn = await credential();
    return signedIn.resource === resource ? signedIn.token : undefined;
  };
  const openTarget = async (brain: FederatedBrain) => {
    const found = await brainHref(brain);
    return found === undefined ? undefined : { target: found.brain.base };
  };
  const fileAccess = async (brain: FederatedBrain): Promise<FileDownloadAccess> => {
    try {
      const found = await brainHref(brain);
      if (found === undefined)
        return {
          ok: false,
          message: 'Cloud no longer lists this brain for this sign-in.',
          retryable: false,
        };
      const token = await tokenForResource(found.resource);
      if (token === undefined)
        return {
          ok: false,
          message: 'Cloud sign-in changed while the download was starting. Run it again.',
          retryable: true,
        };
      return { ok: true, brain: found.brain, token };
    } catch (error) {
      if (!(error instanceof FederatedBrainError)) throw error;
      return { ok: false, message: error.detail.message, retryable: error.detail.retryable };
    }
  };
  const saveFilesRead = (brain: FederatedBrain, result: CallToolResult, signal: AbortSignal) =>
    downloadFilesRead(result, { access: () => fileAccess(brain), fetch: send, signal });
  const saveReadFileTo = (
    brain: FederatedBrain | undefined,
    result: CallToolResult,
    file: string,
    signal: AbortSignal,
    version?: string,
  ) =>
    saveReadFile(
      result,
      file,
      {
        access: async () =>
          brain
            ? fileAccess(brain)
            : {
                ok: false,
                message: 'Cloud returned no download link for this shared file.',
                retryable: false,
              },
        linkPolicy: {
          accepts: async (url) => {
            const selected = pointer();
            if (!selected) return false;
            const origin = new URL(selected.resource);
            if (!allowsCloudContentScheme({ content: url, deployment: origin })) return false;
            const timeout = AbortSignal.timeout(8_000);
            const requestSignal = AbortSignal.any([signal, timeout]);
            let response: Response;
            try {
              response = await send(new URL(CLOUD_CONTENT_ORIGIN_PATH, origin), {
                redirect: 'manual',
                signal: requestSignal,
              });
            } catch {
              signal.throwIfAborted();
              throw new DownloadConfigurationError(
                timeout.aborted
                  ? 'Cloud download configuration request timed out. Try again later.'
                  : 'Cloud download configuration could not be reached. Try again later.',
                true,
              );
            }
            if (!response.ok)
              throw new DownloadConfigurationError(
                `Cloud download configuration returned HTTP ${response.status}${response.status >= 300 && response.status < 400 ? '; redirects are not permitted' : ''}.`,
                response.status === 408 || response.status === 429 || response.status >= 500,
              );
            let raw: unknown;
            try {
              raw = await response.json();
            } catch (error) {
              signal.throwIfAborted();
              if (timeout.aborted)
                throw new DownloadConfigurationError(
                  'Cloud download configuration request timed out. Try again later.',
                  true,
                );
              throw new DownloadConfigurationError(
                error instanceof SyntaxError
                  ? 'Cloud download configuration is not valid JSON.'
                  : 'Cloud download configuration response was interrupted. Try again later.',
                !(error instanceof SyntaxError),
              );
            }
            signal.throwIfAborted();
            const config = parseCloudContentOrigin(raw, origin);
            if (config === null)
              throw new DownloadConfigurationError(
                'Cloud download configuration has no valid HTTPS origin.',
                false,
              );
            return config.origin === url.origin;
          },
        },
        fetch: send,
        signal,
      },
      version,
    );
  const signInRefused = (source: 'app' | 'cli') =>
    toolError(
      'cloud-sign-in-refused',
      source === 'cli'
        ? `Cloud refused this CLI sign-in (HTTP 401). ${cliLoginAdvice()}`
        : `Cloud refused this computer’s sign-in (HTTP 401). Open ${brainCliProduct().productName} and sign in, then retry.`,
      true,
    );
  const unsentAnswer = (brain: FederatedBrain | undefined, error: unknown) => {
    if (blockedConnection(error)) return blockedConnectionError(agentEnv, 'cloud');
    if (wasNotSent(error))
      return cloudOffline(brain ? `${brain.scope}/${brain.name}` : 'this Cloud brain');
    return undefined;
  };
  const callCloudApi = async (brain: FederatedBrain | undefined, call: ForwardedToolCall) => {
    const identity = publicForwardedAgentIdentityHeaders(call.identity);
    if (identity.kind === 'unrepresentable')
      return toolError('invalid-identity', unrepresentableIdentityMessage(identity), false);
    const brainId =
      brain &&
      (brain.projectId ??
        (await cloud.list({ fresh: false })).find(
          (listed) => listed.scope === brain.scope && listed.name === brain.name,
        )?.projectId);
    if (brain !== undefined && brainId === undefined)
      return unknownProject(`${brain.scope}/${brain.name}`);
    const access = brainId === undefined ? cloud.api() : undefined;
    const signedIn = access ? await access.credential() : await credential();
    const { callCloudApiTool } = await import('./api-call.ts');
    return callCloudApiTool(call.tool, call.arguments, call.signal, {
      resource: access?.origin ?? signedIn.resource,
      brainId,
      token: signedIn.token,
      headers: identity.headers,
      fetch: send,
      refused: () => signInRefused(signedIn.source),
      unsent: (error) => unsentAnswer(brain, error),
    });
  };
  const cloud = {
    credential,
    saveFilesRead,
    saveReadFile: saveReadFileTo,
    configured: () => pointer() !== undefined,
    api() {
      const selected = pointer();
      if (!selected) return undefined;
      const audience = `${new URL(selected.issuer).origin}/v1`;
      return {
        origin: new URL(selected.resource).origin,
        credential: () => credential(audience),
      };
    },
    owns: (brain: FederatedBrain) => brain.id.startsWith('cloud:'),
    qualified: cloudBrain,
    async list(listOptions: { readonly fresh: boolean }) {
      if (cached && !listOptions.fresh) return cached.projects;
      let signedIn: Awaited<ReturnType<typeof credential>>;
      try {
        signedIn = await credential();
      } catch (error) {
        const saved =
          error instanceof FederatedBrainError && error.detail.code === 'cloud-token-no-app'
            ? (await import('./saved-cloud-brains.ts')).savedCloudBrains(options.home)
            : undefined;
        if (saved !== undefined) return saved;
        await notifyListed(
          error instanceof FederatedBrainError && error.detail.code === 'cloud-sign-in-required'
            ? { kind: 'signed-out' }
            : (account) => ({ kind: 'incomplete', account }),
        );
        throw error;
      }
      try {
        cached = {
          ...parseCloudBrains(
            await requestCloudBrainList(
              send,
              signedIn,
              agentConnectionType(agentEnv, 'cli'),
              AbortSignal.timeout(10_000),
              {
                boundedErrors: true,
                ...(signedIn.source === 'cli'
                  ? { refusedMessage: `Cloud refused this CLI sign-in. ${cliLoginAdvice()}` }
                  : {}),
                updateAdvice: brainCliUpdateAdvice(),
                identity: resolveAgentIdentity(agentEnv, 'cli'),
              },
            ),
            { strict: true },
          ),
          resource: signedIn.resource,
        };
        const listed = cached.projects;
        const principal = tokenSubject(signedIn.token);
        await notifyListed(
          (account) => ({
            kind: 'complete',
            account,
            projects: listed.map((brain) => ({
              ...(brain.projectId !== undefined ? { id: brain.projectId } : {}),
              name: brain.name,
              qualifiedName: `${brain.scope}/${brain.name}`,
              ...(brain.description ? { description: brain.description } : {}),
            })),
          }),
          principal,
        );
        return listed;
      } catch (error) {
        await notifyListed(
          (account) => ({ kind: 'incomplete', account }),
          tokenSubject(signedIn.token),
        );
        if (error instanceof FederatedBrainError) throw error;
        if (blockedConnection(error))
          throw new FederatedBrainError({
            code: 'local-connection-blocked',
            message: blockedConnectionMessage(agentEnv, 'cloud'),
            retryable: false,
          });
        if (isCloudUnreachable(error))
          throw new FederatedBrainError({
            code: 'cloud-offline',
            message:
              'OpenKnowledge Cloud cannot be reached from this computer. Local brains still work; retry when the connection is back.',
            retryable: true,
          });
        throw new FederatedBrainError({
          code: 'cloud-unavailable',
          message: 'Cloud could not be reached. Check the connection and retry.',
          retryable: true,
        });
      }
    },
    openTarget,
    async bound(id: string) {
      if (!cached) await this.list({ fresh: false });
      return cached?.byProjectId.get(id);
    },
    async call(brain: FederatedBrain | undefined, call: ForwardedToolCall) {
      try {
        if (isCloudMcpWithheldCall(call.tool, call.arguments))
          return await callCloudApi(brain, call);
        const signedIn = await credential();
        const result = await forwardToolCall(
          send,
          cloudMcpUrl(signedIn.resource),
          {
            authorization: `Bearer ${signedIn.token}`,
            [CONNECTION_TYPE_HEADER]: agentConnectionType(agentEnv, 'cli'),
          },
          call,
          () =>
            brain
              ? unknownProject(`${brain.scope}/${brain.name}`)
              : toolError(
                  'cloud-unavailable',
                  'Cloud could not be reached. Check the connection and retry.',
                  true,
                ),
          () => signInRefused(signedIn.source),
          { boundedErrors: true, updateAdvice: brainCliUpdateAdvice() },
        );
        return call.tool === 'exec' && brain
          ? await saveFilesRead(brain, result, call.signal)
          : result;
      } catch (error) {
        if (call.signal.aborted) throw error;
        if (error instanceof FederatedBrainError) return toolResult({ error: error.detail });
        const unsent = unsentAnswer(brain, error);
        if (unsent !== undefined) return unsent;
        return toolError(
          'cloud-request-interrupted',
          'The Cloud connection was interrupted and the command may have run. Inspect the brain result or history before retrying.',
          false,
        );
      }
    },
  };
  return cloud;
}
