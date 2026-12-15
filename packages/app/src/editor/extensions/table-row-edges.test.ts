import { sharedExtensions } from '@inkeep/openknowledge-core';
import { getExtensionField, getSchema } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { EditorState, type Plugin, type Transaction } from '@tiptap/pm/state';
import type { DecorationSet } from '@tiptap/pm/view';
import { describe, expect, test } from 'vitest';
import { editsParagraphText } from './heading-anchors';
import { TableRowEdges } from './table-row-edges';

const schema = getSchema(sharedExtensions);
const [rowEdgesPlugin] = getExtensionField<() => Plugin<DecorationSet>[]>(
  TableRowEdges,
  'addProseMirrorPlugins',
)();

interface EdgeWidget {
  from: number;
  key: unknown;
}

function cell(header: boolean, text: string): PmNode {
  return (header ? schema.nodes.tableHeader : schema.nodes.tableCell).createChecked(
    null,
    schema.nodes.paragraph.create(null, schema.text(text)),
  );
}

function docWithShortRows(body: string[][]): PmNode {
  const rows = [['h1', 'h2', 'h3'].map((text) => cell(true, text))].concat(
    body.map((texts) => texts.map((text) => cell(false, text))),
  );
  const table = schema.nodes.table.createChecked(
    null,
    rows.map((cells) => schema.nodes.tableRow.createChecked(null, cells)),
  );
  return schema.nodes.doc.createChecked(null, [
    schema.nodes.paragraph.create(null, schema.text('intro')),
    table,
  ]);
}

function stateFor(doc: PmNode): EditorState {
  return EditorState.create({ schema, doc, plugins: [rowEdgesPlugin] });
}

function edges(state: EditorState): EdgeWidget[] {
  const set = rowEdgesPlugin.getState(state);
  if (!set) throw new Error('row edge plugin state is missing');
  return set
    .find()
    .map((decoration) => ({ from: decoration.from, key: decoration.spec.key }))
    .sort((a, b) => a.from - b.from || String(a.key).localeCompare(String(b.key)));
}

function rowContentEnds(doc: PmNode): number[] {
  const tablePos = doc.child(0).nodeSize;
  const table = doc.child(1);
  const ends: number[] = [];
  table.forEach((row, offset) => {
    ends.push(tablePos + 1 + offset + row.nodeSize - 1);
  });
  return ends;
}

function lastCellRemoved(state: EditorState, rowIndex: number): Transaction {
  const ends = rowContentEnds(state.doc);
  const rowEnd = ends[rowIndex];
  const lastCell = state.doc.child(1).child(rowIndex).lastChild;
  if (!lastCell) throw new Error(`row ${rowIndex} has no last cell`);
  return state.tr.delete(rowEnd - lastCell.nodeSize, rowEnd);
}

describe('TableRowEdges after the document changes', () => {
  test('typing in a paragraph before the table keeps the row edges on their rows', () => {
    const before = stateFor(docWithShortRows([['a', 'b', 'c'], ['d']]));
    const tr = before.tr.insertText('more ', 3);
    expect(editsParagraphText(tr)).toBe(true);

    const after = before.apply(tr);

    expect(edges(before).length).toBeGreaterThan(0);
    expect(edges(after)).toEqual(edges(stateFor(after.doc)));
    expect(edges(after).map(({ from }) => from)).toEqual(
      edges(before).map(({ from }) => from + 'more '.length),
    );
  });

  test('removing the last cell of a full body row adds the omitted-track edges the new shape needs', () => {
    const before = stateFor(
      docWithShortRows([
        ['a', 'b'],
        ['c', 'd', 'e'],
      ]),
    );
    const tr = lastCellRemoved(before, 2);
    expect(editsParagraphText(tr)).toBe(false);
    expect(tr.doc.child(1).child(2).childCount).toBe(2);

    const after = before.apply(tr);

    const [, shortAbove, nowShortBelow] = rowContentEnds(after.doc);
    expect(edges(before)).toEqual([]);
    expect(edges(after)).toEqual(edges(stateFor(after.doc)));
    expect(edges(after).map(({ from }) => from)).toEqual([shortAbove, nowShortBelow]);
  });
});
