import { AGENT_READ_BUDGETS_MS } from '@inkeep/openknowledge-core/local-api';
import {
  classifyPublicApiError,
  PUBLIC_API_CLIENT_TIMEOUT_MS,
} from '@inkeep/openknowledge-core/public-api';
import {
  type AcpCatalogSuccess,
  ProblemDetailsSchema,
} from '@inkeep/openknowledge-core/schemas/api';
import { t } from '@lingui/core/macro';
import { agentHostUrl, desktopHostsAgents } from '@/lib/acp/agent-host';
import { withKnownSourceAgents } from '@/lib/acp/agent-source';
import type { AgentCatalog } from '@/lib/acp/catalog';
import { serverServesAgentThreads } from '@/lib/brain-capabilities';
import { connectLocalApi } from '@/lib/local-api-client';
import { warnUnreadablePublicApiResponse } from '@/lib/public-api-failure';
import { isPublicApiResourceMissing } from '../public-api-resource';
import { defineResource, type ResourceFetchContext, seconds } from '../resource';
import { ResourceError } from '../resource-error';
import { DIAGNOSTICS_AREA, retryAfterOf } from '../sources';

const AGENT_HOST_CATALOG_PATH = '/api/acp/catalog';

const HOST_WITHOUT_IN_APP_AGENTS: ReadonlySet<number> = new Set([404, 501]);

const NO_IN_APP_AGENTS: AgentCatalog = {
  agents: [],
  stale: false,
  maxThreads: 8,
  unavailable: true,
};

type AgentHostPhase = 'request' | 'body';

type AgentHostAnswer = { readonly read: true; readonly value: unknown } | { readonly read: false };

function readAnswer(body: string): AgentHostAnswer {
  try {
    return { read: true, value: JSON.parse(body) };
  } catch {
    return { read: false };
  }
}

function settledBefore<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function agentHostTransportFailure(
  context: ResourceFetchContext,
  error: unknown,
  phase: AgentHostPhase,
): unknown {
  if (context.signal.aborted) return error;
  const message =
    error instanceof DOMException && error.name === 'TimeoutError'
      ? t`The server didn't respond in time.`
      : phase === 'body'
        ? t`Connection dropped`
        : error instanceof Error
          ? error.message
          : String(error);
  return new ResourceError(message, { status: null, source: 'transport' }, { cause: error });
}

async function loadAgentHostCatalog(context: ResourceFetchContext): Promise<AgentCatalog> {
  const signal = AbortSignal.any([
    context.signal,
    AbortSignal.timeout(PUBLIC_API_CLIENT_TIMEOUT_MS),
  ]);
  let response: Response;
  let body: string;
  let phase: AgentHostPhase = 'request';
  try {
    const url = await settledBefore(agentHostUrl(AGENT_HOST_CATALOG_PATH), signal);
    if (url === null) return NO_IN_APP_AGENTS;
    response = await fetch(url, { method: 'GET', signal });
    phase = 'body';
    body = await response.text();
  } catch (error) {
    throw agentHostTransportFailure(context, error, phase);
  }
  const { status } = response;
  if (HOST_WITHOUT_IN_APP_AGENTS.has(status)) return NO_IN_APP_AGENTS;
  const answer = readAnswer(body);
  if (!response.ok) {
    const problem = answer.read ? ProblemDetailsSchema.safeParse(answer.value).data : undefined;
    throw new ResourceError(problem?.title ?? t`Server error (HTTP ${status})`, {
      status,
      source: 'api',
      retryAfterMs: retryAfterOf(response),
    });
  }
  if (!answer.read) {
    warnUnreadablePublicApiResponse(DIAGNOSTICS_AREA, `GET ${AGENT_HOST_CATALOG_PATH}`, status, []);
    throw new ResourceError(t`An unexpected error occurred.`, { status: null, source: 'client' });
  }
  return withKnownSourceAgents(answer.value as AcpCatalogSuccess);
}

async function loadLocalCatalog(context: ResourceFetchContext): Promise<AgentCatalog> {
  try {
    const api = await connectLocalApi({
      validation: 'except-outputs',
      timeoutMs: AGENT_READ_BUDGETS_MS.local_agents_catalog_get + 5_000,
    });
    if (api === undefined) return NO_IN_APP_AGENTS;
    return withKnownSourceAgents(
      await api.agents.catalog.get(undefined, { signal: context.signal }),
    );
  } catch (error) {
    if (context.signal.aborted) throw error;
    const { source, status } = classifyPublicApiError(error);
    if (isPublicApiResourceMissing(error)) return NO_IN_APP_AGENTS;
    throw new ResourceError(
      error instanceof Error ? error.message : String(error),
      { status: status ?? null, source },
      { cause: error },
    );
  }
}

export const agentCatalog = defineResource({
  name: 'agent-catalog',
  version: 1,
  scope: 'project',
  fresh: seconds(300),
  fetch: (context) => {
    if (desktopHostsAgents()) return loadAgentHostCatalog(context);
    if (!serverServesAgentThreads()) return Promise.resolve(NO_IN_APP_AGENTS);
    return loadLocalCatalog(context);
  },
});
