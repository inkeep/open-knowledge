import { commentQuoteText } from '@inkeep/openknowledge-core/comments/leaf-text';
import type { EditorView } from '@tiptap/pm/view';
import type { Editor } from '@tiptap/react';
import { findMarkIdAt } from '../extensions/mark-identity';
import { findOwnsSelection } from '../find-replace/tiptap-find-replace-extension';
import { isFileNodeSelected } from './FileBubbleButtons';
import { isImageNodeSelected } from './ImageAlignButtons';

type BubbleMenuShowProps = {
  editor: Editor;
  view?: EditorView;
  element?: HTMLElement;
};

export function shouldShowBubbleMenu({ editor, view, element }: BubbleMenuShowProps): boolean {
  if (view && editor.isEditable && !editorOrMenuHasFocus(view, element)) return false;
  return selectionShowsBubbleMenu({ editor, view });
}

export function selectionShowsBubbleMenu({
  editor,
  view,
}: Pick<BubbleMenuShowProps, 'editor' | 'view'>): boolean {
  if (view?.dragging) return false;
  if (findOwnsSelection(editor.state)) return false;
  if (editor.isActive('codeBlock')) return false;
  if (isImageNodeSelected(editor)) return true;
  if (isFileNodeSelected(editor)) return true;
  if (editor.state.selection.empty) return false;
  const { from, to } = editor.state.selection;
  const text = commentQuoteText(editor.state.doc, from, to, ' ', { inlineOnly: true });
  if (!text.trim()) return false;
  return true;
}

export function editorOrMenuHasFocus(view: EditorView, element: HTMLElement | undefined): boolean {
  if (view.hasFocus()) return true;
  const { activeElement } = view.dom.ownerDocument;
  if (!element || !activeElement) return false;
  return element.contains(activeElement) || menuPopupHolds(element, activeElement);
}

function menuPopupHolds(element: HTMLElement, activeElement: Element): boolean {
  const triggers = element.querySelectorAll('[aria-expanded="true"][aria-controls]');
  return Array.from(triggers).some((trigger) => {
    const popupId = trigger.getAttribute('aria-controls');
    return (
      popupId !== null &&
      element.ownerDocument.getElementById(popupId)?.contains(activeElement) === true
    );
  });
}

export function shouldShowCommentOnlyBubble(props: BubbleMenuShowProps): boolean {
  if (isImageNodeSelected(props.editor) || isFileNodeSelected(props.editor)) return false;
  return shouldShowBubbleMenu(props);
}

export type AddLinkShortcutAction =
  | { kind: 'open-popover' }
  | { kind: 'edit-link'; markId: string };

export function assertNeverAddLinkAction(value: never): never {
  throw new Error(`Unhandled AddLinkShortcutAction variant: ${JSON.stringify(value as unknown)}`);
}

export function resolveAddLinkShortcutAction(editor: Editor): AddLinkShortcutAction | null {
  const { selection } = editor.state;
  if (selection.empty) {
    if (!editor.isActive('link')) return null;
    const markId = findMarkIdAt(editor.state, selection.from, 'link');
    return markId === null ? null : { kind: 'edit-link', markId };
  }
  if (!selectionShowsBubbleMenu({ editor })) return null;
  if (isImageNodeSelected(editor) || isFileNodeSelected(editor)) return null;
  return { kind: 'open-popover' };
}
