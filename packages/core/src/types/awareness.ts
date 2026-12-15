export interface AwarenessUser {
  name: string;
  color: string;
  // STOP: agent presence lives in the __system__ doc's awareness state, never per-doc awareness.
  type: 'human';
  icon?: string;
  image?: string;
  coeditor?: string;
  tabId: string;
  principalId?: string;
}

export interface AwarenessState {
  user: AwarenessUser;
  lastActiveAt?: number;
  cursor?: {
    anchor: unknown;
    head: unknown;
  };
  agentFocus?: Record<string, AgentFocusEntry>;
  agentPresence?: Record<string, AgentPresenceEntry>;
}

export interface AgentFocusEntry {
  agentName: string;
  currentDoc: string | null;
  writeKind: 'write' | 'edit' | 'undo' | 'rollback-apply' | null;
  ts: number;
}

export interface AgentPresenceEntry {
  displayName: string;
  icon: string;
  color: string;
  currentDoc: string | null;
  mode: 'idle' | 'writing';
  ts: number;
  docTs?: number;
  principalId?: string;
  threadId?: string;
}

export const WATCHER_AWARENESS_STATE = { watching: true } as const;

export type WatcherAwarenessState = typeof WATCHER_AWARENESS_STATE;

export function isWatcherAwarenessState(state: unknown): state is WatcherAwarenessState {
  return (
    typeof state === 'object' && state !== null && 'watching' in state && state.watching === true
  );
}

export const CONNECTED_SENTINEL_DOC = '(connected)';
export const AGENT_THREAD_SENTINEL_DOC = '(agent thread)';

const PRESENCE_SENTINEL_DOC_NAMES: ReadonlySet<string> = new Set([
  CONNECTED_SENTINEL_DOC,
  AGENT_THREAD_SENTINEL_DOC,
]);

export function isPresenceSentinelDocName(name: string | null | undefined): boolean {
  return name != null && PRESENCE_SENTINEL_DOC_NAMES.has(name);
}

export function threadAgentSessionId(threadId: string): string {
  return `acp-${threadId}`;
}

const AGENT_KEY_PREFIX = 'agent-';
const CHAT_SESSION_PREFIX = threadAgentSessionId('');

export function agentPresenceKey(agentId: string): string {
  return agentId.startsWith(AGENT_KEY_PREFIX) ? agentId : `${AGENT_KEY_PREFIX}${agentId}`;
}

function unprefixedAgentKey(agentId: string): string {
  return agentPresenceKey(agentId).slice(AGENT_KEY_PREFIX.length);
}

export function agentThreadId(agentId: string): string | null {
  const key = unprefixedAgentKey(agentId);
  return key.startsWith(CHAT_SESSION_PREFIX) ? key.slice(CHAT_SESSION_PREFIX.length) : null;
}

export function isSameAgent(a: string, b: string): boolean {
  return agentPresenceKey(a) === agentPresenceKey(b);
}

export interface PublishedAgent {
  readonly agentId: string;
  readonly threadId?: string | undefined;
  readonly principalId?: string | undefined;
}

function ownChatClaim(
  published: PublishedAgent,
  ownPrincipalId: string | null | undefined,
): string | null {
  if (published.principalId === undefined || published.principalId !== ownPrincipalId) return null;
  return published.threadId ?? null;
}

export function followedAgentId(
  published: PublishedAgent,
  ownPrincipalId: string | null | undefined,
): string {
  const key = unprefixedAgentKey(published.agentId);
  if (key.startsWith(CHAT_SESSION_PREFIX)) return key;
  const claimed = ownChatClaim(published, ownPrincipalId);
  return claimed === null ? published.agentId : threadAgentSessionId(claimed);
}

export function isPublishedAsAgent(
  published: PublishedAgent,
  agentId: string,
  ownPrincipalId: string | null | undefined,
): boolean {
  if (isSameAgent(published.agentId, agentId)) return true;
  const chat = agentThreadId(agentId);
  return chat !== null && ownChatClaim(published, ownPrincipalId) === chat;
}

export interface FollowedAgent {
  readonly agentId: string;
  readonly principalId?: string | undefined;
}

export function isPublishedAsFollowedAgent(
  published: PublishedAgent,
  followed: FollowedAgent,
  ownPrincipalId: string | null | undefined,
): boolean {
  if (!isPublishedAsAgent(published, followed.agentId, ownPrincipalId)) return false;
  if (!isSameAgent(published.agentId, followed.agentId)) return true;
  return (
    followed.principalId === undefined ||
    published.principalId === undefined ||
    published.principalId === followed.principalId
  );
}

export interface AgentFlashEntry {
  agentId: string;
  threadId?: string;
  principalId?: string;
  timestamp: number;
  type: 'insert' | 'replace' | 'delete';
  description?: string;
  changedBlocks?: { from: number; to: number };
}
