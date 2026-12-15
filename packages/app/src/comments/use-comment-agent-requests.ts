import { useSyncExternalStore } from 'react';
import { getAgentThreadClient } from '@/lib/acp/thread-client';
import { subscribeShownBrain } from '@/lib/brain-scope';
import {
  type CommentAgentLaunchRow,
  listCommentAgentLaunches,
  subscribeCommentAgentLaunches,
} from './comment-agent-launches';
import { type LocalCommentAgentRequest, localCommentAgentRequests } from './comment-agent-state';

const RECHECK_MS = 60 * 1000;

const NONE: readonly LocalCommentAgentRequest[] = [];
const listeners = new Set<() => void>();
let rows: readonly CommentAgentLaunchRow[] = [];
let requests: readonly LocalCommentAgentRequest[] = NONE;
let generation = 0;
let unwatch: (() => void) | null = null;
let refreshing = false;

function sameRequests(
  a: readonly LocalCommentAgentRequest[],
  b: readonly LocalCommentAgentRequest[],
): boolean {
  return (
    a.length === b.length &&
    a.every((entry, index) => {
      const other = b[index];
      return (
        other !== undefined &&
        entry.key === other.key &&
        entry.claimedAt === other.claimedAt &&
        entry.state === other.state &&
        entry.chatId === other.chatId
      );
    })
  );
}

function publish(): void {
  const client = getAgentThreadClient();
  const rosterLoaded = client.getInitialRosterThreadIds() !== null;
  const next = localCommentAgentRequests(
    rows,
    { rosterLoaded, chat: (chatId) => client.getThread(chatId) },
    Date.now(),
  );
  if (
    rosterLoaded &&
    !refreshing &&
    next.some((entry) => entry.chatId === null && entry.state === 'working') &&
    rows.some((row) => row.chat !== undefined && client.getThread(row.chat.chatId) === null)
  ) {
    refreshing = true;
    void client
      .refreshThreads()
      .catch(() => undefined)
      .finally(() => {
        refreshing = false;
      });
  }
  if (sameRequests(next, requests)) return;
  requests = next;
  for (const listener of listeners) listener();
}

function reload(): void {
  generation += 1;
  const current = generation;
  listCommentAgentLaunches().then(
    (loaded) => {
      if (current !== generation) return;
      rows = loaded;
      publish();
    },
    (error: unknown) =>
      console.warn('[comment-agents] could not read the agent chats this computer started', error),
  );
}

function watch(listener: () => void): () => void {
  listeners.add(listener);
  if (unwatch === null) {
    const stopLaunches = subscribeCommentAgentLaunches(reload);
    let client = getAgentThreadClient();
    let stopChats = client.subscribe(publish);
    const stopBrain = subscribeShownBrain(() => {
      const next = getAgentThreadClient();
      if (next === client) return;
      stopChats();
      client = next;
      stopChats = client.subscribe(publish);
      rows = [];
      publish();
      reload();
    });
    const recheck = setInterval(publish, RECHECK_MS);
    window.addEventListener('focus', reload);
    unwatch = () => {
      stopBrain();
      stopLaunches();
      stopChats();
      clearInterval(recheck);
      window.removeEventListener('focus', reload);
    };
    reload();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    unwatch?.();
    unwatch = null;
    generation += 1;
    rows = [];
    requests = NONE;
  };
}

function ignore(): () => void {
  return () => {};
}

export function useCommentAgentRequests(enabled: boolean): readonly LocalCommentAgentRequest[] {
  return useSyncExternalStore(enabled ? watch : ignore, () => (enabled ? requests : NONE));
}
