import type { MiddlewareState } from '@floating-ui/dom';
import { autoUpdate, computePosition, flip, hide, offset, shift, size } from '@floating-ui/dom';
import { posToDOMRect } from '@tiptap/core';
import type { Editor } from '@tiptap/react';
import { useEditorState } from '@tiptap/react';
import { BubbleMenu } from '@tiptap/react/menus';
import { useLayoutEffect, useRef, useState } from 'react';
import { CommentBubbleButton } from '@/comments/CommentBubbleButton';
import { useCommentsAvailable } from '@/comments/provider';
import { Separator } from '@/components/ui/base-separator';
import { cn } from '@/lib/utils';
import { attachBubbleMenu } from '../extensions/missing-wiki-link-bubble-menu';
import { missingLinkBubbleMenuOffset } from '../extensions/missing-wiki-link-bubble-menu-placement';
import {
  deriveEditorClipOptions,
  deriveEditorShiftOptions,
  deriveEditorSizeOptions,
  SELECTION_SURFACE_GAP_PX,
  selectionRegionAnchor,
} from '../utils/editor-visible-region';
import { AskAiBubbleButton } from './AskAiBubbleButton';
import { BlockTypeSelector } from './BlockTypeSelector';
import { EDITOR_BUBBLE_MENU_KEY } from './bubble-menu-key';
import {
  editorOrMenuHasFocus,
  shouldShowBubbleMenu,
  shouldShowCommentOnlyBubble,
} from './bubble-menu-state';
import { FileBubbleButtons, isFileNodeSelected } from './FileBubbleButtons';
import { FootnoteBubbleButton } from './FootnoteBubbleButton';
import { ImageAlignButtons, isImageNodeSelected } from './ImageAlignButtons';
import { InlineFormatButtons } from './InlineFormatButtons';
import { LinkEditPopover } from './LinkEditPopover';
import { ViewInSourceBubbleButton } from './ViewInSourceBubbleButton';

export function BubbleMenuBar({
  editor,
  shortcutEnabled = true,
  commentOnly = false,
}: {
  editor: Editor;
  shortcutEnabled?: boolean;
  commentOnly?: boolean;
}) {
  const commentsAvailable = useCommentsAvailable();
  const menuRef = useRef<HTMLDivElement>(null);
  const [tooltipKey, setTooltipKey] = useState(0);
  const cleanupVisibleMenuRef = useRef<(() => void) | null>(null);
  const mountedEditorRef = useRef<Editor | null>(null);

  useLayoutEffect(() => {
    mountedEditorRef.current = editor;
    return () => {
      mountedEditorRef.current = null;
      cleanupVisibleMenuRef.current?.();
      cleanupVisibleMenuRef.current = null;
    };
  }, [editor]);

  const mode = useEditorState({
    editor,
    selector: (ctx) => {
      if (ctx.editor.state.selection.empty) return 'caret';
      if (isImageNodeSelected(ctx.editor)) return 'image';
      if (isFileNodeSelected(ctx.editor)) return 'file';
      return 'text';
    },
  });

  useLayoutEffect(() => {
    const bar = menuRef.current;
    if (commentOnly || !bar) return;
    return attachBubbleMenu(editor, bar);
  }, [editor, commentOnly]);

  const virtualEl = {
    getBoundingClientRect: () => {
      try {
        const { from, to } = editor.state.selection;
        return posToDOMRect(editor.view, from, to);
      } catch {
        return new DOMRect();
      }
    },
    contextElement: editor.view.dom,
  };

  const anchor = selectionRegionAnchor(editor);
  const clipOptions = deriveEditorClipOptions(editor, anchor);
  const shiftOptions = deriveEditorShiftOptions(editor, anchor);
  const sizeOptions = deriveEditorSizeOptions(editor);

  const selectionOffset = (state: MiddlewareState) =>
    commentOnly ? SELECTION_SURFACE_GAP_PX : missingLinkBubbleMenuOffset(editor, state);

  const onShow = () => {
    const popup = menuRef.current;
    if (!popup || mountedEditorRef.current !== editor) return;
    cleanupVisibleMenuRef.current?.();
    const stopAutoUpdate = autoUpdate(virtualEl, popup, () => {
      computePosition(virtualEl, popup, {
        placement: 'top',
        strategy: 'fixed',
        middleware: [
          offset(selectionOffset),
          flip(clipOptions),
          shift(shiftOptions),
          size(sizeOptions),
          hide(clipOptions),
        ],
      })
        .then(({ x, y, middlewareData }) => {
          if (popup.isConnected) {
            popup.style.position = 'fixed';
            popup.style.left = `${x}px`;
            popup.style.top = `${y}px`;
            popup.style.visibility = middlewareData.hide?.referenceHidden ? 'hidden' : 'visible';
          }
        })
        .catch((error: unknown) => {
          if (popup.isConnected) {
            console.warn('[bubble-menu] computePosition failed', error);
          }
        });
    });

    const view = editor.view;
    const ownerDocument = view.dom.ownerDocument;
    const onFocusIn = () => {
      if (editor.isEditable && !editorOrMenuHasFocus(view, popup)) {
        view.dispatch(view.state.tr.setMeta(EDITOR_BUBBLE_MENU_KEY, 'hide'));
      }
    };
    ownerDocument.addEventListener('focusin', onFocusIn, true);
    cleanupVisibleMenuRef.current = () => {
      ownerDocument.removeEventListener('focusin', onFocusIn, true);
      stopAutoUpdate();
    };
  };

  const onHide = () => {
    cleanupVisibleMenuRef.current?.();
    cleanupVisibleMenuRef.current = null;
    setTooltipKey((k) => k + 1);
  };

  if (commentOnly && !commentsAvailable) return null;

  return (
    <BubbleMenu
      pluginKey={EDITOR_BUBBLE_MENU_KEY}
      ref={menuRef}
      editor={editor}
      data-testid="bubble-menu-bar"
      appendTo={() => document.body}
      shouldShow={commentOnly ? shouldShowCommentOnlyBubble : shouldShowBubbleMenu}
      updateDelay={250}
      options={{
        onShow,
        onHide,
        strategy: 'fixed',
        placement: 'top',
        offset: selectionOffset,
        flip: clipOptions,
        shift: deriveEditorShiftOptions(editor, anchor, {
          pendingOffsetPx: SELECTION_SURFACE_GAP_PX,
        }),
        size: sizeOptions,
        hide: clipOptions,
      }}
      className={cn(
        'z-50 flex flex-wrap items-center gap-0.5 rounded-lg border bg-background p-1 shadow-md empty:hidden',
        !commentOnly &&
          mode === 'text' &&
          'max-sm:pointer-coarse:[&_button]:[--btn-size:--spacing(7)] max-sm:pointer-coarse:[&_button]:[--btn-h:--spacing(7)]',
      )}
    >
      {commentOnly ? (
        <CommentBubbleButton key={`${tooltipKey}-comment`} editor={editor} separated={false} />
      ) : mode === 'image' ? (
        <ImageAlignButtons key={`${tooltipKey}-img-align`} editor={editor} />
      ) : mode === 'file' ? (
        <FileBubbleButtons key={`${tooltipKey}-file`} editor={editor} />
      ) : (
        <>
          {mode === 'text' && (
            <>
              <BlockTypeSelector editor={editor} />
              <Separator orientation="vertical" className="mx-0.5 h-5 data-vertical:self-center" />
              <InlineFormatButtons key={tooltipKey} editor={editor} />
              <Separator orientation="vertical" className="mx-0.5 h-5 data-vertical:self-center" />
            </>
          )}
          <LinkEditPopover
            key={`${tooltipKey}-link`}
            editor={editor}
            shortcutEnabled={shortcutEnabled}
          />
          <FootnoteBubbleButton key={`${tooltipKey}-footnote`} editor={editor} />
          <ViewInSourceBubbleButton key={`${tooltipKey}-view-source`} editor={editor} />
          <CommentBubbleButton key={`${tooltipKey}-comment`} editor={editor} />
          <AskAiBubbleButton key={`${tooltipKey}-ask-ai`} />
        </>
      )}
    </BubbleMenu>
  );
}
