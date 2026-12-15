import type { ThreadInfo } from '@inkeep/openknowledge-core/acp/thread-protocol';
import type {
  OkAgentSessionBannerState,
  OkDesktopNotificationShowRequest,
} from '@/lib/desktop-bridge-types';
import {
  type AgentSessionBannerChange,
  type AgentSessionSignals,
  AgentSessionSignalTracker,
  INITIAL_AGENT_SESSION_SIGNALS,
} from './agent-session-signals';
import type { ThreadState } from './thread-client';

export interface AgentSessionBannerSink {
  show(request: OkDesktopNotificationShowRequest): Promise<void>;
  withdraw(subject: string): Promise<void>;
}

interface AgentSessionSource {
  subscribe(listener: () => void): () => void;
  getThreads(): readonly ThreadInfo[];
  getThread(threadId: string): ThreadState | null;
}

export interface AgentSessionBannerDeps {
  readonly source: AgentSessionSource;
  readonly notifications: AgentSessionBannerSink;
  readonly isFocused: () => boolean;
}

export function agentSessionBannerSubject(threadId: string): string {
  return `agent-session:${threadId}`;
}

interface WatchedSession {
  readonly tracker: AgentSessionSignalTracker;
  shown: OkAgentSessionBannerState | null;
  signals: AgentSessionSignals;
  archived: boolean;
}

function isLive(state: ThreadState, index: number): boolean {
  const seq = state.lastSeq - (state.events.length - 1 - index);
  return seq > state.replayThroughSeq;
}

export function startAgentSessionBanners(deps: AgentSessionBannerDeps): () => void {
  const sessions = new Map<string, WatchedSession>();

  const withdraw = (threadId: string, session: WatchedSession): void => {
    session.shown = null;
    void deps.notifications.withdraw(agentSessionBannerSubject(threadId));
  };

  const show = (
    threadId: string,
    session: WatchedSession,
    state: OkAgentSessionBannerState,
  ): void => {
    session.shown = state;
    void deps.notifications.show({
      subject: agentSessionBannerSubject(threadId),
      content: { kind: 'agent-session', state, session: threadId },
    });
  };

  const apply = (
    threadId: string,
    session: WatchedSession,
    change: AgentSessionBannerChange,
  ): void => {
    if (change.kind === 'withdraw') {
      withdraw(threadId, session);
      return;
    }
    if (deps.isFocused()) {
      if (change.state === 'stopped-waiting') withdraw(threadId, session);
      return;
    }
    if (change.state === 'needs-input' && session.shown === 'needs-input') return;
    show(threadId, session, change.state);
  };

  const sync = (notify: boolean): void => {
    const present = new Set<string>();
    for (const info of deps.source.getThreads()) {
      const state = deps.source.getThread(info.threadId);
      if (state === null) continue;
      present.add(info.threadId);
      let session = sessions.get(info.threadId);
      if (session === undefined) {
        session = {
          tracker: new AgentSessionSignalTracker(),
          shown: null,
          signals: INITIAL_AGENT_SESSION_SIGNALS,
          archived: info.archived === true,
        };
        sessions.set(info.threadId, session);
      }
      const watched = session;
      const archived = info.archived === true;
      if (archived && !watched.archived && watched.signals.pending.size > 0) {
        withdraw(info.threadId, watched);
      }
      watched.archived = archived;
      watched.signals = watched.tracker.sync(state.events, (index, change) => {
        if (notify && isLive(state, index)) apply(info.threadId, watched, change);
      });
    }
    for (const [threadId, session] of sessions) {
      if (present.has(threadId)) continue;
      sessions.delete(threadId);
      if (session.signals.pending.size > 0) withdraw(threadId, session);
    }
  };

  sync(false);
  return deps.source.subscribe(() => sync(true));
}
