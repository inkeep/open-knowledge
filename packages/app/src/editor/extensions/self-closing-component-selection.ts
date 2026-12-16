import type { Editor } from '@tiptap/core';
import type { Node as PmNode, ResolvedPos, Slice } from '@tiptap/pm/model';
import { NodeSelection, Plugin, PluginKey, TextSelection } from '@tiptap/pm/state';
import { dropPoint } from '@tiptap/pm/transform';
import type { EditorView } from '@tiptap/pm/view';
import { getDescriptor, hasEditableChildren } from '../registry/index.ts';

export function isSelfClosingComponent(node: PmNode): boolean {
  return (
    node.type.name === 'jsxComponent' &&
    !hasEditableChildren(getDescriptor(String(node.attrs.componentName)))
  );
}

function outermostSelfClosingComponentDepth($pos: ResolvedPos): number | undefined {
  for (let depth = 1; depth <= $pos.depth; depth += 1) {
    if (isSelfClosingComponent($pos.node(depth))) return depth;
  }
  return undefined;
}

export function positionOutsideSelfClosingComponent(doc: PmNode, pos: number): number {
  const $pos = doc.resolve(pos);
  const depth = outermostSelfClosingComponentDepth($pos);
  return depth === undefined ? pos : $pos.after(depth);
}

function dropOutsideSelfClosingComponent(
  view: EditorView,
  event: DragEvent,
  slice: Slice,
  moved: boolean,
): boolean {
  if (event.dataTransfer && event.dataTransfer.files.length > 0) return false;
  if (slice.size === 0) return false;
  const hit = view.posAtCoords({ left: event.clientX, top: event.clientY });
  if (!hit) return false;
  const { doc } = view.state;
  const target = positionOutsideSelfClosingComponent(doc, hit.pos);
  if (target === hit.pos) return false;
  const insertPos = dropPoint(doc, target, slice) ?? target;
  const tr = view.state.tr;
  if (moved) {
    const dragging = view.dragging;
    if (dragging && 'node' in dragging && dragging.node instanceof NodeSelection) {
      dragging.node.replace(tr);
    } else {
      tr.deleteSelection();
    }
  }
  const pos = tr.mapping.map(insertPos);
  const node =
    slice.openStart === 0 && slice.openEnd === 0 && slice.content.childCount === 1
      ? slice.content.firstChild
      : null;
  const beforeInsert = tr.doc;
  if (node) tr.replaceRangeWith(pos, pos, node);
  else tr.replaceRange(pos, pos, slice);
  if (tr.doc.eq(beforeInsert)) return true;
  const $pos = tr.doc.resolve(pos);
  if (node && NodeSelection.isSelectable(node) && $pos.nodeAfter?.sameMarkup(node)) {
    tr.setSelection(new NodeSelection($pos));
  } else {
    let end = tr.mapping.map(insertPos);
    tr.mapping.maps.at(-1)?.forEach((_from, _to, _newFrom, newTo) => {
      end = newTo;
    });
    const $end = tr.doc.resolve(end);
    tr.setSelection(
      view.someProp('createSelectionBetween', (create) => create(view, $pos, $end)) ??
        TextSelection.between($pos, $end),
    );
  }
  view.focus();
  view.dispatch(tr.setMeta('uiEvent', 'drop'));
  return true;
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
    props: {
      handleDrop: dropOutsideSelfClosingComponent,
    },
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
      const componentDepth = outermostSelfClosingComponentDepth(selection.$head);
      if (componentDepth === undefined) return null;
      return newState.tr.setSelection(
        NodeSelection.create(newState.doc, selection.$head.before(componentDepth)),
      );
    },
  });
}
