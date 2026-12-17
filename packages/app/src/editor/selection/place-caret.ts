import { createRegistry } from '@inkeep/openknowledge-core/registry';
import { GapCursor } from '@tiptap/pm/gapcursor';
import type { Node as ProseMirrorNode, ResolvedPos } from '@tiptap/pm/model';
import { Selection, TextSelection, type Transaction } from '@tiptap/pm/state';
import { Mapping } from '@tiptap/pm/transform';
import type { EditorView } from '@tiptap/pm/view';

export function insertParagraphAt(view: EditorView, pos: number): boolean {
  const paragraph = view.state.schema.nodes.paragraph?.create();
  if (!paragraph) return false;
  const tr = view.state.tr.insert(pos, paragraph);
  if (tr.doc.content.size === view.state.doc.content.size) return false;
  tr.setSelection(TextSelection.near(tr.doc.resolve(pos + 1)));
  view.dispatch(tr.scrollIntoView());
  return true;
}

export function moveCaretAfterNode(view: EditorView, pos: number, nodeSize: number): boolean {
  const { doc } = view.state;
  const forward = Selection.findFrom(doc.resolve(pos + nodeSize), 1, true);
  if (!forward) return false;
  view.dispatch(view.state.tr.setSelection(forward).scrollIntoView());
  return true;
}

export function gapCursorAt($pos: ResolvedPos): GapCursor | null {
  const probe = new GapCursor($pos).map($pos.doc, new Mapping());
  return probe instanceof GapCursor ? probe : null;
}

const registry = createRegistry();

function rendersAsImage(componentName: string): boolean {
  const meta = registry.get(componentName);
  if (!meta) return false;
  return meta.surface === 'compat' ? meta.rendersAs === 'img' : meta.name === 'img';
}

function holdsOnlyImages(doc: ProseMirrorNode): boolean {
  let onlyImages = doc.childCount > 0;
  doc.forEach((block) => {
    if (
      block.type.name !== 'jsxComponent' ||
      block.childCount !== 0 ||
      !rendersAsImage(String(block.attrs.componentName))
    ) {
      onlyImages = false;
    }
  });
  return onlyImages;
}

export function placeCaretAfterPastedImage(tr: Transaction): void {
  if (!holdsOnlyImages(tr.doc)) return;
  const changed = tr.changedRange();
  if (!changed) return;
  const caret = caretAfterBlock(tr.doc.resolve(changed.to));
  if (caret) tr.setSelection(caret);
}

export function placeGapCursorAfterNode(view: EditorView, pos: number, nodeSize: number): boolean {
  const gap = gapCursorAt(view.state.doc.resolve(pos + nodeSize));
  if (!gap) return false;
  view.dispatch(view.state.tr.setSelection(gap).scrollIntoView());
  return true;
}

export function caretAfterBlock($afterBlock: ResolvedPos): Selection | null {
  const { doc } = $afterBlock;
  let $pos = $afterBlock;
  for (;;) {
    const gap = gapCursorAt($pos);
    if (gap) return gap;
    const next = $pos.nodeAfter;
    if (next?.isTextblock) return TextSelection.create(doc, $pos.pos + 1);
    const intoContainer = next !== null && !next.isAtom && !next.type.spec.isolating;
    const outOfParent = next === null && $pos.depth > 0;
    if (intoContainer) {
      $pos = doc.resolve($pos.pos + 1);
    } else if (outOfParent) {
      $pos = doc.resolve($pos.after());
    } else {
      return Selection.findFrom($afterBlock, -1, true);
    }
  }
}
