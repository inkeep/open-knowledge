import type { RenderedItem } from '@/lib/acp/thread-event-model';

export interface AgentTurnCopy {
  text: string;
  sentAt: number;
}

export function agentTurnCopies(
  items: readonly RenderedItem[],
  openTurn: number | undefined,
): ReadonlyMap<number, AgentTurnCopy> {
  const turns = new Map<number, { replies: string[]; lastReply: number; sentAt: number }>();
  items.forEach((item, index) => {
    if (item.kind !== 'message' || item.role !== 'agent') return;
    if ((openTurn !== undefined && item.turn === openTurn) || item.text.trim() === '') return;
    const replies = turns.get(item.turn)?.replies ?? [];
    replies.push(item.text);
    turns.set(item.turn, { replies, lastReply: index, sentAt: item.sentAt });
  });
  const copies = new Map<number, AgentTurnCopy>();
  for (const { replies, lastReply, sentAt } of turns.values()) {
    copies.set(lastReply, { text: replies.join('\n\n'), sentAt });
  }
  return copies;
}
