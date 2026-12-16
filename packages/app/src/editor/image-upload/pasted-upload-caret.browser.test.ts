import { MarkdownManager, sharedExtensions } from '@inkeep/openknowledge-core';
import { Editor, Extension, getExtensionField, type JSONContent } from '@tiptap/core';
import { GapCursor } from '@tiptap/pm/gapcursor';
import { type Plugin, TextSelection } from '@tiptap/pm/state';
import { beforeEach, expect, test, vi } from 'vitest';
import {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} from '@/lib/file-ops-capability-store';
import { createHandlePaste } from '../clipboard/handle-paste.ts';
import { setEditorDocName } from '../extensions/doc-context.ts';
import { PastedFileUpload } from '../extensions/pasted-file-upload.ts';
import { lifecycleCloud, testUploadClient } from './cloud-lifecycle.test-helper.ts';
import { __resetCloudUploadQueueForTests, createCloudUploadQueue } from './cloud-upload-queue.ts';
import { uploadDecorationPlugin } from './index.ts';

vi.mock('@/lib/documents-events', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/documents-events')>()),
  emitDocumentsChanged: vi.fn(),
}));

const mdManager = new MarkdownManager({ extensions: sharedExtensions });
const UploadDecorations = Extension.create({
  name: 'uploadDecorations',
  addProseMirrorPlugins: () => [uploadDecorationPlugin],
});
const editors: Editor[] = [];

beforeEach(({ onTestFinished }) => {
  __resetFileOpsCapabilityStoreForTests();
  setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload: true }, true);
  const folder = 'assets';
  const cloud = lifecycleCloud({ folder });
  const { promise: partsReleased, resolve: releaseParts } = Promise.withResolvers<void>();
  const fetchWithHeldParts: typeof fetch = async (input, init) => {
    const response = await cloud.fetch(input, init);
    if (init?.method === 'PUT') await partsReleased;
    return response;
  };
  const queue = createCloudUploadQueue({
    client: testUploadClient(fetchWithHeldParts),
    sleep: async () => undefined,
  });
  __resetCloudUploadQueueForTests(queue);

  onTestFinished(() => {
    while (editors.length > 0) editors.pop()?.destroy();
    queue.stopAll();
    document.body.replaceChildren();
    __resetCloudUploadQueueForTests();
    __resetFileOpsCapabilityStoreForTests();
    vi.restoreAllMocks();
  });

  const enqueue = vi.spyOn(queue, 'enqueue');
  onTestFinished(async () => {
    releaseParts();
    const expected = enqueue.mock.calls.map(([file]) => ({
      kind: 'done',
      path: `${folder}/${file.name}`,
    }));
    const settled = await Promise.all(
      enqueue.mock.results.flatMap((result) =>
        result.type === 'return' ? [result.value.settled] : [],
      ),
    );
    expect(settled).toMatchObject(expected);
  });
});

function noteWithImages(markdown: string): Editor {
  const element = document.createElement('div');
  document.body.append(element);
  const editor = new Editor({
    element,
    content: mdManager.parse(markdown) as JSONContent,
    extensions: [...sharedExtensions, UploadDecorations, PastedFileUpload],
  });
  setEditorDocName(editor, 'note.md');
  editors.push(editor);
  return editor;
}

function blocks(editor: Editor): unknown[] {
  const found: unknown[] = [];
  editor.state.doc.forEach((block) => {
    found.push((block.attrs.props as { src?: unknown } | undefined)?.src ?? block.textContent);
  });
  return found;
}

function caretOnEmptyLineBetween(editor: Editor): void {
  const paragraph = editor.state.schema.nodes.paragraph;
  if (!paragraph) throw new Error('paragraph node missing from schema');
  const emptyLine = editor.state.doc.child(0).nodeSize;
  const tr = editor.state.tr.insert(emptyLine, paragraph.create());
  editor.view.dispatch(tr.setSelection(TextSelection.create(tr.doc, emptyLine + 1)));
  expect(blocks(editor)).toEqual(['Before', '', 'After']);
}

function pastedFileUploadPlugins(editor: Editor): Plugin[] {
  const extension = editor.extensionManager.extensions.find((e) => e.name === 'pastedFileUpload');
  if (!extension) throw new Error('pastedFileUpload extension is not installed');
  const addPlugins = getExtensionField<() => Plugin[]>(extension, 'addProseMirrorPlugins', {
    name: extension.name,
    options: extension.options,
    storage: extension.storage,
    editor,
  });
  return addPlugins();
}

function caretAtGapAfterFirstImage(editor: Editor): void {
  const gap = editor.state.doc.child(0).nodeSize;
  editor.view.dispatch(editor.state.tr.setSelection(new GapCursor(editor.state.doc.resolve(gap))));
}

async function pasteImageFile(editor: Editor, name: string): Promise<void> {
  const file = new File(['png'], name, { type: 'image/png' });
  const event = {
    clipboardData: { files: [file], getData: () => '' },
    preventDefault: () => undefined,
  } as unknown as ClipboardEvent;
  const [plugin] = pastedFileUploadPlugins(editor);
  const taken = plugin?.props.handlePaste?.call(
    plugin,
    editor.view,
    event,
    editor.state.doc.slice(0, 0),
  );
  expect(taken).toBe(true);
  await vi.waitFor(() => expect(blocks(editor)).toContain(`/assets/${name}`), {
    timeout: 5_000,
  });
}

function pasteMarkdownImage(editor: Editor, src: string): void {
  const event = {
    clipboardData: {
      types: ['text/plain'],
      getData: (type: string) => (type === 'text/plain' ? `![shot](${src})` : ''),
    },
  } as unknown as ClipboardEvent;
  expect(createHandlePaste({ mdManager })(editor.view, event)).toBe(true);
}

test('an image pasted after a pasted upload at the gap between two images lands after the upload', async () => {
  const editor = noteWithImages('![one](/one.png)\n\n![two](/two.png)');
  caretAtGapAfterFirstImage(editor);

  await pasteImageFile(editor, 'three.png');
  pasteMarkdownImage(editor, '/four.png');

  expect(blocks(editor)).toEqual(['/one.png', '/assets/three.png', '/four.png', '/two.png']);
});

test('pasted uploads at the gap between two images stay there, in paste order', async () => {
  const editor = noteWithImages('![one](/one.png)\n\n![two](/two.png)');
  caretAtGapAfterFirstImage(editor);

  await pasteImageFile(editor, 'three.png');
  await pasteImageFile(editor, 'four.png');

  expect(blocks(editor)).toEqual(['/one.png', '/assets/three.png', '/assets/four.png', '/two.png']);
});

test('pasted uploads into an empty note keep every image in order, and a later pasted image lands after them', async () => {
  const editor = noteWithImages('');

  await pasteImageFile(editor, 'one.png');
  await pasteImageFile(editor, 'two.png');
  pasteMarkdownImage(editor, '/three.png');

  expect(blocks(editor)).toEqual(['/assets/one.png', '/assets/two.png', '/three.png']);
});

test('an image pasted after a pasted upload on an empty line between paragraphs lands after the upload', async () => {
  const editor = noteWithImages('Before\n\nAfter');
  caretOnEmptyLineBetween(editor);

  await pasteImageFile(editor, 'three.png');
  pasteMarkdownImage(editor, '/four.png');

  expect(blocks(editor)).toEqual(['Before', '/assets/three.png', '/four.png', 'After']);
});
