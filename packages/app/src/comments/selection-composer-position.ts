import { autoUpdate, computePosition, flip, offset, shift, size } from '@floating-ui/dom';
import { posToDOMRect } from '@tiptap/core';
import type { Editor } from '@tiptap/react';
import { type RefObject, useEffect } from 'react';
import {
  deriveEditorClipOptions,
  deriveEditorShiftOptions,
  deriveEditorSizeOptions,
  docPosRegionAnchor,
  SELECTION_SURFACE_GAP_PX,
} from '@/editor/utils/editor-visible-region';
import { getEditorView } from '@/editor/utils/get-editor-view';

export function commentComposerReferenceRect(selection: DOMRect, menu: DOMRect | null): DOMRect {
  if (
    menu === null ||
    menu.width === 0 ||
    menu.height === 0 ||
    menu.left >= selection.right ||
    menu.right <= selection.left ||
    menu.top < selection.top ||
    menu.top > selection.bottom + SELECTION_SURFACE_GAP_PX * 2 ||
    menu.bottom <= selection.bottom
  ) {
    return selection;
  }

  return new DOMRect(selection.left, selection.top, selection.width, menu.bottom - selection.top);
}

export function useSelectionComposerPosition(
  floatingRef: RefObject<HTMLElement | null>,
  editor: Editor,
  span: { readonly from: number; readonly to: number },
): void {
  const { from, to } = span;
  useEffect(() => {
    const floating = floatingRef.current;
    const view = getEditorView(editor);
    if (!floating || !view) return;
    const bubbleMenu = [
      ...document.querySelectorAll<HTMLElement>('[data-testid="bubble-menu-bar"]'),
    ].find(
      (element) =>
        element.getBoundingClientRect().width > 0 &&
        getComputedStyle(element).visibility !== 'hidden',
    );
    const anchor = docPosRegionAnchor(editor, from);
    const virtualEl = {
      getBoundingClientRect: () => {
        try {
          const selection = posToDOMRect(view, from, to);
          return commentComposerReferenceRect(
            selection,
            bubbleMenu?.getBoundingClientRect() ?? null,
          );
        } catch {
          return new DOMRect();
        }
      },
      contextElement: view.dom,
    };
    const update = () => {
      void computePosition(virtualEl, floating, {
        placement: 'bottom-start',
        strategy: 'fixed',
        middleware: [
          offset(SELECTION_SURFACE_GAP_PX),
          flip(deriveEditorClipOptions(editor, anchor)),
          shift(deriveEditorShiftOptions(editor, anchor)),
          size(deriveEditorSizeOptions(editor)),
        ],
      }).then(({ x, y }) => {
        if (!floating.isConnected) return;
        floating.style.position = 'fixed';
        floating.style.left = `${x}px`;
        floating.style.top = `${y}px`;
      });
    };
    const stopAutoUpdate = autoUpdate(virtualEl, floating, update);
    const observer = bubbleMenu ? new MutationObserver(update) : null;
    if (bubbleMenu)
      observer?.observe(bubbleMenu, { attributes: true, attributeFilter: ['style', 'class'] });
    return () => {
      stopAutoUpdate();
      observer?.disconnect();
    };
  }, [editor, floatingRef, from, to]);
}
