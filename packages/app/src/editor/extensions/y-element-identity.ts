import type { EditorState } from '@tiptap/pm/state';
import { ySyncPluginKey } from '@tiptap/y-tiptap';
import { XmlElement, XmlFragment } from 'yjs';

function boundFragment(state: EditorState): XmlFragment | null {
  const sync: { type?: unknown } | undefined = ySyncPluginKey.getState(state);
  return sync?.type instanceof XmlFragment ? sync.type : null;
}

export function yElementAtPos(state: EditorState, pos: number): XmlElement | null {
  const fragment = boundFragment(state);
  const node = state.doc.nodeAt(pos);
  if (!fragment || !node) return null;
  const $pos = state.doc.resolve(pos);
  let element: XmlElement | null = null;
  for (let depth = 0; depth <= $pos.depth; depth++) {
    const child: unknown = (element ?? fragment).get($pos.index(depth));
    if (!(child instanceof XmlElement)) return null;
    element = child;
  }
  return element?.nodeName === node.type.name ? element : null;
}

export function posOfYElement(state: EditorState, element: XmlElement): number | null {
  const fragment = boundFragment(state);
  if (!fragment) return null;
  const indexes: number[] = [];
  let current: XmlFragment = element;
  while (current !== fragment) {
    const parent: unknown = current.parent;
    if (!(parent instanceof XmlFragment)) return null;
    const siblings: readonly unknown[] = parent.toArray();
    const index = siblings.indexOf(current);
    if (index < 0) return null;
    indexes.unshift(index);
    current = parent;
  }
  let container = state.doc;
  let pos = -1;
  for (const index of indexes) {
    if (index >= container.childCount) return null;
    pos += 1;
    for (let i = 0; i < index; i++) pos += container.child(i).nodeSize;
    container = container.child(index);
  }
  return container.type.name === element.nodeName ? pos : null;
}
