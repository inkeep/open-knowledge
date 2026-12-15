import { Table, TableCell, TableHeader, type TableOptions } from '@tiptap/extension-table';
import type { Node as PmNode } from '@tiptap/pm/model';
import { Plugin, PluginKey } from '@tiptap/pm/state';
import {
  cellAround,
  columnResizingPluginKey,
  type Dragging,
  updateColumnsOnResize,
} from '@tiptap/pm/tables';
import type { EditorView } from '@tiptap/pm/view';

const COLUMN_RESIZE_DRAG_THRESHOLD_PX = 4;

const CELL_MIN_WIDTH_PX = 80;

const columnResizeClickGuardKey = new PluginKey('tableColumnResizeClickGuard');

const columnDragRecoveryKey = new PluginKey('tableColumnDragRecovery');

function renderedTableAt(
  view: EditorView,
  handle: number,
): { node: PmNode; dom: HTMLTableElement; colgroup: HTMLTableColElement } | null {
  const $cell = view.state.doc.resolve(handle);
  const node = $cell.node(-1);
  if (node?.type.spec.tableRole !== 'table') return null;
  let dom: Node | null = view.domAtPos($cell.start(-1)).node;
  while (dom && dom.nodeName !== 'TABLE') dom = dom.parentNode;
  const colgroup = dom?.firstChild;
  if (!dom || colgroup?.nodeName !== 'COLGROUP') return null;
  return {
    node,
    dom: dom as HTMLTableElement,
    colgroup: colgroup as HTMLTableColElement,
  };
}

function cancelUnmovedColumnResize(view: EditorView, cellMinWidth: number): void {
  const resize = columnResizingPluginKey.getState(view.state);
  if (!resize?.dragging || resize.activeHandle === -1) return;
  const handle = resize.activeHandle;
  view.dispatch(view.state.tr.setMeta(columnResizingPluginKey, { setDragging: null }));
  const table = renderedTableAt(view, handle);
  if (table) updateColumnsOnResize(table.node, table.colgroup, table.dom, cellMinWidth);
}

function columnResizeClickGuard(cellMinWidth: number): Plugin {
  return new Plugin({
    key: columnResizeClickGuardKey,
    props: {
      handleDOMEvents: {
        mousedown(view, press) {
          const resize = columnResizingPluginKey.getState(view.state);
          if (!view.editable || !resize || resize.activeHandle === -1 || resize.dragging) {
            return false;
          }
          const win = view.dom.ownerDocument.defaultView ?? window;
          const settle = (event: MouseEvent) => {
            if (event.type === 'mousemove' && event.buttons !== 0) return;
            win.removeEventListener('mouseup', settle, true);
            win.removeEventListener('mousemove', settle, true);
            if (Math.abs(event.clientX - press.clientX) < COLUMN_RESIZE_DRAG_THRESHOLD_PX) {
              cancelUnmovedColumnResize(view, cellMinWidth);
            }
          };
          win.addEventListener('mouseup', settle, true);
          win.addEventListener('mousemove', settle, true);
          return false;
        },
      },
    },
  });
}

interface GrabbedColumn {
  readonly cell: Node;
  readonly dragging: Dragging;
}

function cellAt(view: EditorView, cell: Node): number {
  if (!view.dom.contains(cell)) return -1;
  return cellAround(view.state.doc.resolve(view.posAtDOM(cell, 0)))?.pos ?? -1;
}

function resumeColumnDrag(view: EditorView, grabbed: GrabbedColumn | null): void {
  if (view.isDestroyed) return;
  const resize = columnResizingPluginKey.getState(view.state);
  if (!resize?.dragging || resize.activeHandle !== -1) return;
  const handle = grabbed ? cellAt(view, grabbed.cell) : -1;
  if (!grabbed || handle === -1) {
    view.dispatch(view.state.tr.setMeta(columnResizingPluginKey, { setDragging: null }));
    return;
  }
  view.dispatch(view.state.tr.setMeta(columnResizingPluginKey, { setHandle: handle }));
  view.dispatch(view.state.tr.setMeta(columnResizingPluginKey, { setDragging: grabbed.dragging }));
}

function columnDragRecovery(): Plugin {
  return new Plugin({
    key: columnDragRecoveryKey,
    view() {
      let grabbed: GrabbedColumn | null = null;
      return {
        update(view) {
          const resize = columnResizingPluginKey.getState(view.state);
          if (!resize?.dragging) {
            grabbed = null;
          } else if (resize.activeHandle !== -1) {
            const cell = view.nodeDOM(resize.activeHandle);
            grabbed = cell ? { cell, dragging: resize.dragging } : null;
          } else {
            const lost = grabbed;
            grabbed = null;
            queueMicrotask(() => resumeColumnDrag(view, lost));
          }
        },
      };
    },
  });
}

export const TableFidelity = Table.extend({
  priority: 60,

  addOptions(): TableOptions {
    return { ...(this.parent?.() as TableOptions), cellMinWidth: CELL_MIN_WIDTH_PX };
  },

  addAttributes() {
    return {
      ...this.parent?.(),
      sourceDashCounts: { default: null },
      sourceOuterPipes: { default: null, rendered: false },
      sourceAlignmentPadding: { default: null, rendered: false },
    };
  },

  addProseMirrorPlugins() {
    const plugins = this.parent?.() ?? [];
    if (!this.options.resizable || !this.editor.isEditable) return plugins;
    if (plugins.some((plugin) => plugin.spec.key === columnResizeClickGuardKey)) return plugins;
    return [columnResizeClickGuard(this.options.cellMinWidth), columnDragRecovery(), ...plugins];
  },
});

export const TableCellFidelity = TableCell.extend({
  priority: 60,

  addAttributes() {
    return {
      ...this.parent?.(),
      sourcePadding: { default: null },
    };
  },
});

export const TableHeaderFidelity = TableHeader.extend({
  priority: 60,

  addAttributes() {
    return {
      ...this.parent?.(),
      sourcePadding: { default: null },
    };
  },
});
