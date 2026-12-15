import { DROP_CURSOR_OPTIONS } from '@inkeep/openknowledge-core/extensions/shared';
import { Extension } from '@tiptap/core';
import type { NodeType, Node as ProseMirrorNode, Schema } from '@tiptap/pm/model';
import { NodeSelection, Plugin, PluginKey, Selection } from '@tiptap/pm/state';
import type { EditorView } from '@tiptap/pm/view';
import { hasSidebarDragType, parseThisWindowSidebarDragPayload } from '@/lib/sidebar-drag';
import { existingPathInsertContent } from '../image-upload/existing-path-content';
import { getDescriptor, hasEditableChildren } from '../registry/index.ts';
import {
  canInsertThisWindowSidebarDrag,
  SIDEBAR_DROP_INSERT_ATTRIBUTE,
  sidebarDropReference,
} from '../sidebar-drop';
import { dispatchAsOwnUndoStep } from '../undo-isolation';

const key = new PluginKey('okSidebarDropInsert');
const SIDEBAR_INSERT_DRAG_ACTIVE_ATTRIBUTE = 'data-sidebar-insert-drag-active';

type DropCoords = { left: number; top: number };
type Rect = { left: number; right: number; top: number; bottom: number };

const textOnlyTypesBySchema = new WeakMap<Schema, ReadonlySet<NodeType>>();

function textOnlyNodeTypes(schema: Schema): ReadonlySet<NodeType> {
  const cached = textOnlyTypesBySchema.get(schema);
  if (cached) return cached;
  const types = Object.values(schema.nodes);
  const inlineNodes = types.filter((type) => type.isInline && !type.isText);
  const textOnly = new Set(
    types.filter(
      (type) =>
        type.inlineContent && !inlineNodes.some((inline) => type.contentMatch.matchType(inline)),
    ),
  );
  textOnlyTypesBySchema.set(schema, textOnly);
  return textOnly;
}

export function isClosedToSidebarDrop(node: ProseMirrorNode): boolean {
  if (textOnlyNodeTypes(node.type.schema).has(node.type)) return true;
  return (
    node.type.name === 'jsxComponent' &&
    !hasEditableChildren(getDescriptor(node.attrs.componentName as string))
  );
}

function sidebarDropTarget(view: EditorView, coords: DropCoords): number | null {
  const hit = view.posAtCoords(coords);
  if (!hit) return null;
  const $pos = view.state.doc.resolve(hit.pos);
  for (let depth = 1; depth <= $pos.depth; depth++) {
    const node = $pos.node(depth);
    if (!isClosedToSidebarDrop(node)) continue;
    const before = $pos.before(depth);
    const after = $pos.after(depth);
    const start = view.coordsAtPos(before, 1);
    const end = view.coordsAtPos(after, -1);
    const pointerFirst = node.isInline
      ? coords.left < (start.left + end.right) / 2
      : coords.top < (start.top + end.bottom) / 2;
    return pointerFirst ? before : after;
  }
  return hit.pos;
}

class SidebarDropLine {
  private element: HTMLElement | null = null;
  private readonly view: EditorView;

  constructor(view: EditorView) {
    this.view = view;
  }

  show(pos: number): void {
    const view = this.view;
    const parent = view.dom.offsetParent;
    if (!(parent instanceof HTMLElement)) {
      this.hide();
      return;
    }
    const $pos = view.state.doc.resolve(pos);
    const isBlock = !$pos.parent.inlineContent;
    const editorRect = view.dom.getBoundingClientRect();
    const scaleX = editorRect.width / view.dom.offsetWidth;
    const scaleY = editorRect.height / view.dom.offsetHeight;
    const rect = (isBlock && this.blockRect(pos, scaleY)) || this.caretRect(pos, scaleX);

    if (!this.element) {
      this.element = parent.appendChild(document.createElement('div'));
      this.element.style.cssText =
        'position: absolute; z-index: 50; pointer-events: none; outline: 1px solid transparent; outline-offset: -1px;';
      this.element.style.backgroundColor = DROP_CURSOR_OPTIONS.color;
    }
    this.element.classList.toggle('prosemirror-dropcursor-block', isBlock);
    this.element.classList.toggle('prosemirror-dropcursor-inline', !isBlock);

    const parentRect = parent.getBoundingClientRect();
    const parentLeft =
      parentRect.left - parent.scrollLeft * (parentRect.width / parent.offsetWidth);
    const parentTop = parentRect.top - parent.scrollTop * (parentRect.height / parent.offsetHeight);
    this.element.style.left = `${(rect.left - parentLeft) / scaleX}px`;
    this.element.style.top = `${(rect.top - parentTop) / scaleY}px`;
    this.element.style.width = `${(rect.right - rect.left) / scaleX}px`;
    this.element.style.height = `${(rect.bottom - rect.top) / scaleY}px`;
  }

  hide(): void {
    this.element?.remove();
    this.element = null;
  }

  get shown(): boolean {
    return this.element !== null;
  }

  private blockRect(pos: number, scaleY: number): Rect | null {
    const view = this.view;
    const $pos = view.state.doc.resolve(pos);
    const before = $pos.nodeBefore;
    const after = $pos.nodeAfter;
    if (!before && !after) return null;
    const neighbor = view.nodeDOM(pos - (before ? before.nodeSize : 0));
    if (!(neighbor instanceof Element)) return null;
    const neighborRect = neighbor.getBoundingClientRect();
    let top = before ? neighborRect.bottom : neighborRect.top;
    const next = before && after ? view.nodeDOM(pos) : null;
    if (next instanceof Element) top = (top + next.getBoundingClientRect().top) / 2;
    const half = (DROP_CURSOR_OPTIONS.width / 2) * scaleY;
    return {
      left: neighborRect.left,
      right: neighborRect.right,
      top: top - half,
      bottom: top + half,
    };
  }

  private caretRect(pos: number, scaleX: number): Rect {
    const coords = this.view.coordsAtPos(pos);
    const half = (DROP_CURSOR_OPTIONS.width / 2) * scaleX;
    return {
      left: coords.left - half,
      right: coords.left + half,
      top: coords.top,
      bottom: coords.bottom,
    };
  }
}

export const SidebarDropInsert = Extension.create<{ docName: string }>({
  name: 'sidebarDropInsert',

  addOptions() {
    return { docName: '' };
  },

  addProseMirrorPlugins() {
    const docName = this.options.docName;
    return [
      new Plugin({
        key,
        props: {
          attributes: { [SIDEBAR_DROP_INSERT_ATTRIBUTE]: '' },
        },
        view(view) {
          const line = new SidebarDropLine(view);
          let lastCoords: DropCoords | null = null;
          let dragListeners: AbortController | null = null;
          const clearLine = () => {
            lastCoords = null;
            line.hide();
          };
          const finishDrag = () => {
            dragListeners?.abort();
            dragListeners = null;
            view.dom.removeAttribute(SIDEBAR_INSERT_DRAG_ACTIVE_ATTRIBUTE);
            clearLine();
          };
          const showAt = (coords: DropCoords) => {
            const target = sidebarDropTarget(view, coords);
            if (target === null) line.hide();
            else line.show(target);
          };
          const onDragStart = (event: DragEvent) => {
            if (
              event.defaultPrevented ||
              !hasSidebarDragType(event.dataTransfer) ||
              !canInsertThisWindowSidebarDrag()
            ) {
              return;
            }
            const source = event.composedPath()[0];
            if (!(source instanceof Node)) return;

            finishDrag();
            dragListeners = new AbortController();
            const options = { capture: true, signal: dragListeners.signal };
            source.addEventListener('dragend', finishDrag, options);
            const onPointerResume = (input: PointerEvent) => {
              if (
                input.isTrusted &&
                input.pointerType === 'mouse' &&
                input.buttons === 0 &&
                !source.isConnected
              ) {
                finishDrag();
              }
            };
            window.addEventListener('pointerup', onPointerResume, options);
            window.addEventListener('pointermove', onPointerResume, options);
            view.dom.setAttribute(SIDEBAR_INSERT_DRAG_ACTIVE_ATTRIBUTE, '');
          };
          const onDragOver = (event: DragEvent) => {
            const dataTransfer = event.dataTransfer;
            if (!dataTransfer || !hasSidebarDragType(dataTransfer)) return;
            event.preventDefault();
            event.stopPropagation();
            dataTransfer.dropEffect = 'copy';
            lastCoords = { left: event.clientX, top: event.clientY };
            showAt(lastCoords);
          };
          const onDragEnter = (event: DragEvent) => {
            if (canInsertThisWindowSidebarDrag()) onDragOver(event);
          };
          const onDragLeave = (event: DragEvent) => {
            const next = event.relatedTarget;
            if (next instanceof Node && view.dom.contains(next)) return;
            clearLine();
          };
          const onDrop = (event: DragEvent) => {
            if (!hasSidebarDragType(event.dataTransfer)) return;
            event.preventDefault();
            clearLine();
            insertSidebarDrop(view, event, docName);
          };
          view.dom.addEventListener('dragenter', onDragEnter, true);
          view.dom.addEventListener('dragover', onDragOver, true);
          view.dom.addEventListener('dragleave', onDragLeave, true);
          view.dom.addEventListener('drop', onDrop, true);
          window.addEventListener('dragstart', onDragStart);
          window.addEventListener('dragend', finishDrag, true);
          window.addEventListener('drop', finishDrag, true);
          return {
            update(updatedView, prevState) {
              if (lastCoords && line.shown && prevState.doc !== updatedView.state.doc) {
                showAt(lastCoords);
              }
            },
            destroy() {
              view.dom.removeEventListener('dragenter', onDragEnter, true);
              view.dom.removeEventListener('dragover', onDragOver, true);
              view.dom.removeEventListener('dragleave', onDragLeave, true);
              view.dom.removeEventListener('drop', onDrop, true);
              window.removeEventListener('dragstart', onDragStart);
              window.removeEventListener('dragend', finishDrag, true);
              window.removeEventListener('drop', finishDrag, true);
              finishDrag();
            },
          };
        },
      }),
    ];
  },
});

function insertSidebarDrop(view: EditorView, event: DragEvent, docName: string): void {
  const payload = parseThisWindowSidebarDragPayload(event.dataTransfer);
  const reference = payload ? sidebarDropReference(payload) : null;
  if (!reference) return;
  const target = sidebarDropTarget(view, { left: event.clientX, top: event.clientY });
  if (target === null) return;
  const node = view.state.schema.nodeFromJSON(existingPathInsertContent(reference, docName));
  const tr = view.state.tr.replaceRangeWith(target, target, node);
  const insertMap = tr.mapping.maps.at(-1);
  if (!insertMap) return;
  const $pos = tr.doc.resolve(target);
  if (NodeSelection.isSelectable(node) && $pos.nodeAfter?.sameMarkup(node)) {
    tr.setSelection(new NodeSelection($pos));
  } else {
    let end = target;
    insertMap.forEach((_from, _to, _newFrom, newTo) => {
      end = newTo;
    });
    tr.setSelection(Selection.near(tr.doc.resolve(end), -1));
  }
  tr.scrollIntoView();
  view.focus();
  dispatchAsOwnUndoStep(view, tr);
}
