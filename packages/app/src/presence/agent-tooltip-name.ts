import type { AgentPresenceEntry } from '@inkeep/openknowledge-core/types/awareness';
import { GENERIC_AGENT_NAME } from '@inkeep/openknowledge-core/utils/identity';
import { t } from '@lingui/core/macro';
import type { ProseMessage } from '@/lib/named-message';
import { writerCreditLabel } from '@/lib/writer-credit-label';

const AGENT_DISPLAY_NAME: ReadonlyMap<string, string> = new Map([
  ['claude', 'Claude'],
  ['cursor', 'Cursor'],
  ['windsurf', 'Windsurf'],
  ['openai', 'Codex'],
  ['github', 'Copilot'],
  ['cline', 'Cline'],
  ['bot', 'Agent'],
]);

type ShownAgent = Pick<AgentPresenceEntry, 'displayName' | 'icon'>;

function knownAgentName({ displayName, icon }: ShownAgent): string | undefined {
  if (typeof displayName === 'string' && displayName.length > 0) return displayName;
  return AGENT_DISPLAY_NAME.get(icon);
}

export function agentTooltipName(presence: ShownAgent): string {
  return knownAgentName(presence) ?? t`Agent`;
}

export function agentPresenceLabel(
  presence: ShownAgent,
  ownerName: string | undefined,
): ProseMessage {
  if (ownerName === undefined) return agentTooltipName(presence);
  const actor = { name: knownAgentName(presence) ?? GENERIC_AGENT_NAME };
  return writerCreditLabel({ createdBy: { name: ownerName }, actor }, 'history');
}
