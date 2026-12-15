import { Extension } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { Plugin, type Transaction } from '@tiptap/pm/state';
import { ReplaceStep } from '@tiptap/pm/transform';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { getHeadingSlug } from './wiki-link-helpers';

interface HeadingAnchorTarget {
  readonly pos: number;
  readonly node: PmNode;
  readonly id: string;
}

export function headingAnchorTargets(doc: PmNode): HeadingAnchorTarget[] {
  const targets: HeadingAnchorTarget[] = [];
  const slugCounts = new Map<string, number>();
  doc.descendants((node, pos) => {
    if (node.type.name !== 'heading') return;
    const id = getHeadingSlug(node.textContent, slugCounts);
    if (id) targets.push({ pos, node, id });
  });
  return targets;
}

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

function anchorDecorations(doc: PmNode): DecorationSet {
  return DecorationSet.create(
    doc,
    headingAnchorTargets(doc).map(({ pos, node, id }) =>
      Decoration.node(pos, pos + node.nodeSize, { id }),
    ),
  );
}

export const HeadingAnchors = Extension.create({
  name: 'headingAnchors',

  addProseMirrorPlugins() {
    return [
      new Plugin<DecorationSet>({
        state: {
          init: (_, state) => anchorDecorations(state.doc),
          apply(tr, decorations) {
            if (!tr.docChanged) return decorations;
            if (editsParagraphText(tr)) return decorations.map(tr.mapping, tr.doc);
            return anchorDecorations(tr.doc);
          },
        },
        props: {
          decorations(state) {
            return this.getState(state);
          },
        },
      }),
    ];
  },
});
