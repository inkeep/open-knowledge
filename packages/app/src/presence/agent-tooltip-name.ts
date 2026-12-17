import type { AgentPresenceEntry } from '@inkeep/openknowledge-core/types/awareness';
import { GENERIC_AGENT_NAME } from '@inkeep/openknowledge-core/utils/identity';
import { t } from '@lingui/core/macro';
import { isCloudHost } from '@/lib/brain-capabilities';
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
  const name = sentName(presence);
  if (ownerName !== undefined && isCloudHost())
    return writerCreditLabel({
      createdBy: { name: ownerName },
      actor: { name: name ?? GENERIC_AGENT_NAME },
    });
  if (name === undefined || name === GENERIC_AGENT_NAME) return agentTooltipName(presence);
  return writerCreditLabel({ createdBy: null, actor: { name } });
}
