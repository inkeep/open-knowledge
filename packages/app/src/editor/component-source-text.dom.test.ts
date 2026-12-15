import { sharedExtensions as coreExtensions, MarkdownManager } from '@inkeep/openknowledge-core';
import { Editor, Extension, getSchema } from '@tiptap/core';
import type { Node as PmNode } from '@tiptap/pm/model';
import { updateYFragment, ySyncPlugin } from '@tiptap/y-tiptap';
import { afterEach, expect, test } from 'vitest';
import * as Y from 'yjs';

const mdManager = new MarkdownManager({ extensions: coreExtensions });
const schema = getSchema(coreExtensions);

const editors: Editor[] = [];

afterEach(() => {
  for (const editor of editors.splice(0)) editor.destroy();
  document.body.replaceChildren();
});

function tracker(authors: Record<number, string> = {}): string {
  return [
    '# Launch tracker',
    '',
    '<details>',
    '<summary>Commits, newest first</summary>',
    '',
    '| Date | Commit | Author |',
    '| - | - | - |',
    ...Array.from(
      { length: 40 },
      (_, i) =>
        `| 2026-10-0${1 + (i % 9)} | Fix tracker regression ${i} | ${authors[i] ?? 'Andrew'} |`,
    ),
    '',
    '</details>',
    '',
  ].join('\n');
}

function serverDerive(server: Y.Doc, md: string): void {
  server.transact(() =>
    updateYFragment(
      server,
      server.getXmlFragment('default'),
      schema.nodeFromJSON(mdManager.parse(md)),
      {
        mapping: new Map(),
        isOMark: new Map(),
      },
    ),
  );
}

function connect(server: Y.Doc, client: Y.Doc): { clientBytes: () => number } {
  let clientBytes = 0;
  server.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== client) Y.applyUpdate(client, update, server);
  });
  client.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin === server) return;
    clientBytes += update.length;
    Y.applyUpdate(server, update, client);
  });
  return { clientBytes: () => clientBytes };
}

function mount(client: Y.Doc): Editor {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const editor = new Editor({
    element: host,
    extensions: [
      ...coreExtensions,
      Extension.create({
        name: 'testYSync',
        addProseMirrorPlugins: () => [ySyncPlugin(client.getXmlFragment('default'))],
      }),
    ],
  });
  editors.push(editor);
  return editor;
}

function accordion(doc: PmNode): { node: PmNode; pos: number } {
  let found: { node: PmNode; pos: number } | null = null;
  doc.descendants((node, pos) => {
    if (found) return false;
    if (node.type.name === 'jsxComponent') found = { node, pos };
    return undefined;
  });
  if (!found) throw new Error('no accordion in the editor document');
  return found;
}

function storedSource(server: Y.Doc): string {
  for (const child of server.getXmlFragment('default').toArray()) {
    if (child instanceof Y.XmlElement && child.nodeName === 'jsxComponent') {
      const value = child.getAttribute('sourceRaw') as unknown;
      expect(value).toBeInstanceOf(Y.Text);
      return String(value);
    }
  }
  throw new Error('no stored accordion');
}

const parsedSource = (md: string): string =>
  accordion(schema.nodeFromJSON(mdManager.parse(md))).node.attrs.sourceRaw as string;

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test('an editor re-renders a component whose stored source text changed, and typing inside it never writes the old source back', async () => {
  const server = new Y.Doc();
  const client = new Y.Doc();
  const traffic = connect(server, client);
  serverDerive(server, tracker());
  Y.applyUpdate(client, Y.encodeStateAsUpdate(server), server);
  const editor = mount(client);
  await settle();
  expect(accordion(editor.state.doc).node.attrs.sourceRaw).toBe(parsedSource(tracker()));

  const next = tracker({ 5: 'Mira', 33: 'Sam' });
  serverDerive(server, next);
  await settle();
  const rendered = accordion(editor.state.doc);
  expect(typeof rendered.node.attrs.sourceRaw).toBe('string');
  expect(rendered.node.attrs.sourceRaw).toBe(parsedSource(next));

  let cell = -1;
  rendered.node.descendants((node, pos) => {
    if (cell === -1 && node.isText && node.text === 'Mira') cell = rendered.pos + 1 + pos;
    return cell === -1;
  });
  expect(cell).toBeGreaterThan(0);
  const before = traffic.clientBytes();
  editor.view.dispatch(editor.state.tr.insertText('Z', cell));
  await settle();

  expect(storedSource(server)).toBe(parsedSource(next));
  expect(traffic.clientBytes() - before).toBeLessThan(200);
  expect(accordion(editor.state.doc).node.textContent).toContain('ZMira');
});
