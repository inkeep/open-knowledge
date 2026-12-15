import { Extension } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { Plugin } from '@tiptap/pm/state';
import { TableMap } from '@tiptap/pm/tables';
import { Decoration, DecorationSet } from '@tiptap/pm/view';
import { OPT_OUT_ATTR } from '../clipboard/index.ts';
import { editsParagraphText } from './edits-paragraph-text';

export const ROW_EDGE_CELL = 'ok-table-row-edge';

function rowEdgeWidget(pos: number, column: number, stroke: boolean): Decoration {
  return Decoration.widget(
    pos,
    (view) => {
      const cell = view.dom.ownerDocument.createElement('td');
      cell.className = ROW_EDGE_CELL;
      cell.classList.toggle('has-bottom-edge', stroke);
      cell.inert = true;
      cell.setAttribute('aria-hidden', 'true');
      cell.setAttribute(OPT_OUT_ATTR, 'true');
      return cell;
    },
    { key: `row-edge-${column}-${stroke}`, side: column + 1, ignoreSelection: true },
  );
}

function rowEdges(doc: PmNode): DecorationSet {
  const widgets: Decoration[] = [];
  doc.descendants((table, pos) => {
    if (table.type.name !== 'table' || table.childCount < 2) return;
    const header = table.child(0).children;
    if (!header.some((cell) => cell.type.name === 'tableHeader')) return;
    const width = header.reduce((sum, cell) => sum + Number(cell.attrs.colspan), 0);
    if (table.children.every((row, index) => index === 0 || row.childCount >= width)) return;

    const { map, width: stride, height } = TableMap.get(table);
    table.forEach((row, offset, index) => {
      if (index === 0 || row.childCount >= width) return;
      const start = index * stride;
      let needsSpacer = false;
      for (let column = width - 1; column >= 0; column--) {
        if (map[start + column] !== 0) continue;
        const stroke = index === height - 1 || map[start + stride + column] === 0;
        if (stroke) needsSpacer = true;
        if (needsSpacer) widgets.push(rowEdgeWidget(pos + offset + row.nodeSize, column, stroke));
      }
    });
  });
  return DecorationSet.create(doc, widgets);
}

export const TableRowEdges = Extension.create({
  name: 'tableRowEdges',

  addProseMirrorPlugins() {
    return [
      new Plugin<DecorationSet>({
        state: {
          init: (_, state) => rowEdges(state.doc),
          apply(tr, decorations) {
            if (!tr.docChanged) return decorations;
            if (editsParagraphText(tr)) return decorations.map(tr.mapping, tr.doc);
            return rowEdges(tr.doc);
          },
        },
        props: {
          decorations(state) {
            return this.getState(state);
          },
        },
      }),
    ];
  },
});
