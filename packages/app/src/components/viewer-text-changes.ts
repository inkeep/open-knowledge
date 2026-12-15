import type { ChangeSpec } from '@codemirror/state';
import { diffLines } from 'diff';

const MAX_LINE_EDITS = 256;

function commonEnds(a: string, b: string): { head: number; tail: number } {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (
    tail < a.length - head &&
    tail < b.length - head &&
    a[a.length - 1 - tail] === b[b.length - 1 - tail]
  ) {
    tail++;
  }
  return { head, tail };
}

function tightReplacement(at: number, removed: string, added: string): ChangeSpec {
  const { head, tail } = commonEnds(removed, added);
  return {
    from: at + head,
    to: at + removed.length - tail,
    insert: added.slice(head, added.length - tail),
  };
}

export function viewerTextChanges(current: string, next: string): ChangeSpec[] {
  const { head, tail } = commonEnds(current, next);
  let from = head;
  while (from > 0 && current[from - 1] !== '\n') from--;
  let to = current.length - tail;
  while (to > from && to < current.length && current[to - 1] !== '\n') to++;
  const nextTo = to + next.length - current.length;
  const removedSpan = current.slice(from, to);
  const addedSpan = next.slice(from, nextTo);
  const parts = diffLines(removedSpan, addedSpan, { maxEditLength: MAX_LINE_EDITS });
  if (parts === undefined) return [tightReplacement(from, removedSpan, addedSpan)];
  const changes: ChangeSpec[] = [];
  let at = from;
  let removed = '';
  let added = '';
  const flush = () => {
    if (removed === '' && added === '') return;
    changes.push(tightReplacement(at, removed, added));
    at += removed.length;
    removed = '';
    added = '';
  };
  for (const part of parts) {
    if (part.removed) {
      removed += part.value;
    } else if (part.added) {
      added += part.value;
    } else {
      flush();
      at += part.value.length;
    }
  }
  flush();
  return changes;
}
