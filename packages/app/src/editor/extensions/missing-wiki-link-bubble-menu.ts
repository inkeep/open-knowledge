import type { Editor } from '@tiptap/core';
import { NodeSelection } from '@tiptap/pm/state';
import { EDITOR_BUBBLE_MENU_KEY } from '../bubble-menu/bubble-menu-key';
import { getInteractionLayer } from '../interaction-layer-host';

interface CreatePageControl {
  nodeId: string;
  element: HTMLElement;
  getPos: () => number | undefined;
}

// precedent #project-scope-as-one-unit app-wide: keyed by the editor instance, so an entry leaves with its project's editor.
const bubbleMenus = new WeakMap<Editor, HTMLElement>();
// precedent #project-scope-as-one-unit app-wide: keyed by the editor instance, so an entry leaves with its project's editor.
const createPageControls = new WeakMap<Editor, CreatePageControl>();

function requestBubbleMenuPosition(editor: Editor): void {
  if (
    editor.isEditable &&
    !editor.isDestroyed &&
    getInteractionLayer(editor).store.getSnapshot().clicked
  ) {
    editor.view.dispatch(editor.state.tr.setMeta(EDITOR_BUBBLE_MENU_KEY, 'updatePosition'));
  }
}

function selectsControlLink(editor: Editor, control: CreatePageControl): boolean {
  const { selection } = editor.state;
  return (
    editor.isEditable && selection instanceof NodeSelection && selection.from === control.getPos()
  );
}

export function attachBubbleMenu(editor: Editor, menu: HTMLElement): () => void {
  bubbleMenus.set(editor, menu);
  return () => {
    if (bubbleMenus.get(editor) === menu) bubbleMenus.delete(editor);
  };
}

export function showCreatePageControl(editor: Editor, control: CreatePageControl): () => void {
  createPageControls.set(editor, control);
  requestBubbleMenuPosition(editor);
  return () => {
    if (createPageControls.get(editor) === control) createPageControls.delete(editor);
    requestBubbleMenuPosition(editor);
  };
}

export function repositionMissingLinkBubbleMenu(editor: Editor): void {
  if (createPageControls.has(editor)) requestBubbleMenuPosition(editor);
}

export function isInMissingLinkBubbleMenu(
  editor: Editor,
  nodeId: string,
  element: Element,
): boolean {
  const control = createPageControls.get(editor);
  return (
    control?.nodeId === nodeId &&
    selectsControlLink(editor, control) &&
    bubbleMenus.get(editor)?.contains(element) === true
  );
}

export function clickedCreatePageControl(editor: Editor): HTMLElement | null {
  const control = createPageControls.get(editor);
  if (!control || !selectsControlLink(editor, control)) return null;
  const { activeNodeId, clicked } = getInteractionLayer(editor).store.getSnapshot();
  return clicked && activeNodeId === control.nodeId ? control.element : null;
}
