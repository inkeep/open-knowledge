import { readSnakeCaseEnumValue } from '@inkeep/openknowledge-core/public-api';
import {
  ACP_HARNESS_AVAILABILITIES,
  type AcpCatalogAgent,
  type AcpCatalogSuccess,
} from '@inkeep/openknowledge-core/schemas/api';

const AGENT_SOURCES = ['registry', 'custom'] as const;

export type AgentSource = (typeof AGENT_SOURCES)[number];

export function isAgentSource(value: unknown): value is AgentSource {
  return AGENT_SOURCES.some((source) => source === value);
}

export type CatalogAgent = AcpCatalogAgent & { readonly source: AgentSource };

function hasKnownSource(agent: AcpCatalogAgent): agent is CatalogAgent {
  return isAgentSource(agent.source);
}

export function withKnownSourceAgents(
  catalog: AcpCatalogSuccess,
): Omit<AcpCatalogSuccess, 'agents'> & { agents: CatalogAgent[] } {
  const leftOut = catalog.agents.filter((agent) => !hasKnownSource(agent));
  if (leftOut.length > 0) {
    console.warn('[agent-catalog] left out agents from a source this app cannot launch', {
      agents: leftOut.map(({ id, source }) => ({ id, source })),
    });
  }
  return { ...catalog, agents: catalog.agents.filter(hasKnownSource).map(withCurrentAvailability) };
}

function withCurrentAvailability(agent: CatalogAgent): CatalogAgent {
  if (!agent.harness) return agent;
  return {
    ...agent,
    harness: {
      ...agent.harness,
      availability:
        readSnakeCaseEnumValue(ACP_HARNESS_AVAILABILITIES, agent.harness.availability) ??
        agent.harness.availability,
    },
  };
}
