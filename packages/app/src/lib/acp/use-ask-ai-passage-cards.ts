import { useHostsAgentChats } from '@/lib/acp/agent-host';
import { isNoteWindow } from '@/lib/note-window-mode';

export function useAskAiPassageCards(): boolean {
  const hostsAgentChats = useHostsAgentChats();
  return !isNoteWindow() && hostsAgentChats;
}
