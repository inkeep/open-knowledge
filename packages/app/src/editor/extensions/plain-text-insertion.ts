import type { Transaction } from '@tiptap/pm/state';
import { ReplaceStep } from '@tiptap/pm/transform';

export function plainTextInsertion(tr: Transaction): ReplaceStep | null {
  const step = tr.steps[0];
  if (tr.steps.length !== 1 || !(step instanceof ReplaceStep) || step.from !== step.to) return null;
  const { openStart, openEnd, content } = step.slice;
  if (openStart !== 0 || openEnd !== 0 || content.childCount !== 1) return null;
  const node = content.child(0);
  return node.isText && node.marks.length === 0 ? step : null;
}
