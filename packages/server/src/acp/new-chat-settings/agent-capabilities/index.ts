import { CODEX_AGENT_ID } from '@inkeep/openknowledge-core/acp/tool-call-input';
import { codexCapabilities } from './codex.ts';
import type { AgentCapabilities, AgentModelCatalog } from './types.ts';

export type { AgentCapabilities, AgentModelCandidate } from './types.ts';

const AGENT_CAPABILITIES: Readonly<Record<string, AgentCapabilities>> = {
  [CODEX_AGENT_ID]: codexCapabilities,
};

export function agentCapabilities(agentId: string): AgentCapabilities {
  return AGENT_CAPABILITIES[agentId] ?? {};
}

export function largestContextWindow(catalog: AgentModelCatalog): number | null {
  if (catalog.reason !== null) return null;
  let largest: number | null = null;
  for (const candidate of catalog.candidates) {
    for (const tokens of candidate.contextChoices) {
      if (largest === null || tokens > largest) largest = tokens;
    }
  }
  return largest;
}
