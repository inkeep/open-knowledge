import {
  type AgentPresenceEntry,
  agentThreadId,
  type FollowedAgent,
  followedAgentId,
  isPublishedAsFollowedAgent,
  isSameAgent,
} from '@inkeep/openknowledge-core/types/awareness';
import { useSyncExternalStore } from 'react';
import { loadFollowFilePref } from '@/components/acp/follow-file';
import { flashEntryWriter } from '@/lib/agent-presence';
import { registerBrainScopeReset } from '@/lib/brain-scope';
import { getFollowPrincipalId } from '@/lib/follow-principal';
import type { FollowTarget } from './use-collaborator-follow';

interface PublishedFollow {
  target: FollowTarget;
  stop: () => void;
}

export type FollowedAgentShown = Pick<AgentPresenceEntry, 'displayName' | 'icon' | 'principalId'>;

export interface AgentFollowTarget {
  readonly agentId: string;
  readonly name: string;
  readonly color: string;
  readonly currentDoc: string | null;
  readonly principalId?: string | undefined;
  readonly shown?: FollowedAgentShown;
}

interface PublishedAgentFollow {
  target: AgentFollowTarget;
  stop: (byUser: boolean) => void;
}

export interface AgentFollowRequest {
  readonly agentId: string;
  readonly name?: string;
  readonly principalId?: string | undefined;
}

let current: PublishedFollow | null = null;
let currentAgent: PublishedAgentFollow | null = null;
// precedent #project-scope-as-one-unit app-wide: the handler the mounted follow host registers, not project data.
let agentFollowRequests: ((request: AgentFollowRequest) => void) | null = null;
const chatDrivenThreads = new Map<string, number>();
const stoppedAgents = new Set<FollowedAgent>();
let messageStartedAgent: string | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function notify(): void {
  for (const listener of listeners) listener();
}

export function publishFollow(next: PublishedFollow | null): void {
  const targetChanged = next?.target !== current?.target;
  current = next;
  if (targetChanged) notify();
}

export function publishAgentFollow(next: PublishedAgentFollow | null): void {
  const targetChanged = next?.target !== currentAgent?.target;
  currentAgent = next;
  if (targetChanged) notify();
}

registerBrainScopeReset(() => {
  const person = current;
  const agent = currentAgent;
  person?.stop();
  agent?.stop(false);
  current = null;
  currentAgent = null;
  chatDrivenThreads.clear();
  stoppedAgents.clear();
  messageStartedAgent = null;
  if (person !== null || agent !== null) notify();
});

export function requestStopFollowing(): void {
  current?.stop();
  currentAgent?.stop(true);
}

export function stopFollowingPerson(): void {
  current?.stop();
}

export function stopFollowingAgent(agentId?: string): void {
  if (currentAgent === null) return;
  if (agentId !== undefined && !isSameAgent(currentAgent.target.agentId, agentId)) return;
  currentAgent.stop(true);
}

export function releaseAgentFollow(agentId: string): void {
  if (currentAgent === null || !isSameAgent(currentAgent.target.agentId, agentId)) return;
  currentAgent.stop(false);
}

export function isFollowingAnyone(): boolean {
  return current !== null || currentAgent !== null;
}

export function isFollowingAgent(agentId: string): boolean {
  const followed = currentAgent?.target.agentId;
  return followed !== undefined && isSameAgent(followed, agentId);
}

export function agentFlashFollowWriter(entry: unknown): string | null {
  const writer = flashEntryWriter(entry);
  if (writer === null) return null;
  const ownPrincipalId = getFollowPrincipalId();
  const followed = currentAgent?.target;
  if (followed !== undefined && isPublishedAsFollowedAgent(writer, followed, ownPrincipalId))
    return followed.agentId;
  for (const stopped of stoppedAgents) {
    if (isPublishedAsFollowedAgent(writer, stopped, ownPrincipalId)) return stopped.agentId;
  }
  const writerId = followedAgentId(writer, ownPrincipalId);
  return followed !== undefined && isSameAgent(writerId, followed.agentId) ? null : writerId;
}

export function rememberStoppedAgentFollow(agentId: string, principalId?: string): void {
  stoppedAgents.add({ agentId, principalId });
}

function wasAgentFollowStopped(agentId: string): boolean {
  for (const stopped of stoppedAgents) if (isSameAgent(stopped.agentId, agentId)) return true;
  return false;
}

function forgetStoppedAgentFollow(agentId: string): void {
  for (const stopped of stoppedAgents) {
    if (isSameAgent(stopped.agentId, agentId)) stoppedAgents.delete(stopped);
  }
}

export function subscribeToAgentFollowRequests(
  handler: (request: AgentFollowRequest) => void,
): () => void {
  agentFollowRequests = handler;
  return () => {
    if (agentFollowRequests === handler) agentFollowRequests = null;
  };
}

export function requestAgentFollow(request: AgentFollowRequest): void {
  messageStartedAgent = null;
  forgetStoppedAgentFollow(request.agentId);
  agentFollowRequests?.(request);
}

export function followAgentForMessage(request: AgentFollowRequest): void {
  const alreadyFollowed = isFollowingAgent(request.agentId);
  forgetStoppedAgentFollow(request.agentId);
  agentFollowRequests?.(request);
  if (!alreadyFollowed) messageStartedAgent = request.agentId;
}

export function releaseMessageStartedFollow(agentId: string): void {
  if (messageStartedAgent === null || !isSameAgent(messageStartedAgent, agentId)) return;
  messageStartedAgent = null;
  releaseAgentFollow(agentId);
}

export function mayFollowAgentEdit(agentId: string): boolean {
  if (isFollowingAgent(agentId)) return true;
  return loadFollowFilePref() && !isFollowingAnyone() && !wasAgentFollowStopped(agentId);
}

export function followAgentEdit(agentId: string): void {
  if (isFollowingAgent(agentId) || !mayFollowAgentEdit(agentId)) return;
  messageStartedAgent = null;
  agentFollowRequests?.({ agentId });
}

export function registerChatDrivenFollow(threadId: string): () => void {
  chatDrivenThreads.set(threadId, (chatDrivenThreads.get(threadId) ?? 0) + 1);
  return () => {
    const remaining = (chatDrivenThreads.get(threadId) ?? 1) - 1;
    if (remaining > 0) chatDrivenThreads.set(threadId, remaining);
    else chatDrivenThreads.delete(threadId);
  };
}

export function isFollowDrivenByChat(agentId: string): boolean {
  const thread = agentThreadId(agentId);
  return thread !== null && chatDrivenThreads.has(thread);
}

export function useFollowTarget(): FollowTarget | null {
  return useSyncExternalStore(
    subscribe,
    () => current?.target ?? null,
    () => null,
  );
}

export function useFollowedAgent(): AgentFollowTarget | null {
  return useSyncExternalStore(
    subscribe,
    () => currentAgent?.target ?? null,
    () => null,
  );
}
