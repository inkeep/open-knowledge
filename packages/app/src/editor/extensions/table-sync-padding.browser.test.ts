import { sharedExtensions as coreExtensions, MarkdownManager } from '@inkeep/openknowledge-core';
import { Editor, Extension, getSchema } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import {
  prosemirrorJSONToYXmlFragment,
  ySyncPlugin,
  yXmlFragmentToProseMirrorRootNode,
} from '@tiptap/y-tiptap';
import { afterEach, expect, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { sharedExtensions } from './shared';

const mdManager = new MarkdownManager({ extensions: coreExtensions });
const schema = getSchema(sharedExtensions);
const TABLE_MD = '| a | b |\n| - | - |\n| c | d |\n';
const PEER = 'test-peer';

const editors: Editor[] = [];
const docs: Y.Doc[] = [];

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
  for (const doc of docs.splice(0)) doc.destroy();
  document.body.replaceChildren();
});

function linkedDocs(): { server: Y.Doc; client: Y.Doc } {
  const server = new Y.Doc();
  const client = new Y.Doc();
  docs.push(server, client);
  prosemirrorJSONToYXmlFragment(
    schema,
    mdManager.parse(TABLE_MD),
    server.getXmlFragment('default'),
  );
  Y.applyUpdate(client, Y.encodeStateAsUpdate(server), PEER);
  server.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== PEER) Y.applyUpdate(client, update, PEER);
  });
  client.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== PEER) Y.applyUpdate(server, update, PEER);
  });
  return { server, client };
}

function mountOn(client: Y.Doc): Editor {
  const host = document.createElement('div');
  document.body.append(host);
  const editor = new Editor({
    element: host,
    extensions: [
      ...sharedExtensions,
      Extension.create({
        name: 'testYSync',
        addProseMirrorPlugins: () => [ySyncPlugin(client.getXmlFragment('default'))],
      }),
    ],
  });
  editors.push(editor);
  return editor;
}

function rowCellCounts(doc: PmNode): number[] {
  const counts: number[] = [];
  doc.descendants((node) => {
    if (node.type.name !== 'tableRow') return true;
    counts.push(node.childCount);
    return false;
  });
  return counts;
}

function storedRows(server: Y.Doc): number[] {
  return rowCellCounts(yXmlFragmentToProseMirrorRootNode(server.getXmlFragment('default'), schema));
}

function lengthenBodyRowOnServer(server: Y.Doc): void {
  server.transact(() => {
    const table = server.getXmlFragment('default').get(0) as Y.XmlElement;
    const body = table.get(1) as Y.XmlElement;
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [new Y.XmlText('e')]);
    const cell = new Y.XmlElement('tableCell');
    cell.insert(0, [paragraph]);
    body.insert(body.length, [cell]);
  });
}

function firstHeaderCellText(doc: PmNode): number {
  let position = -1;
  doc.descendants((node, pos) => {
    if (position >= 0) return false;
    if (node.type.name === 'tableHeader') position = pos + 2;
    return true;
  });
  if (position < 0) throw new Error('The table has no header cell');
  return position;
}

test('a row another writer lengthens is not padded out by an open editor', async () => {
  const { server, client } = linkedDocs();
  const editor = mountOn(client);
  await expect.poll(() => rowCellCounts(editor.state.doc)).toEqual([2, 2]);

  lengthenBodyRowOnServer(server);
  await expect.poll(() => rowCellCounts(editor.state.doc)[1]).toBe(3);

  expect(rowCellCounts(editor.state.doc)).toEqual([2, 3]);
  editor.view.dispatch(editor.state.tr.setMeta(PEER, 'flush'));
  expect(storedRows(server)).toEqual([2, 3]);
});

test('an edit inside a ragged table still squares it up', async () => {
  const { server, client } = linkedDocs();
  const editor = mountOn(client);
  await expect.poll(() => rowCellCounts(editor.state.doc)).toEqual([2, 2]);
  lengthenBodyRowOnServer(server);
  await expect.poll(() => rowCellCounts(editor.state.doc)).toEqual([2, 3]);

  editor.commands.insertContentAt(firstHeaderCellText(editor.state.doc), 'x');

  expect(rowCellCounts(editor.state.doc)).toEqual([3, 3]);
  expect(storedRows(server)).toEqual([3, 3]);
});

test('a row another writer lengthens stays as written while the pointer rests on the table', async () => {
  const { server, client } = linkedDocs();
  const editor = mountOn(client);
  await expect.poll(() => rowCellCounts(editor.state.doc)).toEqual([2, 2]);
  const cell = editor.view.dom.querySelector('td');
  if (!(cell instanceof HTMLElement)) throw new Error('The table has no body cell');
  await userEvent.hover(cell);
  await expect
    .poll(() => document.querySelector('.ok-drag-grip')?.getAttribute('aria-label') ?? '')
    .toMatch(/table/i);

  lengthenBodyRowOnServer(server);
  await expect.poll(() => rowCellCounts(editor.state.doc)[1]).toBe(3);

  expect(rowCellCounts(editor.state.doc)).toEqual([2, 3]);
  editor.view.dispatch(editor.state.tr.setMeta(PEER, 'flush'));
  expect(storedRows(server)).toEqual([2, 3]);
});
