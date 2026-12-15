import type {
  AgentPresenceEntry,
  PublishedAgent,
} from '@inkeep/openknowledge-core/types/awareness';

export const AGENT_PRESENCE_STALE_MS = 5_000;

export interface AgentPresenceAwareness {
  getStates(): ReadonlyMap<number, AgentPresenceState>;
}

export function hasAgentPresenceShape(awareness: unknown): awareness is AgentPresenceAwareness {
  return (
    typeof awareness === 'object' &&
    awareness !== null &&
    typeof (awareness as { getStates?: unknown }).getStates === 'function'
  );
}

function replicatedText(record: object, field: keyof PublishedAgent): string | undefined {
  const value: unknown = Reflect.get(record, field);
  return typeof value === 'string' ? value : undefined;
}

export function presenceEntryWriter(agentId: string, entry: unknown): PublishedAgent | null {
  if (typeof entry !== 'object' || entry === null) return null;
  return {
    agentId,
    threadId: replicatedText(entry, 'threadId'),
    principalId: replicatedText(entry, 'principalId'),
  };
}

export function hasReadableFollowFields(entry: object): entry is AgentPresenceEntry {
  const currentDoc: unknown = Reflect.get(entry, 'currentDoc');
  const ts: unknown = Reflect.get(entry, 'ts');
  const docTs: unknown = Reflect.get(entry, 'docTs');
  return (
    (currentDoc === null || typeof currentDoc === 'string') &&
    Number.isFinite(ts) &&
    (docTs === undefined || Number.isFinite(docTs))
  );
}

export function flashEntryWriter(entry: unknown): PublishedAgent | null {
  if (typeof entry !== 'object' || entry === null) return null;
  const agentId = replicatedText(entry, 'agentId');
  if (agentId === undefined) return null;
  return {
    agentId,
    threadId: replicatedText(entry, 'threadId'),
    principalId: replicatedText(entry, 'principalId'),
  };
}

export interface AgentPresenceState {
  agentPresence?: Record<string, AgentPresenceEntry>;
}

interface AgentPresenceRecord {
  agentId: string;
  entry: AgentPresenceEntry;
}

export function pickAgentsForDoc(
  awareness: AgentPresenceAwareness,
  activeDocName: string | null,
  now: number,
): { current: AgentPresenceRecord[]; crossDoc: AgentPresenceRecord[] } {
  const current: AgentPresenceRecord[] = [];
  const crossDoc: AgentPresenceRecord[] = [];
  for (const state of awareness.getStates().values()) {
    const presence = state.agentPresence;
    if (!presence) continue;
    for (const [agentId, entry] of Object.entries(presence)) {
      if (!entry.currentDoc) continue;
      if (now - entry.ts >= AGENT_PRESENCE_STALE_MS) continue;
      if (entry.currentDoc === activeDocName) {
        current.push({ agentId, entry });
      } else {
        crossDoc.push({ agentId, entry });
      }
    }
  }
  return { current, crossDoc };
}
