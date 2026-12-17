import { createRegistry } from '@inkeep/openknowledge-core/registry';
import { Extension } from '@tiptap/core';
import { GapCursor } from '@tiptap/pm/gapcursor';
import type { Node as ProseMirrorNode, ResolvedPos } from '@tiptap/pm/model';
import { NodeSelection, Plugin, PluginKey, Selection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { gapCursorAt } from './place-caret.ts';

interface NodeRange {
  from: number;
  to: number;
}

const registry = createRegistry();

function isGroupContainer(node: ProseMirrorNode): boolean {
  return (
    node.type.name === 'jsxComponent' &&
    Boolean(registry.get(String(node.attrs.componentName))?.emptyChildName)
  );
}

function isGapInGroupContainer(selection: Selection): selection is GapCursor {
  return selection instanceof GapCursor && isGroupContainer(selection.$head.parent);
}

function isShownSelection(view: EditorView, selection: Selection): boolean {
  const dom =
    selection instanceof NodeSelection
      ? view.nodeDOM(selection.from)
      : view.domAtPos(selection.from).node;
  const element = dom instanceof Element ? dom : dom?.parentElement;
  return element?.checkVisibility() ?? false;
}

function positionPast(selection: Selection, forward: boolean): number {
  const $edge = forward ? selection.$to : selection.$from;
  if (!$edge.parent.inlineContent) return forward ? selection.to : selection.from;
  return forward ? $edge.after() : $edge.before();
}

function shownCaretFrom(
  view: EditorView,
  $start: ResolvedPos,
  forward: boolean,
  bounds: NodeRange,
): Selection | null {
  let $pos = $start;
  for (;;) {
    const found = Selection.findFrom($pos, forward ? 1 : -1);
    if (!found || found.from < bounds.from || found.to > bounds.to) return null;
    if (isShownSelection(view, found)) return found;
    $pos = $pos.doc.resolve(positionPast(found, forward));
  }
}

function childRanges(container: ProseMirrorNode, contentStart: number): NodeRange[] {
  const ranges: NodeRange[] = [];
  container.forEach((child, offset) => {
    const from = contentStart + offset;
    ranges.push({ from, to: from + child.nodeSize });
  });
  return ranges;
}

function distanceTo(range: NodeRange, pos: number): number {
  return pos <= range.from ? range.from - pos : pos - range.to;
}

function nearestShownChild(
  view: EditorView,
  children: NodeRange[],
  pos: number,
): NodeRange | undefined {
  const shown = children.filter((range) => {
    const dom = view.nodeDOM(range.from);
    return dom instanceof Element && dom.checkVisibility();
  });
  const candidates = shown.length > 0 ? shown : children;
  let nearest: NodeRange | undefined;
  for (const range of candidates) {
    if (!nearest || distanceTo(range, pos) < distanceTo(nearest, pos)) nearest = range;
  }
  return nearest;
}

function caretInside(view: EditorView, child: NodeRange, forward: boolean): Selection | null {
  const $start = view.state.doc.resolve(forward ? child.from + 1 : child.to - 1);
  const inside = { from: child.from + 1, to: child.to - 1 };
  return shownCaretFrom(view, $start, forward, inside) ?? gapCursorAt($start);
}

function caretOutside(view: EditorView, container: NodeRange, forward: boolean): Selection | null {
  const { doc } = view.state;
  const $edge = doc.resolve(forward ? container.to : container.from);
  const wholeDocument = { from: 0, to: doc.content.size };
  return gapCursorAt($edge) ?? shownCaretFrom(view, $edge, forward, wholeDocument);
}

function caretForGap(view: EditorView, gap: GapCursor, leftBy: NodeRange | null): Selection | null {
  const { $head, head } = gap;
  const container = { from: $head.before(), to: $head.after() };
  if (leftBy && leftBy.from > container.from && leftBy.to < container.to) {
    return caretOutside(view, container, head > leftBy.from);
  }
  const child = nearestShownChild(view, childRanges($head.parent, $head.start()), head);
  return child ? caretInside(view, child, head <= child.from) : null;
}

const groupContainerGapCursorKey = new PluginKey('groupContainerGapCursor');

function correctedSelection(
  view: EditorView,
  gap: GapCursor,
  leftBy: NodeRange | null,
): Selection | null {
  const caret = caretForGap(view, gap, leftBy);
  return caret && !isGapInGroupContainer(caret) ? caret : null;
}

function groupContainerGapCursorPlugin(): Plugin {
  let keyHandlerRunning = false;
  let editorView: EditorView | null = null;
  return new Plugin({
    key: groupContainerGapCursorKey,
    props: {
      handleKeyDown: () => {
        keyHandlerRunning = true;
        queueMicrotask(() => {
          keyHandlerRunning = false;
        });
        return false;
      },
    },
    view(view) {
      editorView = view;
      return {
        update(updated, prevState) {
          if (prevState.doc === updated.state.doc) return;
          if (!isGapInGroupContainer(updated.state.selection)) return;
          queueMicrotask(() => {
            if (updated.isDestroyed) return;
            const { selection } = updated.state;
            if (!isGapInGroupContainer(selection)) return;
            const caret = correctedSelection(updated, selection, null);
            if (caret) updated.dispatch(updated.state.tr.setSelection(caret).scrollIntoView());
          });
        },
        destroy() {
          editorView = null;
        },
      };
    },
    appendTransaction(transactions, oldState, newState) {
      const { selection } = newState;
      if (!editorView || !isGapInGroupContainer(selection)) return null;
      if (editorView.state.doc !== newState.doc) return null;
      const movedByKey =
        keyHandlerRunning && transactions.every((tr) => tr.getMeta('pointer') !== true);
      const caret = correctedSelection(
        editorView,
        selection,
        movedByKey ? oldState.selection : null,
      );
      return caret ? newState.tr.setSelection(caret).scrollIntoView() : null;
    },
  });
}

export const GroupContainerGapCursor = Extension.create({
  name: 'groupContainerGapCursor',
  priority: 1000,
  addProseMirrorPlugins() {
    return [groupContainerGapCursorPlugin()];
  },
});
