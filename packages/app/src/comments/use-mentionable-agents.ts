import { isAgentMentionId } from '@inkeep/openknowledge-core/comments-api';
import { desktopHostsAgents } from '@/lib/acp/agent-host';
import { isInAppAgentEnabled } from '@/lib/acp/agent-visibility';
import {
  type EnabledOverrides,
  getEnabledOverrides,
  useEnabledOverrides,
} from '@/lib/acp/enabled-agents';
import {
  getRegisteredAgentOptions,
  type RegisteredAgent,
  useRegisteredAgents,
} from '@/lib/acp/registered-agents';
import { isNoteWindow } from '@/lib/note-window-mode';

export interface MentionableAgent {
  readonly id: string;
  readonly name: string;
  readonly iconUrl?: string;
}

export function canStartCommentAgents(): boolean {
  return !isNoteWindow() && desktopHostsAgents();
}

export function useMentionableAgents(): readonly MentionableAgent[] {
  const canRun = canStartCommentAgents();
  const overrides = useEnabledOverrides();
  const registered = useRegisteredAgents();
  if (!canRun) return [];
  return mentionableAgents(registered, overrides);
}

export function listMentionableAgents(): readonly MentionableAgent[] {
  return mentionableAgents(getRegisteredAgentOptions(), getEnabledOverrides());
}

export function findMentionableAgent(agentId: string): MentionableAgent | null {
  return listMentionableAgents().find((agent) => agent.id === agentId) ?? null;
}

function mentionableAgents(
  registered: readonly RegisteredAgent[],
  overrides: EnabledOverrides,
): readonly MentionableAgent[] {
  return registered
    .filter(
      (agent) =>
        agent.source === 'registry' &&
        isAgentMentionId(agent.id) &&
        isInAppAgentEnabled(overrides, agent.source, agent.id, true, agent.supported),
    )
    .map((agent) => ({
      id: agent.id,
      name: agent.name,
      ...(agent.iconUrl !== undefined ? { iconUrl: agent.iconUrl } : {}),
    }));
}
