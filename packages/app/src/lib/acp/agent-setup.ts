import { useHostsAgentChats } from '@/lib/acp/agent-host';
import { isDesktopPage } from '@/lib/brain-capabilities';
import { useShownBrain } from '@/lib/brain-scope';
import { type KeyboardShortcutId, matchesKeyboardShortcut } from '@/lib/keyboard-shortcuts';

export const AGENT_SETUP_SHORTCUT = 'open-ask-ai' satisfies KeyboardShortcutId;

export function isAgentSetupShortcut(event: KeyboardEvent): boolean {
  const mayTypeThroughAltGr = event.altKey;
  return !mayTypeThroughAltGr && matchesKeyboardShortcut(event, AGENT_SETUP_SHORTCUT);
}

export function useOffersAgentSetup(): boolean {
  const hostsChats = useHostsAgentChats();
  const cloudBrain = useShownBrain()?.kind === 'cloud';
  return cloudBrain && !hostsChats && !isDesktopPage();
}
