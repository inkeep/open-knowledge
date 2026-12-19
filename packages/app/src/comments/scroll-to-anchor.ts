import type { Node as PMNode } from '@tiptap/pm/model';
import type { EditorView } from '@tiptap/pm/view';
import type { Editor } from '@tiptap/react';
import { startLanding, type TargetMetrics } from '@/editor/landing-controller';
import {
  claimScrollerForNavigation,
  type NavigationSeam,
  runScrollNavigation,
} from '@/editor/scroll-restore-coordination';
import { getEditorView } from '@/editor/utils/get-editor-view';
import { smoothScrollBehavior } from '@/hooks/use-reduced-motion';

const BOTTOM_ROOM_PX = 220;

const LEAD_PX = 24;

interface AnchorRange {
  readonly from: number;
  readonly to: number;
}

export interface AnchorViewport {
  anchorTop: number;
  anchorBottom: number;
  viewTop: number;
  viewBottom: number;
  insetTop: number;
}

function restingDelta(v: AnchorViewport): number {
  return v.anchorTop - (v.viewTop + v.insetTop + LEAD_PX);
}

export function scrollDeltaForAnchor(v: AnchorViewport): number {
  const restTop = v.viewTop + v.insetTop;
  const restBottom = v.viewBottom - BOTTOM_ROOM_PX;
  if (v.anchorTop >= restTop && v.anchorBottom <= restBottom) return 0;
  return restingDelta(v);
}

export function findScrollContainer(el: HTMLElement | null): HTMLElement | null {
  let node = el?.parentElement ?? null;
  while (node) {
    const overflowY = getComputedStyle(node).overflowY;
    if (overflowY === 'auto' || overflowY === 'scroll') return node;
    node = node.parentElement;
  }
  return null;
}

export function clippingAncestors(el: HTMLElement): HTMLElement[] {
  const found: HTMLElement[] = [];
  for (
    let node = el.parentElement;
    node && node !== document.documentElement;
    node = node.parentElement
  ) {
    if (getComputedStyle(node).overflowY !== 'visible') found.push(node);
  }
  return found;
}

export function clipBox(ancestors: readonly HTMLElement[]): { top: number; bottom: number } {
  let top = 0;
  let bottom = window.innerHeight;
  for (const node of ancestors) {
    const paddingTop = node.getBoundingClientRect().top + node.clientTop;
    top = Math.max(top, paddingTop);
    bottom = Math.min(bottom, paddingTop + node.clientHeight);
  }
  return { top, bottom };
}

export function scrollportInsetTop(container: HTMLElement): number {
  const value = Number.parseFloat(getComputedStyle(container).scrollPaddingTop);
  return Number.isFinite(value) ? value : 0;
}

function measureAnchorViewport(
  view: EditorView,
  range: AnchorRange,
  container: HTMLElement,
): AnchorViewport | null {
  let start: { top: number; bottom: number };
  let end: { top: number; bottom: number };
  try {
    start = view.coordsAtPos(range.from);
    end = view.coordsAtPos(range.to);
  } catch {
    return null;
  }
  const box = container.getBoundingClientRect();
  const clip = clipBox(clippingAncestors(container));
  return {
    anchorTop: start.top,
    anchorBottom: Math.max(start.bottom, end.bottom),
    viewTop: box.top,
    viewBottom: Math.min(box.bottom, clip.bottom),
    insetTop: Math.max(scrollportInsetTop(container), clip.top - box.top),
  };
}

export function scrollAnchorIntoView(
  editor: Editor,
  locate: (doc: PMNode) => AnchorRange | null,
  documentPath: string,
  opts?: {
    instant?: boolean;
    seam?: NavigationSeam;
  },
): boolean {
  const seam = opts?.seam ?? 'comment-reveal';
  const view = getEditorView(editor);
  if (!view) return false;
  let located = { doc: view.state.doc, range: locate(view.state.doc) };
  if (located.range === null) return false;
  const container = findScrollContainer(view.dom);
  if (!container) {
    return runScrollNavigation(documentPath, seam, () => editor.commands.scrollIntoView());
  }
  const measure = (): AnchorViewport | null => {
    const { doc } = view.state;
    if (located.doc !== doc) located = { doc, range: locate(doc) };
    return located.range && measureAnchorViewport(view, located.range, container);
  };
  const viewport = measure();
  if (viewport === null) return false;
  const delta = scrollDeltaForAnchor(viewport);
  if (delta === 0) {
    claimScrollerForNavigation(documentPath, seam);
    return true;
  }
  const isShown = () => view.dom.checkVisibility({ visibilityProperty: true });
  const measureTarget = (): TargetMetrics | null => {
    const current = isShown() ? measure() : null;
    return current && { top: container.scrollTop + restingDelta(current), height: 0 };
  };
  const needsLanding = !opts?.instant && Math.abs(delta) > container.clientHeight && isShown();
  return runScrollNavigation(documentPath, seam, () => {
    if (!needsLanding) {
      container.scrollTo({
        top: container.scrollTop + delta,
        behavior: opts?.instant ? 'auto' : smoothScrollBehavior(),
      });
      return;
    }
    startLanding({
      documentPath,
      container,
      contentColumn: view.dom,
      measureTarget,
      readyToSettle: () => measureTarget() !== null,
      placement: 'top',
      intent: 'toggle',
      grade: 'exact',
      landedMode: 'wysiwyg',
      yieldsToNewLanding: true,
    });
  });
}
