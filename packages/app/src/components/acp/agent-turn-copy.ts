import type { RenderedItem } from '@/lib/acp/thread-event-model';

export function agentTurnCopies(
  items: readonly RenderedItem[],
  openTurn: number | undefined,
): ReadonlyMap<number, string> {
  const turns = new Map<number, { replies: string[]; lastReply: number }>();
  items.forEach((item, index) => {
    if (item.kind !== 'message' || item.role !== 'agent') return;
    if ((openTurn !== undefined && item.turn === openTurn) || item.text.trim() === '') return;
    const turn = turns.get(item.turn);
    if (turn === undefined) turns.set(item.turn, { replies: [item.text], lastReply: index });
    else {
      turn.replies.push(item.text);
      turn.lastReply = index;
    }
  });
  const copies = new Map<number, string>();
  for (const { replies, lastReply } of turns.values()) copies.set(lastReply, replies.join('\n\n'));
  return copies;
}
