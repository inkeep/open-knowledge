import { useEffect, useSyncExternalStore } from 'react';
import { subscribeWindowReportTaken } from '@/lib/acp/agent-host';
import { detectedHarnessAgents, useHydrateRegisteredAgentMeta } from '@/lib/acp/catalog';
import { setDetectedRegisteredAgentSuggestions } from '@/lib/acp/registered-agents';
import { isDesktopPage } from '@/lib/brain-capabilities';
import { queryClient } from '@/lib/data/query-client';
import { readAgain } from '@/lib/data/read-again';
import { resourceFamilyKey } from '@/lib/data/resource';
import { agentCatalog } from '@/lib/data/resources/agent-catalog';
import {
  isAgentThreadCapabilityPending,
  subscribeToServerCapabilities,
} from '@/lib/server-capabilities-store';

export function AcpHarnessAgentDetection() {
  const pending = useSyncExternalStore(
    subscribeToServerCapabilities,
    isAgentThreadCapabilityPending,
    isAgentThreadCapabilityPending,
  );
  return pending && !isDesktopPage() ? null : <AgentCatalogObserver />;
}

function AgentCatalogObserver() {
  const catalog = useHydrateRegisteredAgentMeta();

  useEffect(
    () =>
      subscribeWindowReportTaken(
        () => void readAgain(queryClient, { queryKey: resourceFamilyKey(agentCatalog) }),
      ),
    [],
  );

  useEffect(() => {
    const suggestions = detectedHarnessAgents(catalog?.agents ?? []).map((agent) => ({
      source: agent.source,
      id: agent.id,
      name: agent.name,
      featured: agent.featured,
      ...(agent.iconUrl != null ? { iconUrl: agent.iconUrl } : {}),
    }));
    setDetectedRegisteredAgentSuggestions(suggestions);
    return () => setDetectedRegisteredAgentSuggestions([]);
  }, [catalog]);

  return null;
}
