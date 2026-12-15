import {
  CONNECTION_TYPE_HEADER,
  parseConnectionType,
} from '@inkeep/openknowledge-core/client-version';
import {
  classifyPublicApiError,
  createPublicApiClient,
  isHeaderRepresentable,
  PUBLIC_API_CLIENT_TIMEOUT_MS,
  type PublicApiClientOptions,
  parseAgentIdentityHeaderValues,
  publicApiCallNotSent,
  retryAfterMs,
  SESSION_ID_HEADER,
  SESSION_NAME_HEADER,
  validateAgentConnectionId,
} from '@inkeep/openknowledge-core/public-api';
import { ORPCError } from '@orpc/server';
import type { WriterActor } from '../../../../identity/resolve-actor.ts';
import type { RunClientInfo } from '../../../../identity/run-binding.ts';
import { type RetryAdvice, withRetryAdvice } from '../../federated/failure.ts';
import type {
  FederatedApiCall,
  ForwardedAgentIdentity,
  ForwardedCreator,
  V1Binding,
} from './types.ts';

export interface InProcessBindingOptions {
  readonly host: (
    request: Request,
    mcpClient?: RunClientInfo,
    writer?: WriterActor,
    creator?: ForwardedCreator,
  ) => Promise<Response>;
  readonly served: ReadonlySet<string>;
  readonly identity?: ForwardedAgentIdentity;
  readonly creator?: ForwardedCreator;
}

type Procedure = (input: unknown, options: { signal: AbortSignal }) => Promise<unknown>;

const ADVICE_WITHOUT_RETRY_AFTER: Readonly<Partial<Record<number, RetryAdvice>>> = {
  429: { kind: 'unscheduled' },
  503: { kind: 'lasting' },
};

function answeredRetryAdvice(response: Response): RetryAdvice | undefined {
  const header = response.headers.get('retry-after');
  if (header === null) return ADVICE_WITHOUT_RETRY_AFTER[response.status];
  const seconds = Number(header);
  return Number.isInteger(seconds) && seconds >= 0 ? { kind: 'after', seconds } : undefined;
}

function identityHeaders(identity: ForwardedAgentIdentity | undefined): Record<string, string> {
  const connectionType = parseConnectionType(identity?.connectionType);
  const typeHeader: Record<string, string> =
    connectionType === undefined || connectionType === 'invalid'
      ? {}
      : { [CONNECTION_TYPE_HEADER]: connectionType };
  const connectionId = validateAgentConnectionId(identity?.connectionId);
  const parsed = parseAgentIdentityHeaderValues(undefined, identity?.agentName);
  const agentName = parsed.kind === 'named' ? parsed.agentName : undefined;
  return {
    ...typeHeader,
    ...(connectionId === null ? {} : { [SESSION_ID_HEADER]: connectionId }),
    ...(agentName === undefined || !isHeaderRepresentable(agentName)
      ? {}
      : { [SESSION_NAME_HEADER]: agentName }),
  };
}

export function forwardedIdentityHeaders(
  identity: ForwardedAgentIdentity | undefined,
  callIdentity: ForwardedAgentIdentity | undefined,
): Record<string, string> {
  return identityHeaders({
    connectionId: identity?.connectionId ?? callIdentity?.connectionId,
    agentName: identity?.agentName ?? callIdentity?.agentName,
    connectionType: identity?.connectionType ?? callIdentity?.connectionType,
  });
}

type ProcedureTransport = Pick<
  PublicApiClientOptions,
  'connection' | 'origin' | 'token' | 'headers'
> &
  Required<Pick<PublicApiClientOptions, 'fetch'>> &
  (
    | {
        readonly source: 'direct-brain';
        readonly basePath: NonNullable<PublicApiClientOptions['basePath']>;
      }
    | { readonly source: 'host' | 'direct-account'; readonly basePath?: never }
  );

function directRetryAdvice(
  response: Response,
  source: Exclude<ProcedureTransport['source'], 'host'>,
): Extract<RetryAdvice, { kind: 'after' | 'lasting' }> | undefined {
  const header = response.headers.get('retry-after');
  if (header === null)
    return source === 'direct-brain' && response.status === 503 ? { kind: 'lasting' } : undefined;
  const waitMs = retryAfterMs(header, Date.now());
  if (waitMs === undefined || waitMs <= 0) return undefined;
  const seconds = Math.ceil(waitMs / 1000);
  return Number.isSafeInteger(seconds) ? { kind: 'after', seconds } : undefined;
}

export function callApiProcedure(
  call: FederatedApiCall,
  { source, fetch, ...options }: ProcedureTransport,
): Promise<unknown> {
  let advice: RetryAdvice | undefined;
  const client = createPublicApiClient({
    ...options,
    validation: 'except-outputs',
    timeoutMs: source === 'host' ? PUBLIC_API_CLIENT_TIMEOUT_MS : undefined,
    fetch: async (url, init) => {
      const response = await fetch(url, init);
      advice = response.ok
        ? undefined
        : source === 'host'
          ? answeredRetryAdvice(response)
          : directRetryAdvice(response, source);
      return response;
    },
  });
  const procedure = call.path.reduce<unknown>(
    (node: unknown, segment: string) => (node as Record<string, unknown>)[segment],
    client,
  ) as Procedure;
  return procedure(call.input, { signal: call.signal }).catch((error: unknown) => {
    if (source !== 'host') {
      if (advice === undefined) throw error;
      const failure = classifyPublicApiError(error);
      const eligible =
        advice.kind === 'lasting'
          ? failure.defined && failure.source === 'api' && failure.kind === 'unavailable'
          : failure.kind === 'rate-limited' ||
            failure.kind === 'unavailable' ||
            (failure.source === 'gateway' && failure.kind === 'network');
      if (!eligible) throw error;
    }
    throw withRetryAdvice(error, advice);
  });
}

export function inProcessBinding({
  host,
  served,
  identity,
  creator,
}: InProcessBindingOptions): Required<V1Binding> {
  return {
    served,
    call: (call: FederatedApiCall) => {
      const headers = forwardedIdentityHeaders(identity, call.identity);
      const key = call.path.join('.');
      if (!served.has(key))
        return Promise.reject(
          publicApiCallNotSent(
            new ORPCError('NOT_FOUND', { message: `${key} is not served by this host.` }),
          ),
        );
      return callApiProcedure(call, {
        source: 'host',
        origin: 'http://project.local',
        connection: 'relay',
        headers,
        fetch: (url, init) =>
          host(new Request(url, init), call.identity?.mcpClient, call.identity?.writer, creator),
      });
    },
  };
}
