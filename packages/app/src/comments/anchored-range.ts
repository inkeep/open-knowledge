import type { EditorState, Transaction } from '@tiptap/pm/state';
import type { RelativePosition } from 'yjs';
import {
  beforeAnchoredItem,
  isYSyncTransaction,
  toAbsolutePosition,
  toRelativePosition,
  ySyncPositions,
} from '@/editor/ysync-positions';

export interface AnchoredRange {
  readonly from: number;
  readonly to: number;
  readonly relative: {
    readonly afterFirst: RelativePosition;
    readonly afterLast: RelativePosition;
  } | null;
}

export function anchorRange(state: EditorState, from: number, to: number): AnchoredRange {
  const sync = ySyncPositions(state);
  if (sync === null || from >= to) return { from, to, relative: null };
  return {
    from,
    to,
    relative: {
      afterFirst: toRelativePosition(sync, from + 1),
      afterLast: toRelativePosition(sync, to),
    },
  };
}

function resolved(range: AnchoredRange, state: EditorState): AnchoredRange | null {
  const sync = ySyncPositions(state);
  if (sync === null || range.relative === null) return null;
  const first = beforeAnchoredItem(range.relative.afterFirst);
  const afterFirst = first === null ? toAbsolutePosition(sync, range.relative.afterFirst) : null;
  const from =
    first === null
      ? afterFirst === null
        ? null
        : afterFirst - 1
      : toAbsolutePosition(sync, first);
  const to = toAbsolutePosition(sync, range.relative.afterLast);
  if (from === null || to === null) return null;
  return from < to ? { ...range, from, to } : null;
}

export function moveAnchoredRange(
  range: AnchoredRange,
  tr: Transaction,
  state: EditorState,
): AnchoredRange | null {
  if (!tr.docChanged) return range;
  if (isYSyncTransaction(tr) && range.relative !== null) return resolved(range, state);
  const from = tr.mapping.map(range.from, 1);
  const to = tr.mapping.map(range.to, -1);
  return from < to ? { ...range, from, to } : null;
}
