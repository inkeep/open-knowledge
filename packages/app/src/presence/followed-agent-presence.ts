import {
  type AgentPresenceEntry,
  isPresenceSentinelDocName,
  isPublishedAsFollowedAgent,
} from '@inkeep/openknowledge-core/types/awareness';
import { sanitizeDocName } from '@/components/acp/follow-file';
import {
  hasAgentPresenceShape,
  hasReadableFollowFields,
  presenceEntryWriter,
} from '@/lib/agent-presence';
import { getFollowPrincipalId } from '@/lib/follow-principal';

export interface FollowedAgentPresence {
  readonly entry: AgentPresenceEntry;
  readonly writingDoc: string | null;
}

function writingDoc(entry: AgentPresenceEntry): string | null {
  if (entry.mode !== 'writing' || typeof entry.currentDoc !== 'string') return null;
  if (isPresenceSentinelDocName(entry.currentDoc)) return null;
  return sanitizeDocName(entry.currentDoc);
}

export function followedAgentPresence(
  awareness: unknown,
  agentId: string,
  principalId?: string,
): FollowedAgentPresence | null {
  if (!hasAgentPresenceShape(awareness)) return null;
  const ownPrincipalId = getFollowPrincipalId();
  let freshest: AgentPresenceEntry | null = null;
  for (const state of awareness.getStates().values()) {
    for (const [key, entry] of Object.entries(state.agentPresence ?? {})) {
      const writer = presenceEntryWriter(key, entry);
      if (
        writer === null ||
        !isPublishedAsFollowedAgent(writer, { agentId, principalId }, ownPrincipalId) ||
        !hasReadableFollowFields(entry)
      )
        continue;
      if (freshest === null || entry.ts > freshest.ts) freshest = entry;
    }
  }
  return freshest === null ? null : { entry: freshest, writingDoc: writingDoc(freshest) };
}
