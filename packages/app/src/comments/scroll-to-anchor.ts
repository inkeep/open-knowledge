import type { Editor } from '@tiptap/react';
import { type NavigationSeam, runScrollNavigation } from '@/editor/scroll-restore-coordination';
import { getEditorView } from '@/editor/utils/get-editor-view';
import { smoothScrollBehavior } from '@/hooks/use-reduced-motion';

const BOTTOM_ROOM_PX = 220;

const LEAD_PX = 24;

export interface AnchorViewport {
  anchorTop: number;
  anchorBottom: number;
  viewTop: number;
  viewBottom: number;
  insetTop: number;
}

export function scrollDeltaForAnchor(v: AnchorViewport): number {
  const restTop = v.viewTop + v.insetTop;
  const restBottom = v.viewBottom - BOTTOM_ROOM_PX;
  if (v.anchorTop >= restTop && v.anchorBottom <= restBottom) return 0;
  return v.anchorTop - (restTop + LEAD_PX);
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

export function scrollAnchorIntoView(
  editor: Editor,
  range: { from: number; to: number },
  documentPath: string,
  opts?: {
    instant?: boolean;
    seam?: NavigationSeam;
  },
): boolean {
  const seam = opts?.seam ?? 'comment-reveal';
  const view = getEditorView(editor);
  if (!view) return false;
  const container = findScrollContainer(view.dom);
  if (!container) {
    return runScrollNavigation(documentPath, seam, () => editor.commands.scrollIntoView());
  }
  let start: { top: number; bottom: number };
  let end: { top: number; bottom: number };
  try {
    start = view.coordsAtPos(range.from);
    end = view.coordsAtPos(range.to);
  } catch {
    return false;
  }
  const box = container.getBoundingClientRect();
  const clip = clipBox(clippingAncestors(container));
  const delta = scrollDeltaForAnchor({
    anchorTop: start.top,
    anchorBottom: Math.max(start.bottom, end.bottom),
    viewTop: box.top,
    viewBottom: Math.min(box.bottom, clip.bottom),
    insetTop: Math.max(scrollportInsetTop(container), clip.top - box.top),
  });
  if (delta === 0) return true;
  return runScrollNavigation(documentPath, seam, () =>
    container.scrollTo({
      top: container.scrollTop + delta,
      behavior: opts?.instant ? 'auto' : smoothScrollBehavior(),
    }),
  );
}
