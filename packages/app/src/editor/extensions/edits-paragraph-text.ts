import type { Transaction } from '@tiptap/pm/state';
import { ReplaceStep } from '@tiptap/pm/transform';

export function editsParagraphText(tr: Transaction): boolean {
  const step = tr.steps[0];
  if (tr.steps.length !== 1 || !(step instanceof ReplaceStep)) return false;
  const start = tr.before.resolve(step.from);
  return (
    start.depth === 1 &&
    start.parent.type.name === 'paragraph' &&
    step.to <= start.end() &&
    step.slice.openStart === 0 &&
    step.slice.openEnd === 0 &&
    step.slice.content.content.every((node) => node.isText) &&
    tr.before.slice(step.from, step.to).content.content.every((node) => node.isText)
  );
}
