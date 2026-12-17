import type { EditorView } from '@tiptap/pm/view';
import { getEditorForDoc } from './active-editor';
import { type LandingHandle, startLanding, type TargetMetrics } from './landing-controller';
import { topmostVisiblePos } from './mode-switch-landing';
import { getEditorView } from './utils/get-editor-view';

export interface ViewportAnchor {
  pos: number;
  offset: number;
}

const KEPT_ANCHOR_TOLERANCE_PX = 2;

function editorViewForDoc(documentPath: string): EditorView | null {
  const editor = getEditorForDoc(documentPath);
  const view = editor ? getEditorView(editor) : undefined;
  return view && !view.isDestroyed ? view : null;
}

function lineInView(view: EditorView, container: HTMLElement, pos: number): TargetMetrics {
  const line = view.coordsAtPos(Math.min(pos, view.state.doc.content.size));
  return { top: line.top - container.getBoundingClientRect().top, height: line.bottom - line.top };
}

export function captureViewportAnchor(
  documentPath: string,
  container: HTMLElement,
  previous: ViewportAnchor | null,
): ViewportAnchor | null {
  const view = editorViewForDoc(documentPath);
  if (view === null) return null;
  if (
    previous !== null &&
    Math.abs(lineInView(view, container, previous.pos).top - previous.offset) <=
      KEPT_ANCHOR_TOLERANCE_PX
  ) {
    return previous;
  }
  const pos = topmostVisiblePos(view, container);
  if (pos === null) return null;
  const line = lineInView(view, container, pos);
  const lineBottom = line.top + line.height;
  return lineBottom > -line.height ? { pos, offset: line.top } : null;
}

export function landOnViewportAnchor(
  documentPath: string,
  container: HTMLElement,
  anchor: ViewportAnchor,
): LandingHandle | null {
  const view = editorViewForDoc(documentPath);
  if (view === null) return null;
  return startLanding({
    documentPath,
    container,
    contentColumn: view.dom,
    measureTarget: () => {
      if (view.isDestroyed) return null;
      const line = lineInView(view, container, anchor.pos);
      return { top: container.scrollTop + line.top - anchor.offset, height: line.height };
    },
    placement: 'top',
    intent: 'toggle',
    grade: 'exact',
    landedMode: 'wysiwyg',
  });
}
