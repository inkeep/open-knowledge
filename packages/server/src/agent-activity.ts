import type * as Y from 'yjs';
import type { AgentSessionManager } from './agent-sessions.ts';

interface YjsDeleteSetShape {
  clients: Map<number, Array<{ clock: number; len: number }>>;
}
export interface YjsStackItemShape {
  insertions: YjsDeleteSetShape;
  deletions: YjsDeleteSetShape;
  meta: Map<unknown, unknown>;
}

export function* walkYTextItems(ytext: Y.Text): IterableIterator<Y.Item> {
  let cursor = (ytext as unknown as { _start: Y.Item | null })._start;
  while (cursor !== null) {
    yield cursor;
    cursor = cursor.right;
  }
}

function getBurstTs(stackItem: YjsStackItemShape): number {
  const t = stackItem.meta.get('time');
  if (typeof t === 'number') return t;
  return Date.now();
}

type AgentSessionShape =
  ReturnType<AgentSessionManager['sessionsForConnection']> extends Iterable<infer Session>
    ? Session
    : never;

function lastEditAt(session: AgentSessionShape): number | undefined {
  const stack = session.um.undoStack as unknown as YjsStackItemShape[];
  if (stack.length === 0) return undefined;
  let lastOccurredAtMs = Number.NEGATIVE_INFINITY;
  for (const stackItem of stack)
    lastOccurredAtMs = Math.max(lastOccurredAtMs, getBurstTs(stackItem));
  return lastOccurredAtMs;
}

export function agentPageSession(
  sessionManager: AgentSessionManager,
  connectionId: string,
  documentPath: string,
): AgentSessionShape | undefined {
  let page: { readonly session: AgentSessionShape; readonly editedAt: number } | undefined;
  for (const session of sessionManager.sessionsForConnection(connectionId)) {
    if (session.documentPath !== documentPath) continue;
    const editedAt = lastEditAt(session) ?? Number.NEGATIVE_INFINITY;
    if (page === undefined || editedAt > page.editedAt) page = { session, editedAt };
  }
  return page?.session;
}
