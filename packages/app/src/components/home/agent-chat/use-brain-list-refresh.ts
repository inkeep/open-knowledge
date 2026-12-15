import { type Query, type QueryClient, useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { type AgentThreadClient, useAgentThreadClient } from '@/lib/acp/thread-client';
import { readAgain } from '@/lib/data/read-again';
import { thisComputerBrainsReadOptions } from '@/lib/data/this-computer-brains';

const WORKSPACE_BRAIN_LIST = JSON.stringify(['brains', 'list']);

function isWorkspaceBrainList({ queryKey }: Query): boolean {
  return queryKey.some((part) => JSON.stringify(part) === WORKSPACE_BRAIN_LIST);
}

function refreshBrainLists(queryClient: QueryClient): void {
  void readAgain(queryClient, { queryKey: thisComputerBrainsReadOptions().queryKey });
  void readAgain(queryClient, { predicate: isWorkspaceBrainList });
}

function liveTurnEndedSince(client: AgentThreadClient, seen: Map<string, number>): boolean {
  let ended = false;
  for (const { threadId } of client.getThreads()) {
    const state = client.getThread(threadId);
    if (state === null) continue;
    const firstSeq = state.lastSeq - state.events.length + 1;
    const from = Math.max(seen.get(threadId) ?? -1, state.replayThroughSeq) + 1;
    for (let seq = Math.max(from, firstSeq); seq <= state.lastSeq; seq++) {
      if (state.events[seq - firstSeq]?.kind === 'turn_ended') ended = true;
    }
    seen.set(threadId, state.lastSeq);
  }
  return ended;
}

export function useBrainListRefreshOnAgentTurns(): void {
  const queryClient = useQueryClient();
  const client = useAgentThreadClient();
  useEffect(() => {
    const seen = new Map<string, number>();
    liveTurnEndedSince(client, seen);
    return client.subscribe(() => {
      if (liveTurnEndedSince(client, seen)) refreshBrainLists(queryClient);
    });
  }, [client, queryClient]);
}
