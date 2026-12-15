import type { MiddlewareState } from '@floating-ui/dom';
import type { Editor } from '@tiptap/react';
import {
  editorShiftBounds,
  SELECTION_SURFACE_GAP_PX,
  selectionRegionAnchor,
} from '../utils/editor-visible-region';
import { clickedCreatePageControl } from './missing-wiki-link-bubble-menu';

export function missingLinkBubbleMenuOffset(editor: Editor, state: MiddlewareState) {
  const gap = SELECTION_SURFACE_GAP_PX;
  if (state.placement !== 'top') return gap;
  const control = clickedCreatePageControl(editor);
  if (!control) return gap;
  const { selection, doc } = editor.state;
  const { view } = editor;
  const pane = editorShiftBounds(editor, selectionRegionAnchor(editor), state);
  const chip = view.nodeDOM(selection.from);
  if (
    !pane ||
    !(chip instanceof HTMLElement) ||
    getComputedStyle(state.elements.floating).direction !== 'ltr'
  )
    return gap;
  const panel = control.closest('[data-ok-prop-panel]')?.getBoundingClientRect();
  if (!panel) return gap;
  const { width, height } = state.rects.floating;
  const left = chip.getBoundingClientRect().right + gap;
  const top = state.y - gap;
  const bottom = top + height;
  const right = left + width;
  if (
    left < pane.left ||
    right > pane.right ||
    top < pane.top ||
    bottom > pane.bottom ||
    (left < panel.right && right > panel.left && top < panel.bottom && bottom > panel.top)
  )
    return gap;

  const content = view.dom.getBoundingClientRect();
  if (left < content.left || right > content.right) return gap;
  const first = view.posAtCoords({ left: content.left + 1, top });
  if (!first || first.pos > selection.from) return gap;
  const start = doc.resolve(first.pos);
  const defaultLeft = Math.max(pane.left, Math.min(state.x, pane.right - width));
  let obstructsText = false;
  let clear = true;
  doc.nodesBetween(
    start.parent.isTextblock ? start.before() : start.pos,
    selection.$to.end(),
    (node, pos) => {
      if (!clear) return false;
      if (node.type.spec.tableRole || (node.isAtom && !node.isText)) {
        clear = false;
        return false;
      }
      if (!node.isTextblock) return;
      const block = view.nodeDOM(pos);
      if (!(block instanceof HTMLElement)) {
        clear = false;
        return false;
      }
      const range = block.ownerDocument.createRange();
      range.selectNodeContents(block);
      for (const rect of range.getClientRects()) {
        if (rect.bottom <= top || rect.top >= bottom || !rect.width) continue;
        if (rect.right > left && rect.left < right) clear = false;
        if (rect.right > defaultLeft && rect.left < defaultLeft + width) obstructsText = true;
      }
      return false;
    },
  );
  return clear && obstructsText ? { mainAxis: gap, crossAxis: left - state.x } : gap;
}
