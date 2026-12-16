import { AGENT_READ_BUDGETS_MS } from '@inkeep/openknowledge-core/local-api';
import { classifyPublicApiError } from '@inkeep/openknowledge-core/public-api';
import { connectAgentHostApi, desktopHostsAgents } from '@/lib/acp/agent-host';
import { withKnownSourceAgents } from '@/lib/acp/agent-source';
import type { AgentCatalog } from '@/lib/acp/catalog';
import { serverServesAgentThreads } from '@/lib/brain-capabilities';
import { connectLocalApi } from '@/lib/local-api-client';
import { isPublicApiResourceMissing } from '../public-api-resource';
import { defineResource, type ResourceFetchContext, seconds } from '../resource';
import { ResourceError } from '../resource-error';
import { retryAfterOf } from '../sources';

const CATALOG_TIMEOUT_MS = AGENT_READ_BUDGETS_MS.local_agents_catalog_get + 5_000;

const NO_IN_APP_AGENTS: AgentCatalog = {
  agents: [],
  stale: false,
  registryUnreachable: false,
  maxThreads: 8,
  unavailable: true,
};

function settledBefore<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

async function loadCatalog(
  context: ResourceFetchContext,
  connect: typeof connectAgentHostApi,
): Promise<AgentCatalog> {
  const signal = AbortSignal.any([context.signal, AbortSignal.timeout(CATALOG_TIMEOUT_MS)]);
  let connected = false;
  let retryAfter: number | undefined;
  try {
    const api = await settledBefore(
      connect({
        validation: 'except-outputs',
        timeoutMs: CATALOG_TIMEOUT_MS,
        observe: (response) => {
          retryAfter = retryAfterOf(response);
        },
      }),
      signal,
    );
    if (api === undefined) return NO_IN_APP_AGENTS;
    connected = true;
    return withKnownSourceAgents(await api.agents.catalog.get(undefined, { signal }));
  } catch (error) {
    if (context.signal.aborted) throw error;
    const { source, status } = classifyPublicApiError(error);
    if (isPublicApiResourceMissing(error)) return NO_IN_APP_AGENTS;
    throw new ResourceError(
      error instanceof Error ? error.message : String(error),
      {
        status: status ?? null,
        source: connected ? source : 'transport',
        retryAfterMs: retryAfter,
      },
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
    if (desktopHostsAgents()) return loadCatalog(context, connectAgentHostApi);
    if (!serverServesAgentThreads()) return Promise.resolve(NO_IN_APP_AGENTS);
    return loadCatalog(context, connectLocalApi);
  },
});
