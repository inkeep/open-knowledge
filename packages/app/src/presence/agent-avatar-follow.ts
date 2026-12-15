import {
  followedAgentId,
  isPublishedAsFollowedAgent,
  isSameAgent,
  type PublishedAgent,
} from '@inkeep/openknowledge-core/types/awareness';
import { revealEditor } from '@/lib/reveal-editor';
import {
  type AgentFollowTarget,
  requestAgentFollow,
  stopFollowingAgent,
} from './follow-target-store';
import type { AgentParticipant } from './participant-model.ts';

function avatarWriter(participant: AgentParticipant): PublishedAgent {
  return {
    agentId: participant.agentId,
    threadId: participant.presence.threadId,
    principalId: participant.presence.principalId,
  };
}

export function isAgentAvatarFollowed(
  participant: AgentParticipant,
  agentTarget: AgentFollowTarget | null,
  ownPrincipalId: string | null,
): boolean {
  return (
    agentTarget !== null &&
    isPublishedAsFollowedAgent(avatarWriter(participant), agentTarget, ownPrincipalId)
  );
}

export function toggleAgentAvatarFollow(
  participant: AgentParticipant,
  name: string,
  agentTarget: AgentFollowTarget | null,
  ownPrincipalId: string | null,
  stopFollowingPerson: () => void,
): void {
  if (isAgentAvatarFollowed(participant, agentTarget, ownPrincipalId)) {
    stopFollowingAgent();
    return;
  }
  stopFollowingPerson();
  revealEditor();
  const writer = avatarWriter(participant);
  const agentId = followedAgentId(writer, ownPrincipalId);
  requestAgentFollow(
    isSameAgent(agentId, writer.agentId)
      ? { agentId, name, principalId: writer.principalId }
      : { agentId, name },
  );
}
