import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { Selection, TextSelection } from '@tiptap/pm/state';
import type { EditorView as ProseMirrorView } from '@tiptap/pm/view';

type HeldKey = { kind: 'key'; key: string; code: string; shiftKey: boolean; altKey: boolean };

export type HeldInput = { kind: 'text'; text: string } | { kind: 'paste'; text: string } | HeldKey;

const REPLAYED_KEYS = new Set([
  'Enter',
  'Backspace',
  'Delete',
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
]);

export function heldKeyInput(event: KeyboardEvent, replaysAltChords: boolean): HeldInput | null {
  if (event.isComposing || event.ctrlKey || event.metaKey) return null;
  if ([...event.key].length === 1) return { kind: 'text', text: event.key };
  if (!REPLAYED_KEYS.has(event.key) || (event.altKey && !replaysAltChords)) return null;
  return {
    kind: 'key',
    key: event.key,
    code: event.code,
    shiftKey: event.shiftKey,
    altKey: event.altKey,
  };
}

export function keyboardEventFor(held: HeldKey): KeyboardEvent {
  return new KeyboardEvent('keydown', {
    key: held.key,
    code: held.code,
    shiftKey: held.shiftKey,
    altKey: held.altKey,
    bubbles: true,
    cancelable: true,
  });
}

export function replayIntoProseMirror(view: ProseMirrorView, input: readonly HeldInput[]): void {
  if (!view.editable) return;
  for (const item of input) {
    if (item.kind === 'key') {
      const event = keyboardEventFor(item);
      const handled = view.someProp('handleKeyDown', (handler) => handler(view, event));
      if (!handled) applyKeyTheBrowserWould(view, item);
      continue;
    }
    if (item.kind === 'paste') {
      view.pasteText(item.text);
      continue;
    }
    const { from, to } = view.state.selection;
    const insert = () => view.state.tr.insertText(item.text, from, to);
    const handled = view.someProp('handleTextInput', (handler) =>
      handler(view, from, to, item.text, insert),
    );
    if (!handled) view.dispatch(insert().scrollIntoView());
  }
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function clusterLengthAt(text: string, index: number): number {
  return graphemes.segment(text).containing(index)?.segment.length ?? 1;
}

function inlineStep(doc: ProseMirrorNode, pos: number, dir: -1 | 1): number | null {
  const $pos = doc.resolve(pos);
  const node = dir < 0 ? $pos.nodeBefore : $pos.nodeAfter;
  if (node === null) return null;
  if (!node.isText) return pos + dir * node.nodeSize;
  const text = node.text ?? '';
  return pos + dir * clusterLengthAt(text, dir < 0 ? text.length - 1 : 0);
}

function horizontalTarget(doc: ProseMirrorNode, head: number, dir: -1 | 1): number | null {
  const step = inlineStep(doc, head, dir);
  if (step !== null) return step;
  const $head = doc.resolve(head);
  if ($head.depth === 0) return null;
  const outside = doc.resolve(dir < 0 ? $head.before() : $head.after());
  const next = Selection.findFrom(outside, dir, true);
  return next === null ? null : next.head;
}

function verticalTarget(view: ProseMirrorView, head: number, dir: -1 | 1): number | null {
  const coords = view.coordsAtPos(head);
  if (!view.endOfTextblock(dir < 0 ? 'up' : 'down')) {
    const lineHeight = coords.bottom - coords.top;
    const top = dir < 0 ? coords.top - lineHeight / 2 : coords.bottom + lineHeight / 2;
    return view.posAtCoords({ left: coords.left, top })?.pos ?? null;
  }
  const { doc } = view.state;
  const $head = doc.resolve(head);
  if ($head.depth === 0) return null;
  const adjacent = Selection.findFrom(
    doc.resolve(dir < 0 ? $head.before() : $head.after()),
    dir,
    true,
  );
  if (adjacent === null) return null;
  const line = view.coordsAtPos(adjacent.head);
  const found = view.posAtCoords({ left: coords.left, top: (line.top + line.bottom) / 2 });
  return found !== null && doc.resolve(found.pos).parent === doc.resolve(adjacent.head).parent
    ? found.pos
    : adjacent.head;
}

function textDirectionAt(view: ProseMirrorView, pos: number): 'ltr' | 'rtl' {
  const $pos = view.state.doc.resolve(pos);
  if ($pos.parent.inlineContent) {
    const here = view.coordsAtPos(pos);
    for (const near of [pos - 1, pos + 1]) {
      if (near < $pos.start() || near > $pos.end()) continue;
      const there = view.coordsAtPos(near);
      const middle = (there.top + there.bottom) / 2;
      if (middle <= here.top || middle >= here.bottom || Math.abs(there.left - here.left) <= 1)
        continue;
      const leftOnScreen = there.left < here.left;
      const earlierInText = near < pos;
      return leftOnScreen === earlierInText ? 'ltr' : 'rtl';
    }
  }
  return getComputedStyle(view.dom).direction === 'rtl' ? 'rtl' : 'ltr';
}

function visualStep(view: ProseMirrorView, key: 'ArrowLeft' | 'ArrowRight'): -1 | 1 {
  const leftward = key === 'ArrowLeft';
  const ltr = textDirectionAt(view, view.state.selection.head) === 'ltr';
  return leftward === ltr ? -1 : 1;
}

function caretTarget(view: ProseMirrorView, held: HeldKey): number | null {
  const { selection, doc } = view.state;
  const { $head, head } = selection;
  switch (held.key) {
    case 'ArrowLeft':
    case 'ArrowRight': {
      const dir = visualStep(view, held.key);
      if (!held.shiftKey && !selection.empty) return dir < 0 ? selection.from : selection.to;
      return horizontalTarget(doc, head, dir);
    }
    case 'ArrowUp':
      return verticalTarget(view, head, -1);
    case 'ArrowDown':
      return verticalTarget(view, head, 1);
    case 'Home':
      return $head.parent.inlineContent ? $head.start() : null;
    case 'End':
      return $head.parent.inlineContent ? $head.end() : null;
    default:
      return null;
  }
}

function applyKeyTheBrowserWould(view: ProseMirrorView, held: HeldKey): void {
  const { selection, doc, tr } = view.state;
  if (held.key === 'Backspace' || held.key === 'Delete') {
    if (!selection.empty) {
      view.dispatch(tr.deleteSelection().scrollIntoView());
      return;
    }
    const dir = held.key === 'Backspace' ? -1 : 1;
    const target = inlineStep(doc, selection.head, dir);
    if (target === null) return;
    const [from, to] = dir < 0 ? [target, selection.head] : [selection.head, target];
    view.dispatch(tr.delete(from, to).scrollIntoView());
    return;
  }
  const target = caretTarget(view, held);
  if (target === null || !doc.resolve(target).parent.inlineContent) return;
  const next = held.shiftKey
    ? TextSelection.create(doc, selection.anchor, target)
    : TextSelection.create(doc, target);
  view.dispatch(tr.setSelection(next).scrollIntoView());
}
