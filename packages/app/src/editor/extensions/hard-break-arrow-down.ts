import { Extension } from '@tiptap/core';
import type { Node as PmNode, ResolvedPos } from '@tiptap/pm/model';
import { Plugin, TextSelection, type Transaction } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';

const MODIFIER_KEYS = new Set(['Shift', 'Alt', 'Control', 'Meta']);

function isInlineAtom(node: PmNode | null): boolean {
  return node?.isAtom === true && !node.isText;
}

function hardBreakBesideSeparator($head: ResolvedPos): PmNode | null {
  const lineBreak = $head.nodeAfter;
  if (lineBreak?.type.name !== 'hardBreak') return null;
  const before = $head.nodeBefore;
  const afterBreak = $head.parent.maybeChild($head.index() + 1);
  const besideSeparator = before === null || isInlineAtom(before) || isInlineAtom(afterBreak);
  return besideSeparator ? lineBreak : null;
}

function lineEnd($lineStart: ResolvedPos): number {
  const parent = $lineStart.parent;
  let end = $lineStart.pos;
  for (let index = $lineStart.index(); index < parent.childCount; index++) {
    const child = parent.child(index);
    if (child.type.name === 'hardBreak') break;
    end += child.nodeSize;
  }
  return end;
}

function posOnLineAtColumn(view: EditorView, lineStart: number, columnX: number): number {
  const end = lineEnd(view.state.doc.resolve(lineStart));
  if (end === lineStart) return lineStart;
  const line = view.coordsAtPos(lineStart, 1);
  const found = view.posAtCoords({ left: columnX, top: (line.top + line.bottom) / 2 });
  return found && found.pos >= lineStart && found.pos <= end ? found.pos : lineStart;
}

function arrowDownPastHardBreak(
  view: EditorView,
  extend: boolean,
  columnX: number,
): Transaction | null {
  const { selection, doc, tr } = view.state;
  if (!(selection instanceof TextSelection)) return null;
  if (!extend && !selection.empty) return null;
  const lineBreak = hardBreakBesideSeparator(selection.$head);
  if (!lineBreak) return null;

  const head = posOnLineAtColumn(view, selection.head + lineBreak.nodeSize, columnX);
  const anchor = extend ? selection.anchor : head;
  return tr.setSelection(TextSelection.create(doc, anchor, head)).scrollIntoView();
}

function isVerticalArrow(event: KeyboardEvent): boolean {
  const vertical = event.key === 'ArrowDown' || event.key === 'ArrowUp';
  return vertical && !event.altKey && !event.ctrlKey && !event.metaKey;
}

function hasUnreadCaretMove(view: EditorView): boolean {
  const domSelection = view.dom.ownerDocument.getSelection();
  const focusNode = domSelection?.focusNode;
  if (!focusNode || !view.dom.contains(focusNode)) return false;
  return view.posAtDOM(focusNode, domSelection.focusOffset) !== view.state.selection.head;
}

export const HardBreakArrowDown = Extension.create({
  name: 'hardBreakArrowDown',

  addProseMirrorPlugins() {
    let columnX: number | null = null;
    let awaitingArrowMove = false;
    return [
      new Plugin({
        view: () => ({
          update: (view, prevState) => {
            if (view.state.selection.eq(prevState.selection)) return;
            if (!awaitingArrowMove) columnX = null;
            awaitingArrowMove = false;
          },
        }),
        props: {
          handleDOMEvents: {
            keydown: (view, event) => {
              if (isVerticalArrow(event)) {
                columnX ??= view.coordsAtPos(view.state.selection.head).left;
                awaitingArrowMove = true;
              } else if (!MODIFIER_KEYS.has(event.key)) {
                columnX = null;
              }
              return false;
            },
            keyup: (view) => {
              if (!hasUnreadCaretMove(view)) awaitingArrowMove = false;
              return false;
            },
          },
          handleKeyDown: (view, event) => {
            if (event.key !== 'ArrowDown' || columnX === null) return false;
            const tr = arrowDownPastHardBreak(view, event.shiftKey, columnX);
            if (!tr) return false;
            view.dispatch(tr);
            return true;
          },
        },
      }),
    ];
  },
});
