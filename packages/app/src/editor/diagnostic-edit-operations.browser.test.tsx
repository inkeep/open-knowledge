import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { Editor as CoreEditor, Extension, getSchema } from '@tiptap/core';
import { type Editor, EditorContent, useEditor } from '@tiptap/react';
import { prosemirrorJSONToYXmlFragment, ySyncPlugin } from '@tiptap/y-tiptap';
import { useEffect } from 'react';
import { afterEach, beforeEach, expect, onTestFinished, test } from 'vitest';
import { userEvent } from 'vitest/browser';
import * as Y from 'yjs';
import { localDiagnosticRecording } from '@/lib/local-diagnostics/recorder';
import {
  leaveSignedInCloudPage,
  showSignedInCloudPage,
} from '@/lib/local-diagnostics/signed-in-cloud-page.test-helper';
import {
  chooseRecording,
  installBrowserRecorder,
} from '@/settings/root/browser-device-settings.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { recordWysiwygEditOperations } from './diagnostic-edit-operations';
import { DOCUMENT_SCROLL_HOST_CLASS } from './document-scrollports';
import { sharedExtensions } from './extensions/shared';
import { sourceEditOperationRecorder } from './source-diagnostic-edit-operations';

const CANARY = 'ZEBRA-CANARY-7731';
const DOC_NAME = 'notes/zebra-plan';

interface EditEntry {
  readonly kind: 'edit';
  readonly editor: 'wysiwyg' | 'source';
  readonly doc: string;
  readonly origin: 'user' | 'other';
  readonly op: string;
  readonly pos: number;
  readonly length: number;
  readonly inserted: number;
}

let uninstall: () => void = () => {};

beforeEach(async () => {
  showSignedInCloudPage();
  await chooseRecording(true);
  uninstall = installBrowserRecorder();
});

afterEach(async () => {
  uninstall();
  await localDiagnosticRecording.clear();
  leaveSignedInCloudPage();
});

function RecordedEditor({ onEditor }: { onEditor: (editor: Editor) => void }) {
  const editor = useEditor({
    extensions: sharedExtensions,
    immediatelyRender: true,
    content: '<p>Synthetic document.</p>',
  });
  useEffect(() => {
    if (editor === null) return;
    onEditor(editor);
    return recordWysiwygEditOperations(editor, DOC_NAME);
  }, [editor, onEditor]);
  return <EditorContent editor={editor} />;
}

async function mountWysiwyg(): Promise<Editor> {
  let mounted: Editor | null = null;
  const view = renderWithI18n(
    <RecordedEditor
      onEditor={(editor) => {
        mounted = editor;
      }}
    />,
  );
  onTestFinished(() => view.unmount());
  await expect.poll(() => mounted).not.toBeNull();
  if (mounted === null) throw new Error('The editor did not mount');
  return mounted;
}

function mountSource(): EditorView {
  const parent = document.createElement('div');
  document.body.append(parent);
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: '# Synthetic source\n',
      extensions: [sourceEditOperationRecorder(DOC_NAME)],
    }),
  });
  onTestFinished(() => {
    view.destroy();
    parent.remove();
  });
  return view;
}

async function exportedText(): Promise<string> {
  return (await localDiagnosticRecording.export()).text();
}

function editsFrom(text: string, editor: EditEntry['editor']): EditEntry[] {
  const { entries } = JSON.parse(text) as { entries: readonly { kind: string }[] };
  return entries.filter(
    (entry): entry is EditEntry => entry.kind === 'edit' && (entry as EditEntry).editor === editor,
  );
}

test('typing in the visual editor records each operation but never the typed text', async () => {
  const editor = await mountWysiwyg();
  editor.commands.focus('end');
  await expect.poll(() => editor.view.hasFocus()).toBe(true);

  await userEvent.keyboard(CANARY);

  expect(editor.getText()).toContain(CANARY);
  const text = await exportedText();
  expect(text).not.toContain(CANARY);
  expect(text).not.toContain('ZEBRA');
  expect(text).not.toContain(DOC_NAME);
  const typed = editsFrom(text, 'wysiwyg').filter((entry) => entry.origin === 'user');
  expect(typed.length).toBeGreaterThanOrEqual(CANARY.length);
  expect(typed.reduce((sum, entry) => sum + entry.inserted, 0)).toBeGreaterThanOrEqual(
    CANARY.length,
  );
  expect(typed[0]).toEqual(
    expect.objectContaining({
      op: 'insert',
      length: 0,
      inserted: 1,
      doc: expect.stringMatching(/^name-[0-9a-f]{16}$/),
    }),
  );
  expect(new Set(typed.map((entry) => entry.doc)).size).toBe(1);
});

test('typing in the source editor records each operation but never the typed text', async () => {
  const view = mountSource();
  view.focus();
  view.dispatch({ selection: { anchor: view.state.doc.length } });

  await userEvent.keyboard(CANARY);

  expect(view.state.doc.toString()).toContain(CANARY);
  const text = await exportedText();
  expect(text).not.toContain(CANARY);
  expect(text).not.toContain('ZEBRA');
  expect(text).not.toContain(DOC_NAME);
  const typed = editsFrom(text, 'source').filter((entry) => entry.origin === 'user');
  expect(typed.length).toBe(CANARY.length);
  expect(typed.map((entry) => [entry.op, entry.length, entry.inserted])).toEqual(
    Array.from({ length: CANARY.length }, () => ['insert', 0, 1]),
  );
  expect(typed.map((entry) => entry.pos)).toEqual(
    Array.from({ length: CANARY.length }, (_, index) => '# Synthetic source\n'.length + index),
  );
});

test('a list wrap and a bold input rule are recorded with the geometry of their steps', async () => {
  const editor = await mountWysiwyg();
  editor.commands.focus('end');
  await expect.poll(() => editor.view.hasFocus()).toBe(true);
  const paragraphText = 'Synthetic document.';

  editor.commands.toggleBulletList();
  const wrapped = editsFrom(await exportedText(), 'wysiwyg');
  await userEvent.keyboard(' **bold**');

  expect(editor.view.dom.querySelector('ul li strong')?.textContent).toBe('bold');
  const listAndItemTokens = 4;
  const rewrappedItemTokens = 2;
  expect(wrapped).toEqual([
    expect.objectContaining({
      op: 'other',
      pos: 0,
      length: rewrappedItemTokens,
      inserted: listAndItemTokens + rewrappedItemTokens,
      steps: 2,
    }),
  ]);
  const listTextStart = 3;
  const openingMarkers = listTextStart + paragraphText.length + ' '.length;
  const edits = editsFrom(await exportedText(), 'wysiwyg');
  expect(edits.at(-1)).toEqual(
    expect.objectContaining({
      op: 'other',
      pos: openingMarkers,
      length: '*'.length + '**'.length + 'bold'.length,
      inserted: 0,
      steps: 3,
    }),
  );
});

interface RemoteChangeEntry {
  readonly kind: 'remote-change';
  readonly doc: string;
  readonly sizeBefore: number;
  readonly sizeAfter: number;
  readonly from: number;
  readonly to: number;
  readonly aboveViewport: boolean;
  readonly scrollBefore: number;
  readonly scrollAfter: number;
}

const PEER = 'synthetic-peer';
const LINES = 200;

function remoteChangesFrom(text: string): RemoteChangeEntry[] {
  const { entries } = JSON.parse(text) as { entries: readonly { kind: string }[] };
  return entries.filter((entry): entry is RemoteChangeEntry => entry.kind === 'remote-change');
}

function mountSyncedInScroller(): { server: Y.Doc; scroller: HTMLElement } {
  const server = new Y.Doc();
  const client = new Y.Doc();
  prosemirrorJSONToYXmlFragment(
    getSchema(sharedExtensions),
    {
      type: 'doc',
      content: Array.from({ length: LINES }, (_, index) => ({
        type: 'paragraph',
        content: [{ type: 'text', text: `Synthetic line ${index}` }],
      })),
    },
    server.getXmlFragment('default'),
  );
  Y.applyUpdate(client, Y.encodeStateAsUpdate(server), PEER);
  server.on('update', (update: Uint8Array, origin: unknown) => {
    if (origin !== PEER) Y.applyUpdate(client, update, PEER);
  });
  const scroller = document.createElement('div');
  scroller.className = DOCUMENT_SCROLL_HOST_CLASS;
  scroller.style.height = '300px';
  scroller.style.overflowY = 'auto';
  document.body.append(scroller);
  const editor = new CoreEditor({
    element: scroller,
    extensions: [
      ...sharedExtensions,
      Extension.create({
        name: 'testYSync',
        addProseMirrorPlugins: () => [ySyncPlugin(client.getXmlFragment('default'))],
      }),
    ],
  });
  const stop = recordWysiwygEditOperations(editor, DOC_NAME);
  onTestFinished(() => {
    stop();
    editor.destroy();
    scroller.remove();
    server.destroy();
    client.destroy();
  });
  return { server, scroller };
}

function insertRemoteParagraph(server: Y.Doc, index: number): void {
  server.transact(() => {
    const paragraph = new Y.XmlElement('paragraph');
    paragraph.insert(0, [new Y.XmlText('Remote line')]);
    server.getXmlFragment('default').insert(index, [paragraph]);
  });
}

test('a remote change above the visible area is recorded with its size and range', async () => {
  const { server, scroller } = mountSyncedInScroller();
  await expect.poll(() => scroller.scrollHeight).toBeGreaterThan(3000);
  scroller.scrollTop = 2500;
  await expect.poll(() => scroller.scrollTop).toBe(2500);

  insertRemoteParagraph(server, 0);

  const text = await exportedText();
  expect(text).not.toContain('Remote line');
  const change = remoteChangesFrom(text).at(-1);
  expect(change).toEqual(
    expect.objectContaining({
      aboveViewport: true,
      from: 1,
      to: 1 + 'Remote line'.length + 1,
      scrollBefore: 2500,
      sizeAfter: (change?.sizeBefore ?? 0) + 'Remote line'.length + 2,
    }),
  );
});

test('a remote change below the visible area is not marked as above it', async () => {
  const { server, scroller } = mountSyncedInScroller();
  await expect.poll(() => scroller.scrollHeight).toBeGreaterThan(3000);

  insertRemoteParagraph(server, LINES);

  const change = remoteChangesFrom(await exportedText()).at(-1);
  expect(change).toEqual(
    expect.objectContaining({ aboveViewport: false, scrollBefore: 0, scrollAfter: 0 }),
  );
  expect(change?.from).toBeGreaterThan(1000);
});
