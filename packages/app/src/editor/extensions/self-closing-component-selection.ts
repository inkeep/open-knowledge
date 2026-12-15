import type { Editor } from '@tiptap/core';
import type { Node as PmNode, ResolvedPos } from '@tiptap/pm/model';
import { NodeSelection, Plugin, PluginKey } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { getDescriptor, hasEditableChildren } from '../registry/index.ts';

export function isSelfClosingComponent(node: PmNode): boolean {
  return (
    node.type.name === 'jsxComponent' &&
    !hasEditableChildren(getDescriptor(String(node.attrs.componentName)))
  );
}

function outermostSelfClosingComponentStart($pos: ResolvedPos): number | undefined {
  for (let depth = 1; depth <= $pos.depth; depth += 1) {
    if (isSelfClosingComponent($pos.node(depth))) return $pos.before(depth);
  }
  return undefined;
}

const selfClosingComponentSelectionKey = new PluginKey('selfClosingComponentSelection');

export const SELF_CLOSING_BLOCK_ROOT_ATTRIBUTES: Readonly<Record<string, string>> = {
  contenteditable: 'false',
  'data-self-closing-block': '',
};

function isInsideSelfClosingBlockRoot(view: EditorView, element: Element): boolean {
  const nearest = element.closest('[contenteditable]');
  return (
    nearest instanceof HTMLElement &&
    nearest !== view.dom &&
    view.dom.contains(nearest) &&
    nearest.hasAttribute('data-self-closing-block')
  );
}

function isLinkOnlyFocusableThroughBlockRoot(view: EditorView, element: HTMLElement): boolean {
  if (!element.matches('a[href]') || element.hasAttribute('tabindex')) return false;
  if (element.matches(':focus-visible')) return false;
  return isInsideSelfClosingBlockRoot(view, element);
}

function linkDraggedOutOfSelfClosingBlock(view: EditorView, target: EventTarget | null): boolean {
  const element =
    target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  const link = element?.closest('a[href]');
  return link !== null && link !== undefined && isInsideSelfClosingBlockRoot(view, link);
}

function focusPreservingScroll(view: EditorView): void {
  const scrollPositions: Array<{ element: Element; top: number; left: number }> = [];
  for (let element: Element | null = view.dom; element !== null; element = element.parentElement) {
    scrollPositions.push({ element, top: element.scrollTop, left: element.scrollLeft });
  }
  view.focus();
  for (const { element, top, left } of scrollPositions) {
    element.scrollTop = top;
    element.scrollLeft = left;
  }
}

export function selfClosingComponentSelection(editor: Pick<Editor, 'isEditable'>): Plugin {
  return new Plugin({
    key: selfClosingComponentSelectionKey,
    view(editorView) {
      const returnFocusToEditor = (event: FocusEvent) => {
        if (!editor.isEditable) return;
        const { target } = event;
        if (!(target instanceof HTMLElement)) return;
        if (!isLinkOnlyFocusableThroughBlockRoot(editorView, target)) return;
        focusPreservingScroll(editorView);
      };
      const keepLinksFromDraggingOut = (event: DragEvent) => {
        if (!editor.isEditable) return;
        if (!linkDraggedOutOfSelfClosingBlock(editorView, event.target)) return;
        event.preventDefault();
        event.stopPropagation();
      };
      const { ownerDocument } = editorView.dom;
      editorView.dom.addEventListener('focusin', returnFocusToEditor);
      ownerDocument.addEventListener('dragstart', keepLinksFromDraggingOut, true);
      return {
        destroy() {
          editorView.dom.removeEventListener('focusin', returnFocusToEditor);
          ownerDocument.removeEventListener('dragstart', keepLinksFromDraggingOut, true);
        },
      };
    },
    appendTransaction(transactions, _oldState, newState) {
      if (!editor.isEditable) return null;
      if (!transactions.some((tr) => tr.selectionSet || tr.docChanged)) return null;
      const { selection } = newState;
      if (!selection.empty) return null;
      const componentStart = outermostSelfClosingComponentStart(selection.$head);
      if (componentStart === undefined) return null;
      return newState.tr.setSelection(NodeSelection.create(newState.doc, componentStart));
    },
  });
}
