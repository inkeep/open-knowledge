import type {
  CloudAssetStatusEntry,
  CloudLocalRenderFile,
} from '@inkeep/openknowledge-core/desktop-bridge';
import { sharedExtensions as coreExtensions } from '@inkeep/openknowledge-core/extensions/shared';
import { MarkdownManager } from '@inkeep/openknowledge-core/markdown';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { Extension, type JSONContent } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { NodeSelection, TextSelection } from '@tiptap/pm/state';
import { type Editor, EditorContent, useEditor } from '@tiptap/react';
import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import {
  type DesktopCloudHost,
  installDesktopCloudHost,
  LOCAL_RENDER_PREFIX,
} from '@/lib/desktop-cloud-host.test-helper';

const listing = pageListDouble();

vi.mock('../../components/PageListContext', () => ({
  useOptionalPageList: () => listing,
}));

const { sharedExtensions } = await import('./shared');
const { setEditorDocName } = await import('./doc-context');
const { buildMediaJsxNodeData, uploadAndInsert, uploadDecorationPlugin } = await import(
  '../image-upload/index'
);
const { assetBytes } = await import('../image-upload/cloud-lifecycle.test-helper');
const { createEditorClipboard } = await import('../clipboard/index');
const { removeDaemonUpload } = await import('@/lib/daemon-upload-actions');

const STAGED = 'docs/shot.png';
const LOCAL_URL = `${LOCAL_RENDER_PREFIX}staging/${STAGED}`;
const SCHEME = /ok-local-asset/i;
const WAITING: CloudAssetStatusEntry = {
  kind: 'status',
  relPath: STAGED,
  root: 'staging',
  status: { kind: 'waiting-for-connection' },
};
const markdown = new MarkdownManager({ extensions: coreExtensions });

let host: DesktopCloudHost | null = null;

afterEach(() => {
  cleanup();
  host?.uninstall();
  host = null;
  listing.assetPaths = new Set();
  listing.filePaths = new Set();
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

class TransferStandIn {
  readonly #items = new Map<string, string>();
  readonly files = { length: 0 } as unknown as FileList;
  effectAllowed = 'uninitialized';

  constructor(seed: Readonly<Record<string, string>> = {}) {
    for (const [type, value] of Object.entries(seed)) this.#items.set(type, value);
  }

  get types(): readonly string[] {
    return [...this.#items.keys()];
  }

  getData(type: string): string {
    return this.#items.get(type) ?? '';
  }

  setData(type: string, value: string): void {
    this.#items.set(type, value);
  }

  clearData(type?: string): void {
    if (type === undefined) this.#items.clear();
    else this.#items.delete(type);
  }

  setDragImage(): void {}

  everything(): string {
    return [...this.#items.entries()].map(([type, value]) => `${type}: ${value}`).join('\n');
  }
}

function chromiumImageDrag(img: HTMLImageElement): TransferStandIn {
  return new TransferStandIn({ 'text/uri-list': img.src, 'text/html': img.outerHTML });
}

function dragEvent(type: string, transfer: TransferStandIn): Event {
  return Object.assign(new Event(type, { bubbles: true, cancelable: true }), {
    dataTransfer: transfer,
    clientX: 0,
    clientY: 0,
  });
}

const uploadDecoration = Extension.create({
  name: 'imageUploadDecoration',
  addProseMirrorPlugins: () => [uploadDecorationPlugin],
});

function EditorHost({
  content,
  onEditor,
}: {
  content: JSONContent;
  onEditor: (editor: Editor) => void;
}) {
  const [clipboard] = useState(() => createEditorClipboard({}));
  const editor = useEditor({
    extensions: [...sharedExtensions, uploadDecoration],
    content,
    editorProps: clipboard.editorProps,
    immediatelyRender: true,
    onCreate: ({ editor: created }) => clipboard.attach(created.view),
  });
  const [portalTarget] = useState(() => document.createElement('div'));
  useEffect(() => {
    document.body.appendChild(portalTarget);
    return () => portalTarget.remove();
  }, [portalTarget]);
  useEffect(() => {
    if (editor !== null) onEditor(editor);
  }, [editor, onEditor]);
  return createPortal(<EditorContent editor={editor} />, portalTarget);
}

async function mountedPage(content: JSONContent): Promise<Editor> {
  let editor: Editor | null = null;
  render(
    <EditorHost
      content={content}
      onEditor={(mounted) => {
        editor = mounted;
      }}
    />,
  );
  await waitFor(() => expect(editor).not.toBeNull());
  const mounted = editor as Editor | null;
  if (mounted === null) throw new Error('the editor never mounted');
  setEditorDocName(mounted, 'docs/note');
  return mounted;
}

function stagedFile(): CloudLocalRenderFile {
  return { path: STAGED, root: 'staging', url: LOCAL_URL };
}

function stagingOffline(): DesktopCloudHost {
  const installed = installDesktopCloudHost({ bound: false });
  installed.renderLocally({ prefix: LOCAL_RENDER_PREFIX, files: [stagedFile()] });
  installed.seed([WAITING]);
  installed.answer({ ok: true, path: STAGED, deduped: false });
  vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
  host = installed;
  return installed;
}

const TWO_PARAGRAPHS: JSONContent = {
  type: 'doc',
  content: [
    { type: 'paragraph' },
    { type: 'paragraph', content: [{ type: 'text', text: 'Target' }] },
  ],
};

async function pastedStagedImage(): Promise<{ editor: Editor; img: HTMLImageElement }> {
  const editor = await mountedPage(TWO_PARAGRAPHS);
  await uploadAndInsert(
    new globalThis.File([assetBytes('png')], 'shot.png', { type: 'image/png' }),
    editor,
    1,
  );
  await waitFor(() => expect(renderedImage()?.getAttribute('src')).toBe(LOCAL_URL));
  return { editor, img: renderedImage() as HTMLImageElement };
}

function renderedImage(): HTMLImageElement | null {
  return document.querySelector<HTMLImageElement>('.ProseMirror img');
}

function sourceOf(node: ProseMirrorNode): string | null {
  if (node.type.name === 'image' && typeof node.attrs.src === 'string') return node.attrs.src;
  const props = node.attrs.props as Record<string, unknown> | undefined;
  if (node.type.name === 'jsxComponent' && typeof props?.src === 'string') return props.src;
  return null;
}

function imageSources(doc: ProseMirrorNode): string[] {
  const sources: string[] = [];
  doc.descendants((node) => {
    const src = sourceOf(node);
    if (src !== null) sources.push(src);
    return true;
  });
  return sources;
}

function blockOrder(editor: Editor): string[] {
  const order: string[] = [];
  editor.state.doc.forEach((node) => {
    const own = sourceOf(node);
    const label = [
      node.textContent,
      ...(own === null ? imageSources(node) : [own]).map((src) => `image ${src}`),
    ]
      .filter((part) => part !== '')
      .join(' ');
    if (label !== '') order.push(label);
  });
  return order;
}

function documentOf(editor: Editor): string {
  return `${JSON.stringify(editor.getJSON())}\n${markdown.serialize(editor.getJSON())}`;
}

function dropAtEndOfTarget(editor: Editor, transfer: TransferStandIn): void {
  let target = -1;
  editor.state.doc.forEach((node, offset) => {
    if (node.textContent === 'Target') target = offset + node.nodeSize - 1;
  });
  if (target < 0) throw new Error('the target paragraph is missing');
  vi.spyOn(editor.view, 'posAtCoords').mockReturnValue({ pos: target, inside: -1, affinity: 1 });
  const paragraph = [...editor.view.dom.querySelectorAll('p')].find(
    (element) => element.textContent === 'Target',
  );
  if (paragraph === undefined) throw new Error('the target paragraph is not rendered');
  act(() => {
    paragraph.dispatchEvent(dragEvent('drop', transfer));
  });
}

function dragWithin(editor: Editor, img: HTMLImageElement): TransferStandIn {
  const transfer = chromiumImageDrag(img);
  act(() => {
    img.dispatchEvent(dragEvent('dragstart', transfer));
  });
  dropAtEndOfTarget(editor, transfer);
  act(() => {
    img.dispatchEvent(dragEvent('dragend', transfer));
  });
  return transfer;
}

describe('dragging a staged image within its page', () => {
  test('moves the image to the drop point, keeping the page path it was linked under', async () => {
    stagingOffline();
    const { editor, img } = await pastedStagedImage();
    expect(blockOrder(editor)).toEqual([`image /${STAGED}`, 'Target']);

    dragWithin(editor, img);

    expect(blockOrder(editor)).toEqual(['Target', `image /${STAGED}`]);
    expect(imageSources(editor.state.doc)).toEqual([`/${STAGED}`]);
    expect(documentOf(editor)).not.toMatch(SCHEME);
    expect(documentOf(editor)).not.toContain('http://');
  });

  test('offers nothing to anything the drag reaches outside the page, least of all a local render URL', async () => {
    stagingOffline();
    const { editor, img } = await pastedStagedImage();
    const transfer = chromiumImageDrag(img);
    expect(transfer.everything()).toMatch(SCHEME);

    act(() => {
      img.dispatchEvent(dragEvent('dragstart', transfer));
    });

    expect(transfer.types).toEqual([]);
    dropAtEndOfTarget(editor, transfer);
    expect(transfer.everything()).not.toMatch(SCHEME);
    expect(documentOf(editor)).not.toMatch(SCHEME);
  });

  test('is still followed to the name the cloud gave it after the move', async () => {
    const desktop = stagingOffline();
    const { editor, img } = await pastedStagedImage();
    dragWithin(editor, img);

    act(() =>
      desktop.emit({
        kind: 'created',
        relPath: STAGED,
        root: 'staging',
        reservedPath: 'docs/shot-1.png',
        uploadId: 'upload-1',
        deduped: false,
      }),
    );

    await waitFor(() => expect(imageSources(editor.state.doc)).toEqual(['/docs/shot-1.png']));
    expect(blockOrder(editor)).toEqual(['Target', 'image /docs/shot-1.png']);
  });

  test('moves rather than copies when the caret moves while the image is being dragged', async () => {
    stagingOffline();
    const { editor, img } = await pastedStagedImage();
    const transfer = chromiumImageDrag(img);
    act(() => {
      img.dispatchEvent(dragEvent('dragstart', transfer));
    });
    act(() => {
      editor.view.dispatch(editor.state.tr.setSelection(TextSelection.atEnd(editor.state.doc)));
    });

    dropAtEndOfTarget(editor, transfer);

    expect(imageSources(editor.state.doc)).toEqual([`/${STAGED}`]);
    expect(blockOrder(editor)).toEqual(['Target', `image /${STAGED}`]);
  });

  test('is not followed onto another link to the same file once an edit other than a drop deleted it', async () => {
    const desktop = stagingOffline();
    const { editor } = await pastedStagedImage();
    editor.commands.insertContentAt(
      editor.state.doc.content.size,
      buildMediaJsxNodeData('jsx-img', `/${STAGED}`),
    );
    let own = -1;
    let other = -1;
    editor.state.doc.forEach((node, offset) => {
      if (sourceOf(node) === null) return;
      if (own < 0) own = offset;
      else other = offset;
    });
    const ownNode = editor.state.doc.nodeAt(own);
    if (ownNode === null || other < 0)
      throw new Error('both links to the file must be in the page');
    act(() => {
      const tr = editor.state.tr.setSelection(NodeSelection.create(editor.state.doc, other));
      editor.view.dispatch(tr.delete(own, own + ownNode.nodeSize));
    });
    expect(imageSources(editor.state.doc)).toEqual([`/${STAGED}`]);

    act(() =>
      desktop.emit({
        kind: 'created',
        relPath: STAGED,
        root: 'staging',
        reservedPath: 'docs/shot-1.png',
        uploadId: 'upload-1',
        deduped: false,
      }),
    );
    for (let turn = 0; turn < 20; turn++) await Promise.resolve();

    expect(imageSources(editor.state.doc)).toEqual([`/${STAGED}`]);
  });

  test('leaves the page with its moved link when the file is removed', async () => {
    const desktop = stagingOffline();
    const { editor, img } = await pastedStagedImage();
    dragWithin(editor, img);
    expect(imageSources(editor.state.doc)).toEqual([`/${STAGED}`]);
    desktop.answerRemove({ ok: true });

    await act(async () => {
      await removeDaemonUpload(STAGED);
    });

    expect(imageSources(editor.state.doc)).toEqual([]);
    expect(blockOrder(editor)).toEqual(['Target']);
  });

  test('moves an image written inline in a paragraph too', async () => {
    stagingOffline();
    const editor = await mountedPage({
      type: 'doc',
      content: [
        {
          type: 'paragraph',
          content: [{ type: 'image', attrs: { src: `/${STAGED}`, alt: 'shot' } }],
        },
        { type: 'paragraph', content: [{ type: 'text', text: 'Target' }] },
      ],
    });
    await waitFor(() => expect(screen.getByAltText('shot').getAttribute('src')).toBe(LOCAL_URL));
    const img = screen.getByAltText('shot') as HTMLImageElement;

    expect(blockOrder(editor)).toEqual([`image /${STAGED}`, 'Target']);

    dragWithin(editor, img);

    expect(imageSources(editor.state.doc)).toEqual([`/${STAGED}`]);
    expect(blockOrder(editor)).toEqual([`Target image /${STAGED}`]);
    expect(documentOf(editor)).not.toMatch(SCHEME);
  });

  test('ends with the editor holding no dragged content when the drag leaves the window', async () => {
    stagingOffline();
    const { editor, img } = await pastedStagedImage();
    const transfer = chromiumImageDrag(img);

    act(() => {
      img.dispatchEvent(dragEvent('dragstart', transfer));
    });
    act(() => {
      img.dispatchEvent(dragEvent('dragend', transfer));
    });

    expect(editor.view.dragging).toBeNull();
    expect(imageSources(editor.state.doc)).toEqual([`/${STAGED}`]);
  });
});

expectPageListDoublesToConform('useOptionalPageList');
