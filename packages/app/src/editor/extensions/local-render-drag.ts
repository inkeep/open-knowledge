import { Extension } from '@tiptap/core';
import { NodeSelection, Plugin } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { isLocalRenderSchemeUrl } from '@/lib/local-render';

function rendersLocalCopy(target: EventTarget | null): Element | null {
  if (!(target instanceof Element)) return null;
  const media = target.closest('img, video, audio');
  const src = media?.getAttribute('src');
  return media !== null && typeof src === 'string' && isLocalRenderSchemeUrl(src) ? media : null;
}

function selectionOfNodeRendering(view: EditorView, element: Element): NodeSelection | null {
  let rendering: number | null = null;
  view.state.doc.descendants((node, pos) => {
    const dom = view.nodeDOM(pos);
    if (dom === null || !dom.contains(element)) return false;
    if (NodeSelection.isSelectable(node)) rendering = pos;
    return true;
  });
  return rendering === null ? null : NodeSelection.create(view.state.doc, rendering);
}

function moveLocalCopy(view: EditorView, event: DragEvent): void {
  const transfer = event.dataTransfer;
  if (transfer === null || !view.editable) return;
  const media = rendersLocalCopy(event.target);
  if (media === null) return;
  const selection = selectionOfNodeRendering(view, media);
  if (selection === null) return;
  const dragging = { slice: selection.content(), move: true, node: selection };
  transfer.clearData();
  view.dragging = dragging;
  media.addEventListener(
    'dragend',
    () => {
      view.dragging = null;
    },
    { once: true },
  );
}

export const LocalRenderDrag = Extension.create({
  name: 'localRenderDrag',

  addProseMirrorPlugins() {
    return [
      new Plugin({
        props: {
          handleDOMEvents: {
            dragstart: (view, event) => view.editable && rendersLocalCopy(event.target) !== null,
          },
        },
        view(view) {
          const onDragStart = (event: DragEvent) => moveLocalCopy(view, event);
          view.dom.addEventListener('dragstart', onDragStart, true);
          return {
            destroy: () => view.dom.removeEventListener('dragstart', onDragStart, true),
          };
        },
      }),
    ];
  },
});
