import { useDocumentAccess } from '@/editor/document-access';
import { useHostsAgentChats } from '@/lib/acp/agent-host';
import { useHasLocalFs } from '@/lib/brain-capabilities';

export function useEmptyTabOffersOnlyNewFile(): boolean {
  const servesLocalBrain = useHasLocalFs();
  const hostsAgentChats = useHostsAgentChats();
  const { canEdit } = useDocumentAccess();
  return !servesLocalBrain && (!hostsAgentChats || !canEdit);
}

export function useNewTabCreatesFile(): boolean {
  const { canEdit } = useDocumentAccess();
  return useEmptyTabOffersOnlyNewFile() && canEdit;
}
