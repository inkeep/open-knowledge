import { useEffect } from 'react';
import { subscribeWindowReportTaken } from '@/lib/acp/agent-host';
import {
  detectedHarnessAgents,
  useAgentCatalogEnabled,
  useAgentCatalogQuery,
} from '@/lib/acp/catalog';
import { setDetectedRegisteredAgentSuggestions } from '@/lib/acp/registered-agents';
import { queryClient } from '@/lib/data/query-client';
import { readAgain } from '@/lib/data/read-again';
import { resourceFamilyKey } from '@/lib/data/resource';
import { agentCatalog } from '@/lib/data/resources/agent-catalog';

export function AcpHarnessAgentDetection() {
  const enabled = useAgentCatalogEnabled();
  const catalog = useAgentCatalogQuery(enabled);

  useEffect(
    () =>
      subscribeWindowReportTaken(
        () => void readAgain(queryClient, { queryKey: resourceFamilyKey(agentCatalog) }),
      ),
    [],
  );

  useEffect(() => {
    const suggestions = detectedHarnessAgents(catalog.data?.agents ?? []).map((agent) => ({
      source: agent.source,
      id: agent.id,
      name: agent.name,
      featured: agent.featured,
      ...(agent.iconUrl != null ? { iconUrl: agent.iconUrl } : {}),
    }));
    setDetectedRegisteredAgentSuggestions(suggestions);
    return () => setDetectedRegisteredAgentSuggestions([]);
  }, [catalog.data]);

  return null;
}
