import { useDocumentContext } from '@/editor/DocumentContext';
import { useHostsAgentChats } from '@/lib/acp/agent-host';

export function useAgentChatsAvailable(): boolean {
  const hostsAgentChats = useHostsAgentChats();
  const { readOnlyDocument } = useDocumentContext();
  return hostsAgentChats && readOnlyDocument === undefined;
}
