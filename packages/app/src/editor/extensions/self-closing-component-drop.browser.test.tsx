import { MarkdownManager } from '@inkeep/openknowledge-core';
import { Editor, Extension, type JSONContent } from '@tiptap/core';
import { NodeSelection } from '@tiptap/pm/state';
import { EditorContent } from '@tiptap/react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { installDesktopCloudHost, LOCAL_RENDER_PREFIX } from '@/lib/desktop-cloud-host.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import realShotUrl from '../../../tests/stress/_fixtures/real-shot.png?url';
import realVideoUrl from '../../../tests/stress/_fixtures/real-video.mp4?url';
import {
  assetBytes,
  installTestCloudUploadQueue,
  lifecycleCloud,
} from '../image-upload/cloud-lifecycle.test-helper.ts';
import {
  __resetCloudUploadQueueForTests,
  hasPendingCloudUploads,
} from '../image-upload/cloud-upload-queue.ts';
import { uploadAndInsert, uploadDecorationPlugin } from '../image-upload/index.ts';
import { setEditorDocName } from './doc-context.ts';
import { createListItemDragController } from './list-item-drag.ts';
import { sharedExtensions } from './shared.ts';

const uploadDecoration = Extension.create({
  name: 'imageUploadDecoration',
  addProseMirrorPlugins: () => [uploadDecorationPlugin],
});
const mdManager = new MarkdownManager({ extensions: sharedExtensions });
const SHOT = new URL(realShotUrl, window.location.href).href;
const VIDEO = new URL(realVideoUrl, window.location.href).href;
const SELF_CLOSING = new Set(['img', 'video', 'WikiEmbedFile']);
const SELF_CLOSING_TAGS = ['img', 'video'];
const SEEDED_SOURCES = new Set([SHOT, VIDEO]);
const STAGED = 'docs/local.png';
const STAGED_SRC = `/${STAGED}`;
const LOCAL_RENDER = `${LOCAL_RENDER_PREFIX}staging/${STAGED}`;

interface Point {
  readonly x: number;
  readonly y: number;
}

function mount(markdown: string): Editor {
  const editor = new Editor({
    extensions: [...sharedExtensions, uploadDecoration],
    content: mdManager.parse(markdown),
  });
  setEditorDocName(editor, 'docs/note.md');
  onTestFinished(() => editor.destroy());
  renderWithI18n(
    <div className="w-[600px]">
      <EditorContent editor={editor} />
    </div>,
  );
  return editor;
}

async function laidOut(
  editor: Editor,
  find: (dom: HTMLElement) => Element | null,
): Promise<Element> {
  return vi.waitFor(
    () => {
      const element = find(editor.view.dom);
      if (!element) throw new Error('the target block is not rendered yet');
      if (element.getBoundingClientRect().height < 4)
        throw new Error('the target block has no box yet');
      return element;
    },
    { timeout: 5000 },
  );
}

function centreOf(element: Element): Point {
  const box = element.getBoundingClientRect();
  return { x: box.left + box.width / 2, y: box.top + box.height / 2 };
}

function componentNames(json: JSONContent): string[] {
  const names: string[] = [];
  const visit = (node: JSONContent) => {
    if (node.type === 'jsxComponent') names.push(String(node.attrs?.componentName));
    for (const child of node.content ?? []) visit(child);
  };
  visit(json);
  return names;
}

function textOf(node: JSONContent): string {
  return node.type === 'text' ? (node.text ?? '') : (node.content ?? []).map(textOf).join('');
}

function blockLabel(node: JSONContent): string {
  if (node.type !== 'jsxComponent') return textOf(node);
  const name = String(node.attrs?.componentName);
  const src = (node.attrs?.props as { src?: unknown } | undefined)?.src;
  if (src === STAGED_SRC) return `local ${name}`;
  return src === undefined || SEEDED_SOURCES.has(String(src)) ? name : `dropped ${name}`;
}

function topLevelBlocks(json: JSONContent): string[] {
  return (json.content ?? []).map(blockLabel);
}

function caretPlace(editor: Editor): string {
  const { selection, doc } = editor.state;
  if (selection instanceof NodeSelection) return `${blockLabel(selection.node.toJSON())} selected`;
  const { $from } = selection;
  const atBlockStart = $from.depth === 0 || $from.pos === $from.start(1);
  const before = $from.index(0) > 0 ? doc.child($from.index(0) - 1).toJSON() : null;
  if (!selection.empty || !atBlockStart || before === null)
    return `${selection.toJSON().type} selection in ${blockLabel(doc.child($from.index(0)).toJSON())}`;
  return `caret after ${blockLabel(before)}`;
}

function childrenOfSelfClosing(json: JSONContent): string[] {
  const found: string[] = [];
  const visit = (node: JSONContent) => {
    const name = String(node.attrs?.componentName);
    if (node.type === 'jsxComponent' && SELF_CLOSING.has(name)) {
      for (const child of node.content ?? []) {
        found.push(
          `${name} > ${child.type === 'jsxComponent' ? child.attrs?.componentName : child.type}`,
        );
      }
    }
    for (const child of node.content ?? []) visit(child);
  };
  visit(json);
  return found;
}

function tagsLosingSelfClosure(markdown: string): string[] {
  const found: string[] = [];
  for (const tag of SELF_CLOSING_TAGS) {
    for (const match of markdown.matchAll(new RegExp(`<${tag}\\b[^>]*>|</${tag}>`, 'g'))) {
      if (!match[0].endsWith('/>'))
        found.push(match[0].startsWith('</') ? match[0] : `<${tag} ...>`);
    }
  }
  return found;
}

function dropFile(editor: Editor, at: Point, file: File): void {
  const transfer = new DataTransfer();
  transfer.items.add(file);
  editor.view.dom.dispatchEvent(
    new DragEvent('drop', {
      bubbles: true,
      cancelable: true,
      dataTransfer: transfer,
      clientX: at.x,
      clientY: at.y,
    }),
  );
}

const png = () => new File([assetBytes('png', 64)], 'second.png', { type: 'image/png' });
const pdf = () =>
  new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])], 'doc.pdf', {
    type: 'application/pdf',
  });

interface SiblingCase {
  readonly name: string;
  readonly seed: string;
  readonly target: (dom: HTMLElement) => Element | null;
  readonly file: () => File;
  readonly inserted: string;
  readonly blocks: readonly string[];
}

const SIBLING_CASES: readonly SiblingCase[] = [
  {
    name: 'an image file dropped on an image',
    seed: `Paragraph above\n\n<img src="${SHOT}" />\n\nParagraph below\n`,
    target: (dom) => dom.querySelector('img'),
    file: png,
    inserted: 'img',
    blocks: ['Paragraph above', 'img', 'dropped img', 'Paragraph below'],
  },
  {
    name: 'an image file dropped on a video',
    seed: `Paragraph above\n\n<video src="${VIDEO}" controls />\n\nParagraph below\n`,
    target: (dom) => dom.querySelector('video'),
    file: png,
    inserted: 'img',
    blocks: ['Paragraph above', 'video', 'dropped img', 'Paragraph below'],
  },
  {
    name: 'a PDF file dropped on an image',
    seed: `Paragraph above\n\n<img src="${SHOT}" />\n\nParagraph below\n`,
    target: (dom) => dom.querySelector('img'),
    file: pdf,
    inserted: 'WikiEmbedFile',
    blocks: ['Paragraph above', 'img', 'dropped WikiEmbedFile', 'Paragraph below'],
  },
  {
    name: 'an image dropped on one of two images',
    seed: `Paragraph above\n\n<img src="${SHOT}" />\n\n<img src="${SHOT}" />\n\nParagraph below\n`,
    target: (dom) => dom.querySelector('img'),
    file: png,
    inserted: 'img',
    blocks: ['Paragraph above', 'img', 'dropped img', 'img', 'Paragraph below'],
  },
];

function countOf(editor: Editor, name: string): number {
  return componentNames(editor.getJSON()).filter((candidate) => candidate === name).length;
}

async function dropAndSettle(
  editor: Editor,
  at: Point,
  file: File,
  inserted: string,
): Promise<void> {
  const before = countOf(editor, inserted);
  dropFile(editor, at, file);
  await vi.waitFor(() => expect(countOf(editor, inserted)).toBe(before + 1), { timeout: 5000 });
  await vi.waitFor(() => expect(hasPendingCloudUploads()).toBe(false), { timeout: 5000 });
}

beforeEach(() => {
  window.history.replaceState(null, '', '/#/docs/note.md');
  installTestCloudUploadQueue();
  vi.stubGlobal('fetch', lifecycleCloud({ folder: 'docs' }).fetch);
});

afterEach(() => {
  __resetCloudUploadQueueForTests();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('a file dropped on a self-closing block lands beside it', () => {
  test.for(SIBLING_CASES)('$name', async ({ seed, target, file, inserted, blocks }) => {
    const editor = mount(seed);
    const at = centreOf(await laidOut(editor, target));

    await dropAndSettle(editor, at, file(), inserted);

    const live = editor.getJSON();
    const markdown = mdManager.serialize(live);
    expect({
      liveBlocks: topLevelBlocks(live),
      selection: caretPlace(editor),
      childrenOfSelfClosing: childrenOfSelfClosing(live),
      tagsLosingSelfClosure: tagsLosingSelfClosure(markdown),
      reopenedBlocks: topLevelBlocks(mdManager.parse(markdown)),
    }).toEqual({
      liveBlocks: [...blocks],
      selection: `caret after dropped ${inserted}`,
      childrenOfSelfClosing: [],
      tagsLosingSelfClosure: [],
      reopenedBlocks: [...blocks],
    });
  });

  test('an image file dropped on the paragraph inside a Callout still lands inside the Callout', async () => {
    const editor = mount(
      'Paragraph above\n\n<Callout>\n\ninside text\n\n</Callout>\n\nParagraph below\n',
    );
    const paragraph = await laidOut(
      editor,
      (dom) => [...dom.querySelectorAll('p')].find((p) => p.textContent === 'inside text') ?? null,
    );

    await dropAndSettle(editor, centreOf(paragraph), png(), 'img');

    const callout = (live: JSONContent) =>
      (live.content ?? []).find((node) => node.attrs?.componentName === 'Callout');
    const live = editor.getJSON();
    const reopened = mdManager.parse(mdManager.serialize(live));
    expect({
      liveBlocks: topLevelBlocks(live),
      liveInsideCallout: componentNames(callout(live) ?? {}),
      reopenedInsideCallout: componentNames(callout(reopened) ?? {}),
    }).toEqual({
      liveBlocks: ['Paragraph above', 'Callout', 'Paragraph below'],
      liveInsideCallout: ['Callout', 'img'],
      reopenedInsideCallout: ['Callout', 'img'],
    });
  });
});

describe('page content dragged onto a self-closing block lands beside it', () => {
  test('a word dragged from a paragraph onto an image moves out of the paragraph and beside the image', async () => {
    const editor = mount(`Paragraph above\n\n<img src="${SHOT}" />\n\nParagraph below\n`);
    const image = await laidOut(editor, (dom) => dom.querySelector('img'));
    const source = [...editor.view.dom.querySelectorAll('p')].find(
      (p) => p.textContent === 'Paragraph below',
    );
    if (!(source instanceof HTMLElement)) throw new Error('expected the source paragraph');
    const from = editor.view.posAtDOM(source, 0);
    editor.commands.setTextSelection({ from, to: from + 'Paragraph'.length });
    const grab = source.getBoundingClientRect();
    const transfer = new DataTransfer();
    const drag = (type: 'dragstart' | 'drop' | 'dragend', at: Point) =>
      source.dispatchEvent(
        new DragEvent(type, {
          bubbles: true,
          cancelable: true,
          dataTransfer: transfer,
          clientX: at.x,
          clientY: at.y,
        }),
      );

    drag('dragstart', { x: grab.left + 5, y: grab.top + grab.height / 2 });
    drag('drop', centreOf(image));
    drag('dragend', centreOf(image));

    const live = editor.getJSON();
    expect({
      liveBlocks: topLevelBlocks(live),
      childrenOfSelfClosing: childrenOfSelfClosing(live),
      tagsLosingSelfClosure: tagsLosingSelfClosure(mdManager.serialize(live)),
    }).toEqual({
      liveBlocks: ['Paragraph above', 'img', 'Paragraph', ' below'],
      childrenOfSelfClosing: [],
      tagsLosingSelfClosure: [],
    });
  });

  test('a paragraph dragged by its block handle onto an image moves to just below the image, leaving no copy', async () => {
    const editor = mount(
      `Moved paragraph\n\nParagraph above\n\n<img src="${SHOT}" />\n\nParagraph below\n`,
    );
    const image = await laidOut(editor, (dom) => dom.querySelector('img'));
    const source = [...editor.view.dom.querySelectorAll('p')].find(
      (p) => p.textContent === 'Moved paragraph',
    );
    if (!(source instanceof HTMLElement)) throw new Error('expected the paragraph to drag');
    const grip = editor.view.dom.parentElement?.querySelector('.ok-drag-grip');
    if (!(grip instanceof HTMLElement)) throw new Error('expected the block handle');
    const over = centreOf(source);
    editor.view.dom.dispatchEvent(
      new MouseEvent('mousemove', { bubbles: true, clientX: over.x, clientY: over.y }),
    );
    await vi.waitFor(() => expect(grip.getAttribute('aria-label')).toBe('Select paragraph'), {
      timeout: 5000,
    });
    const transfer = new DataTransfer();
    const drag = (type: 'dragstart' | 'drop' | 'dragend', at: Point) =>
      new DragEvent(type, {
        bubbles: true,
        cancelable: true,
        dataTransfer: transfer,
        clientX: at.x,
        clientY: at.y,
      });

    grip.dispatchEvent(drag('dragstart', centreOf(grip)));
    editor.view.dom.dispatchEvent(drag('drop', centreOf(image)));
    grip.dispatchEvent(drag('dragend', centreOf(image)));

    const live = editor.getJSON();
    expect({
      liveBlocks: topLevelBlocks(live),
      selection: caretPlace(editor),
      childrenOfSelfClosing: childrenOfSelfClosing(live),
      tagsLosingSelfClosure: tagsLosingSelfClosure(mdManager.serialize(live)),
    }).toEqual({
      liveBlocks: ['Paragraph above', 'img', 'Moved paragraph', 'Paragraph below'],
      selection: 'Moved paragraph selected',
      childrenOfSelfClosing: [],
      tagsLosingSelfClosure: [],
    });
  });

  test('a list item dragged by its handle onto an image moves out of its list and beside the image', async () => {
    const editor = mount(`- Moved item\n- Kept item\n\n<img src="${SHOT}" />\n\nParagraph below\n`);
    const image = await laidOut(editor, (dom) => dom.querySelector('img'));
    const listItemDrag = createListItemDragController();
    onTestFinished(listItemDrag.destroy);
    editor.registerPlugin(listItemDrag.plugin);
    let itemPos = -1;
    editor.state.doc.descendants((node, pos) => {
      if (node.type.name === 'listItem' && node.textContent === 'Moved item') itemPos = pos;
    });
    const itemElement = editor.view.nodeDOM(itemPos);
    if (!(itemElement instanceof HTMLElement)) throw new Error('expected the dragged list item');
    const grab = itemElement.getBoundingClientRect();
    const transfer = new DataTransfer();
    const drag = (type: 'dragstart' | 'drop' | 'dragend', at: Point) =>
      new DragEvent(type, {
        bubbles: true,
        cancelable: true,
        dataTransfer: transfer,
        clientX: at.x,
        clientY: at.y,
      });

    expect(
      listItemDrag.start(
        drag('dragstart', { x: grab.left + 5, y: grab.top + grab.height / 2 }),
        editor.view,
        editor.state.doc.nodeAt(itemPos),
        itemPos,
      ),
    ).toBe(true);
    editor.view.dom.dispatchEvent(drag('drop', centreOf(image)));
    itemElement.dispatchEvent(drag('dragend', centreOf(image)));

    const listItemsOutsideImage: string[] = [];
    editor.state.doc.descendants((node) => {
      if (node.type.name === 'jsxComponent' && SELF_CLOSING.has(String(node.attrs.componentName)))
        return false;
      if (node.type.name === 'listItem') listItemsOutsideImage.push(node.textContent);
      return true;
    });
    const live = editor.getJSON();
    expect({
      liveBlocks: topLevelBlocks(live),
      childrenOfSelfClosing: childrenOfSelfClosing(live),
      listItemsOutsideImage,
      tagsLosingSelfClosure: tagsLosingSelfClosure(mdManager.serialize(live)),
    }).toEqual({
      liveBlocks: ['Kept item', 'img', 'Moved item', 'Paragraph below'],
      childrenOfSelfClosing: [],
      listItemsOutsideImage: ['Kept item', 'Moved item'],
      tagsLosingSelfClosure: [],
    });
  });

  test('a locally rendered image dragged onto another image moves beside it and keeps text selected during the drag', async () => {
    const host = installDesktopCloudHost({ bound: false });
    onTestFinished(() => host.uninstall());
    host.renderLocally({
      prefix: LOCAL_RENDER_PREFIX,
      files: [{ path: STAGED, root: 'staging', url: LOCAL_RENDER }],
    });
    host.seed([
      {
        kind: 'status',
        relPath: STAGED,
        root: 'staging',
        status: { kind: 'waiting-for-connection' },
      },
    ]);
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    onTestFinished(() => vi.restoreAllMocks());
    host.answer({ ok: true, path: STAGED, deduped: false });
    const editor = mount(`<img src="${SHOT}" />\n\nKept text stays selected\n`);
    const target = await laidOut(editor, (dom) => dom.querySelector(`img[src="${SHOT}"]`));
    await uploadAndInsert(
      new File([assetBytes('png', 64)], 'local.png', { type: 'image/png' }),
      editor,
      0,
    );
    const local = await vi.waitFor(
      () => {
        const element = editor.view.dom.querySelector(`img[src="${LOCAL_RENDER}"]`);
        if (!(element instanceof HTMLElement))
          throw new Error('the image is not rendered locally yet');
        return element;
      },
      { timeout: 5000 },
    );
    const paragraph = [...editor.view.dom.querySelectorAll('p')].find(
      (p) => p.textContent === 'Kept text stays selected',
    );
    if (!(paragraph instanceof HTMLElement)) throw new Error('expected the selected paragraph');
    const from = editor.view.posAtDOM(paragraph, 0);
    const transfer = new DataTransfer();
    const drag = (type: 'dragstart' | 'drop' | 'dragend', at: Point) =>
      new DragEvent(type, {
        bubbles: true,
        cancelable: true,
        dataTransfer: transfer,
        clientX: at.x,
        clientY: at.y,
      });

    local.dispatchEvent(drag('dragstart', centreOf(local)));
    editor.commands.setTextSelection({ from, to: from + 'Kept'.length });
    expect(
      editor.state.doc.textBetween(editor.state.selection.from, editor.state.selection.to),
    ).toBe('Kept');
    editor.view.dom.dispatchEvent(drag('drop', centreOf(target)));
    local.dispatchEvent(drag('dragend', centreOf(target)));

    const live = editor.getJSON();
    expect({
      liveBlocks: topLevelBlocks(live),
      childrenOfSelfClosing: childrenOfSelfClosing(live),
      tagsLosingSelfClosure: tagsLosingSelfClosure(mdManager.serialize(live)),
    }).toEqual({
      liveBlocks: ['img', 'local img', 'Kept text stays selected'],
      childrenOfSelfClosing: [],
      tagsLosingSelfClosure: [],
    });
  });
});
