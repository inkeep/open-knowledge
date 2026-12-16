import type { AcpCatalogSuccess } from '@inkeep/openknowledge-core/schemas/api';
import { useEffect } from 'react';
import { useServerServesAgentThreads } from '@/lib/brain-capabilities';
import { useResourceQuery } from '@/lib/data/resource';
import { agentCatalog } from '@/lib/data/resources/agent-catalog';
import { desktopHostsAgents } from './agent-host';
import type { CatalogAgent } from './agent-source';
import { forgetUnlistedCustomAgents, hydrateRegisteredAgentMeta } from './registered-agents';

export function isHarnessDetected(agent: CatalogAgent): boolean {
  if (!agent.supported) return false;
  return agent.harness?.availability === 'present' || agent.harness?.credentials === 'present';
}

export function detectedHarnessAgents(agents: readonly CatalogAgent[]): CatalogAgent[] {
  const priority = ['claude-acp', 'codex-acp', 'cursor', 'opencode'];
  const rank = (id: string): number => {
    const i = priority.indexOf(id);
    return i === -1 ? priority.length : i;
  };
  return agents.filter(isHarnessDetected).sort((a, b) => rank(a.id) - rank(b.id));
}

export function harnessPresenceRank(agent: CatalogAgent): number {
  if (agent.harness?.credentials === 'present') return 0;
  return agent.harness?.availability === 'not_found' ? 1 : 0;
}

export interface AgentCatalog extends Omit<AcpCatalogSuccess, 'agents'> {
  readonly agents: CatalogAgent[];
  readonly unavailable?: boolean;
}

let lastLoggedCatalogError: unknown = null;

export function useAgentCatalogQuery(enabled = true) {
  const query = useResourceQuery(agentCatalog, { enabled });
  const { error } = query;
  useEffect(() => {
    if (error == null || error === lastLoggedCatalogError) return;
    lastLoggedCatalogError = error;
    console.error('[acp-catalog] agent catalog request failed', error);
  }, [error]);
  return query;
}

export function useAgentCatalogEnabled(): boolean {
  const servesAgentThreads = useServerServesAgentThreads();
  return servesAgentThreads || desktopHostsAgents();
}

export function useHydrateRegisteredAgentMeta(): AgentCatalog | undefined {
  const enabled = useAgentCatalogEnabled();
  const { data } = useAgentCatalogQuery(enabled);

  const agents = data?.agents;
  const unavailable = data?.unavailable === true;
  useEffect(() => {
    if (!agents) return;
    if (!unavailable) forgetUnlistedCustomAgents(agents);
    hydrateRegisteredAgentMeta(
      agents.map((agent) => ({
        source: agent.source,
        id: agent.id,
        name: agent.name,
        supported: agent.supported,
        featured: agent.featured,
        ...(agent.iconUrl != null ? { iconUrl: agent.iconUrl } : {}),
      })),
    );
  }, [agents, unavailable]);
  return data;
}
