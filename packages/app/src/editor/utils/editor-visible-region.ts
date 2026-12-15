import type { DetectOverflowOptions, MiddlewareState, ShiftOptions } from '@floating-ui/dom';
import type { Editor } from '@tiptap/react';
import { publishedAskComposerHeightPx } from '@/editor/ask-composer-inset';
import { DOCUMENT_SCROLL_HOST_SELECTOR } from '@/editor/document-scrollports';
import { pinnedHeaderOverlapPx } from '@/editor/frozen-header-geometry';
import { getEditorView } from './get-editor-view';

interface RegionInsets {
  top: number;
  bottom: number;
}

interface SurfaceInsets extends RegionInsets {
  left: number;
  right: number;
}

type EditorClipOptions = Omit<DetectOverflowOptions, 'boundary' | 'padding'> & {
  boundary?: Element;
  padding: RegionInsets;
};

type EditorShiftOptions = Omit<ShiftOptions, 'boundary' | 'padding' | 'mainAxis' | 'crossAxis'> & {
  boundary?: Element;
  mainAxis: true;
  crossAxis: true;
  padding: SurfaceInsets;
};

export type RegionAnchor = () => Node | null;

export function docPosRegionAnchor(editor: Editor, pos: number): RegionAnchor {
  return () => getEditorView(editor)?.domAtPos(pos).node ?? null;
}

export function selectionRegionAnchor(editor: Editor): RegionAnchor {
  return () => {
    const view = getEditorView(editor);
    return view ? view.domAtPos(view.state.selection.from).node : null;
  };
}

interface EditorSizeOptions {
  apply: (state: Pick<MiddlewareState, 'elements'>) => void;
}

// precedent #floating-ui-positioning
export function deriveEditorClipOptions(
  editor: Editor,
  anchor: RegionAnchor,
): () => EditorClipOptions {
  return () => {
    const boundary = resolveRegionBoundary(editor);
    const padding = {
      top: regionTopInsetPx(editor, boundary, anchor),
      bottom: publishedAskComposerHeightPx() + readRootInlinePxVar('--conflict-footer-height'),
    };
    return boundary ? { boundary, padding } : { padding };
  };
}

export function editorVisibleBand(editor: Editor, pos: number): { top: number; bottom: number } {
  const { boundary, padding } = deriveEditorClipOptions(editor, docPosRegionAnchor(editor, pos))();
  const box = boundary?.getBoundingClientRect() ?? { top: 0, bottom: window.innerHeight };
  const top = box.top + padding.top;
  return { top, bottom: Math.max(top, box.bottom - padding.bottom) };
}

function regionTopInsetPx(editor: Editor, boundary: Element | null, anchor: RegionAnchor): number {
  const view = getEditorView(editor);
  if (!boundary || !view) return 0;
  return pinnedHeaderOverlapPx(view.dom, boundary.getBoundingClientRect().top, anchor);
}

function resolveRegionBoundary(editor: Editor): Element | null {
  return getEditorView(editor)?.dom.closest(DOCUMENT_SCROLL_HOST_SELECTOR) ?? null;
}

export const SELECTION_SURFACE_GAP_PX = 8;

const PANE_GUTTER_PX = 8;

export function deriveEditorShiftOptions(
  editor: Editor,
  anchor: RegionAnchor,
  { pendingOffsetPx = 0 }: { pendingOffsetPx?: number } = {},
): (state: Pick<MiddlewareState, 'placement'>) => EditorShiftOptions {
  const clip = deriveEditorClipOptions(editor, anchor);
  return (state) => {
    const { padding, ...boundaryOptions } = clip();
    const side = state.placement.split('-')[0];
    const pendingY = side === 'top' ? -pendingOffsetPx : side === 'bottom' ? pendingOffsetPx : 0;
    return {
      ...boundaryOptions,
      mainAxis: true,
      crossAxis: true,
      padding: {
        top: padding.top - pendingY,
        bottom: padding.bottom + pendingY,
        left: PANE_GUTTER_PX,
        right: PANE_GUTTER_PX,
      },
    };
  };
}

export interface EditorShiftBounds {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export function editorShiftBounds(
  editor: Editor,
  anchor: RegionAnchor,
  state: Pick<MiddlewareState, 'placement'>,
): EditorShiftBounds | null {
  const { boundary, padding } = deriveEditorShiftOptions(editor, anchor)(state);
  if (!boundary) return null;
  const box = boundary.getBoundingClientRect();
  return {
    top: box.top + padding.top,
    right: box.right - padding.right,
    bottom: box.bottom - padding.bottom,
    left: box.left + padding.left,
  };
}

export function deriveEditorSizeOptions(
  editor: Editor,
  { authorMaxWidth }: { authorMaxWidth?: string } = {},
): () => EditorSizeOptions {
  return () => ({
    apply({ elements }) {
      const regionWidth = editorRegionWidthPx(editor);
      if (regionWidth === null) {
        elements.floating.style.maxWidth = '';
        return;
      }
      elements.floating.style.maxWidth = authorMaxWidth
        ? `min(${authorMaxWidth}, ${regionWidth}px)`
        : `${regionWidth}px`;
    },
  });
}

export function editorRegionWidthPx(editor: Editor): number | null {
  const boundary = resolveRegionBoundary(editor);
  if (!boundary) return null;
  return Math.max(0, boundary.getBoundingClientRect().width - PANE_GUTTER_PX * 2);
}

function readRootInlinePxVar(name: string): number {
  const value = Number.parseFloat(document.documentElement.style.getPropertyValue(name));
  return Number.isFinite(value) ? value : 0;
}
