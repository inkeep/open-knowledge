import type { AgentPresenceEntry } from '@inkeep/openknowledge-core/types/awareness';
import { GENERIC_AGENT_NAME } from '@inkeep/openknowledge-core/utils/identity';
import { t } from '@lingui/core/macro';
import type { ProseMessage } from '@/lib/named-message';
import { writerCreditLabel } from '@/lib/writer-credit-label';

type ShownAgent = Pick<AgentPresenceEntry, 'displayName'>;

function sentName({ displayName }: ShownAgent): string | undefined {
  return (typeof displayName === 'string' && displayName) || undefined;
}

export function agentTooltipName(presence: ShownAgent): string {
  return sentName(presence) ?? t`Agent`;
}

export function agentPresenceLabel(
  presence: ShownAgent,
  ownerName: string | undefined,
): ProseMessage {
  if (ownerName === undefined) return agentTooltipName(presence);
  const actor = { name: sentName(presence) ?? GENERIC_AGENT_NAME };
  return writerCreditLabel({ createdBy: { name: ownerName }, actor });
}
