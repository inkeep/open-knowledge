import { Extension } from '@tiptap/core';
import { Plugin, TextSelection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { isComponentChromeTarget } from './component-chrome-press';

interface PressedCaret {
  node: Node;
  offset: number;
}

// precedent #project-scope-as-one-unit app-wide: keyed by the editor element and consumed by the same press, so no entry outlives a project switch
const pressedCarets = new WeakMap<HTMLElement, PressedCaret>();

function caretAtPoint(document: Document, x: number, y: number): PressedCaret | null {
  if (typeof document.caretPositionFromPoint !== 'function') return null;
  const position = document.caretPositionFromPoint(x, y);
  return position ? { node: position.offsetNode, offset: position.offset } : null;
}

function recordPressedCaret(view: EditorView, event: PointerEvent): void {
  pressedCarets.delete(view.dom);
  if (event.button !== 0 || !view.editable) return;
  if (!(event.target instanceof Node) || !view.dom.contains(event.target)) return;
  if (isComponentChromeTarget(view.dom, event.target)) return;
  const caret = caretAtPoint(view.dom.ownerDocument, event.clientX, event.clientY);
  if (!caret || !view.dom.contains(caret.node)) return;
  pressedCarets.set(view.dom, caret);
}

function placeCaretForRetargetedPress(view: EditorView, event: MouseEvent): void {
  const pressed = pressedCarets.get(view.dom);
  pressedCarets.delete(view.dom);
  if (!pressed || event.detail > 1) return;
  if (!(event.target instanceof Node) || view.dom.contains(event.target)) return;
  if (!view.dom.contains(pressed.node)) return;
  const pos = view.posAtDOM(pressed.node, pressed.offset);
  event.preventDefault();
  view.focus();
  view.dispatch(
    view.state.tr.setSelection(TextSelection.near(view.state.doc.resolve(pos))).scrollIntoView(),
  );
}

export const RetargetedPressCaret = Extension.create({
  name: 'retargetedPressCaret',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        view(view) {
          const document = view.dom.ownerDocument;
          const onPointerDown = (event: PointerEvent) => recordPressedCaret(view, event);
          const onMouseDown = (event: MouseEvent) => placeCaretForRetargetedPress(view, event);
          document.addEventListener('pointerdown', onPointerDown, true);
          document.addEventListener('mousedown', onMouseDown, true);
          return {
            destroy: () => {
              document.removeEventListener('pointerdown', onPointerDown, true);
              document.removeEventListener('mousedown', onMouseDown, true);
            },
          };
        },
      }),
    ];
  },
});
