import { t } from '@lingui/core/macro';
import { useEffect, useState } from 'react';
import { isUnfinishedToolStatus, type ThreadRenderModel } from '@/lib/acp/thread-event-model';
import { describeToolCall, type ToolCallDisplay } from '@/lib/acp/tool-call-display';

export type WorkingStatus = Pick<ToolCallDisplay, 'text' | 'preview' | 'verbatim'>;

export function runningToolDisplay({
  items,
  turns,
}: Pick<ThreadRenderModel, 'items' | 'turns'>): WorkingStatus | null {
  const turnStart = turns.findLast((turn) => turn.outcome !== undefined)?.itemsBefore ?? 0;
  for (let i = items.length - 1; i >= turnStart; i--) {
    const item = items[i];
    if (item.kind !== 'tool_call' || !isUnfinishedToolStatus(item.status)) continue;
    const { text, preview, verbatim } = describeToolCall(item);
    if (text.trim() === '' && preview === undefined) return null;
    return {
      text,
      ...(preview === undefined ? {} : { preview }),
      ...(verbatim === undefined ? {} : { verbatim }),
    };
  }
  return null;
}

export function thinkingStatusLines(): string[] {
  return [
    t`Thinking…`,
    t`Mulling…`,
    t`Pondering…`,
    t`Percolating…`,
    t`Puzzling…`,
    t`Contemplating…`,
    t`Digging…`,
    t`Musing…`,
    t`Ruminating…`,
    t`Reflecting…`,
    t`Sifting…`,
    t`Sorting…`,
  ];
}

export const THINKING_HOLD_MS = { min: 3_500, max: 7_000 } as const;

export function nextThinkingIndex(current: number, count: number, random: number): number {
  if (count <= 1) return 0;
  return (current + 1 + Math.floor(random * (count - 1))) % count;
}

export function thinkingHoldMs(random: number): number {
  return THINKING_HOLD_MS.min + random * (THINKING_HOLD_MS.max - THINKING_HOLD_MS.min);
}

export function useThinkingLine(turnActive: boolean): number {
  const [index, setIndex] = useState(() =>
    Math.floor(Math.random() * thinkingStatusLines().length),
  );
  useEffect(() => {
    if (!turnActive) return;
    setIndex(Math.floor(Math.random() * thinkingStatusLines().length));
    let timer: ReturnType<typeof setTimeout>;
    const schedule = (): void => {
      timer = setTimeout(() => {
        setIndex((current) =>
          nextThinkingIndex(current, thinkingStatusLines().length, Math.random()),
        );
        schedule();
      }, thinkingHoldMs(Math.random()));
    };
    schedule();
    return () => clearTimeout(timer);
  }, [turnActive]);
  return index;
}

export function workingStatus(tool: WorkingStatus | null, thinkingLine: number): WorkingStatus {
  if (tool !== null) return tool;
  const lines = thinkingStatusLines();
  return { text: lines[((thinkingLine % lines.length) + lines.length) % lines.length] };
}
