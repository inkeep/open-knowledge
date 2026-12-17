import { MarkdownManager } from '@inkeep/openknowledge-core';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { Editor, Extension } from '@tiptap/core';
import type { Node as ProseMirrorNode } from '@tiptap/pm/model';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { setBrowserBrainEntryAccess, setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import {
  DESKTOP_CLOUD_BRAIN_ID,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import { toast } from '@/lib/toast';
import { dispatchPaste } from '../clipboard/paste-event.test-helper.ts';
import { setEditorDocName } from '../extensions/doc-context.ts';
import { sharedExtensions } from '../extensions/shared.ts';
import {
  assetBytes,
  createFields,
  installTestCloudUploadQueue,
  lifecycleCloud,
  uploadRoute,
} from './cloud-lifecycle.test-helper.ts';
import { __resetCloudUploadQueueForTests, hasPendingCloudUploads } from './cloud-upload-queue.ts';
import { uploadDecorationPlugin } from './index.ts';

const uploadDecoration = Extension.create({
  name: 'imageUploadDecoration',
  addProseMirrorPlugins: () => [uploadDecorationPlugin],
});

const mdManager = new MarkdownManager({ extensions: sharedExtensions });

const SELECTED = ['first', 'second', 'third'] as const;
type Selected = (typeof SELECTED)[number];
const NAMED = [...SELECTED, 'fourth'] as const;
type Named = (typeof NAMED)[number];

const KINDS = {
  images: { extension: 'png', type: 'image/png' },
  'plain files': { extension: 'bin', type: 'application/octet-stream' },
} as const;
type Kind = keyof typeof KINDS;

type Door = 'drop' | 'paste';

const CARET_IN_BODY = { start: 1, middle: 3, end: 5 } as const;
const CARET_IN_ONE_TWO = { endOfOne: 4, startOfTwo: 6, endOfTwo: 9 } as const;

function mountUploadEditor(content = '<p>body</p>'): Editor {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const editor = new Editor({
    element: host,
    extensions: [...sharedExtensions, uploadDecoration],
    content,
  });
  setEditorDocName(editor, 'docs/note.md');
  onTestFinished(() => {
    host.remove();
    editor.destroy();
  });
  return editor;
}

function filesNamed(names: readonly Named[], kind: Kind = 'images'): File[] {
  const { extension, type } = KINDS[kind];
  return names.map((name) => new File([assetBytes('png')], `${name}.${extension}`, { type }));
}

function selectedFiles(kind: Kind): File[] {
  return filesNamed(SELECTED, kind);
}

function deliver(editor: Editor, door: Door, files: File[]): void {
  if (door === 'paste') {
    dispatchPaste(editor, {}, files);
    return;
  }
  const fileHandler = editor.extensionManager.extensions.find(
    (extension) => extension.name === 'fileHandler',
  )?.options as { onDrop: (editor: Editor, files: File[], pos: number) => void };
  fileHandler.onDrop(editor, files, editor.state.selection.from);
}

function pageOrder(editor: Editor): Selected[] {
  const markdown = mdManager.serialize(editor.getJSON());
  return SELECTED.filter((name) => markdown.includes(`${name}.`)).sort(
    (a, b) => markdown.indexOf(`${a}.`) - markdown.indexOf(`${b}.`),
  );
}

function fileShownBy(node: ProseMirrorNode): Named | undefined {
  const shown = node.isText ? node.text : JSON.stringify(node.attrs);
  return NAMED.find((name) => shown?.includes(`${name}.`));
}

function pageShows(editor: Editor, { withText = false } = {}): string[] {
  const shown: { readonly dom: Node; readonly label: string }[] = [];
  editor.state.doc.descendants((node, pos) => {
    const name = fileShownBy(node);
    const dom = editor.view.nodeDOM(pos);
    if (dom === null) return;
    if (name !== undefined) shown.push({ dom, label: name });
  });
  for (const skeleton of editor.view.dom.querySelectorAll('[data-upload-widget]')) {
    const label = skeleton.getAttribute('aria-label') ?? '';
    const name = NAMED.find((candidate) => label.includes(`${candidate}.`));
    shown.push({ dom: skeleton, label: `uploading ${name}` });
  }
  if (withText) {
    const texts = document.createTreeWalker(editor.view.dom, NodeFilter.SHOW_TEXT);
    for (let text = texts.nextNode(); text !== null; text = texts.nextNode()) {
      if (!shown.some(({ dom }) => dom.contains(text))) {
        shown.push({ dom: text, label: text.textContent ?? '' });
      }
    }
  }
  return shown
    .sort((a, b) =>
      a.dom.compareDocumentPosition(b.dom) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1,
    )
    .map(({ label }) => label);
}

function heldAnswers() {
  const held = new Map<string, PromiseWithResolvers<void>>();
  const asked: string[] = [];
  const holdOf = (name: string) => {
    const existing = held.get(name);
    if (existing !== undefined) return existing;
    const created = Promise.withResolvers<void>();
    held.set(name, created);
    return created;
  };
  return {
    asked,
    until: (fileName: string) => {
      asked.push(fileName);
      return holdOf(fileName.slice(0, fileName.indexOf('.'))).promise;
    },
    release: (name: Named) => holdOf(name).resolve(),
  };
}

function holdCloudCreates(): ReturnType<typeof heldAnswers> {
  const answers = heldAnswers();
  const cloud = lifecycleCloud();
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init: RequestInit = {}) => {
    if (/^POST \/v1\/brains\/[^/]+\/uploads$/.test(uploadRoute(input, init))) {
      const { target } = createFields(init).request as { target: { name: string } };
      await answers.until(target.name);
    }
    return cloud.fetch(input, init);
  });
  return answers;
}

async function releaseThirdFirstSecond(
  editor: Editor,
  answers: ReturnType<typeof heldAnswers>,
): Promise<void> {
  expect(pageShows(editor)).toEqual(['uploading first', 'uploading second', 'uploading third']);

  answers.release('third');
  await expect.poll(() => pageOrder(editor)).toHaveLength(1);
  expect(pageOrder(editor)).toEqual(['third']);
  expect(pageShows(editor)).toEqual(['uploading first', 'uploading second', 'third']);

  answers.release('first');
  await expect.poll(() => pageOrder(editor)).toHaveLength(2);
  expect(pageOrder(editor)).toEqual(['first', 'third']);
  expect(pageShows(editor)).toEqual(['first', 'uploading second', 'third']);

  answers.release('second');
  await expect.poll(() => pageOrder(editor)).toHaveLength(3);
  expect(pageOrder(editor)).toEqual(['first', 'second', 'third']);
  expect(pageShows(editor)).toEqual(['first', 'second', 'third']);
}

beforeEach(() => {
  toast.clearAll();
  installTestCloudUploadQueue();
});

afterEach(() => {
  toast.clearAll();
  switchBrainScope({ brainPath: null });
  __resetCloudUploadQueueForTests();
  setBrowserBrainId(null);
  setBrowserBrainEntryAccess(null);
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('files a Cloud upload carries land in the order they were selected', () => {
  beforeEach(() => {
    window.history.replaceState(
      null,
      '',
      '/projects/12345678-1234-4234-8234-123456789012#/docs/note.md',
    );
  });

  test.for([
    ['drop', 'images', 'start'],
    ['paste', 'images', 'start'],
    ['drop', 'plain files', 'start'],
    ['paste', 'images', 'middle'],
    ['paste', 'images', 'end'],
  ] as const)(
    'a %s of %s at the %s of a line whose uploads become ready third, first, second',
    async ([door, kind, caret]) => {
      const answers = holdCloudCreates();
      const editor = mountUploadEditor();
      editor.commands.setTextSelection(CARET_IN_BODY[caret]);

      deliver(editor, door, selectedFiles(kind));
      await expect.poll(() => answers.asked.length).toBe(SELECTED.length);

      await releaseThirdFirstSecond(editor, answers);
      await expect.poll(hasPendingCloudUploads).toBe(false);
    },
  );

  test('a drop of images into an empty page whose uploads become ready third, first, second', async () => {
    const answers = holdCloudCreates();
    const editor = mountUploadEditor('<p></p>');

    deliver(editor, 'drop', selectedFiles('images'));
    await expect.poll(() => answers.asked.length).toBe(SELECTED.length);

    await releaseThirdFirstSecond(editor, answers);
    await expect.poll(hasPendingCloudUploads).toBe(false);
  });

  test('a later drop higher in the page that becomes ready first leaves the earlier drop at its own place', async () => {
    const answers = holdCloudCreates();
    const editor = mountUploadEditor('<p>one</p><p>two</p>');
    const files = selectedFiles('images');

    editor.commands.setTextSelection(CARET_IN_ONE_TWO.endOfTwo);
    deliver(editor, 'drop', files.slice(0, 1));
    editor.commands.setTextSelection(CARET_IN_ONE_TWO.endOfOne);
    deliver(editor, 'drop', files.slice(1, 2));
    await expect.poll(() => answers.asked.length).toBe(2);

    answers.release('second');
    await expect.poll(() => pageOrder(editor)).toHaveLength(1);
    expect(pageShows(editor, { withText: true })).toEqual([
      'one',
      'second',
      'two',
      'uploading first',
    ]);

    answers.release('first');
    await expect.poll(() => pageOrder(editor)).toHaveLength(2);
    expect(pageShows(editor, { withText: true })).toEqual(['one', 'second', 'two', 'first']);
    await expect.poll(hasPendingCloudUploads).toBe(false);
  });

  test('two pastes close together whose uploads become ready second, third, fourth, first keep each paste’s files together', async () => {
    const answers = holdCloudCreates();
    const editor = mountUploadEditor('<p>one</p><p>two</p>');
    const landed = (name: Named) => () => pageShows(editor).includes(name);

    editor.commands.setTextSelection(CARET_IN_ONE_TWO.startOfTwo);
    deliver(editor, 'paste', filesNamed(['first', 'second']));
    await expect.poll(() => answers.asked.length).toBe(2);
    answers.release('second');
    await expect.poll(landed('second')).toBe(true);

    editor.commands.setTextSelection(CARET_IN_ONE_TWO.endOfOne);
    deliver(editor, 'paste', filesNamed(['third', 'fourth']));
    await expect.poll(() => answers.asked.length).toBe(4);
    answers.release('third');
    await expect.poll(landed('third')).toBe(true);
    expect(pageShows(editor)).toEqual(['third', 'uploading fourth', 'uploading first', 'second']);

    answers.release('fourth');
    await expect.poll(landed('fourth')).toBe(true);
    answers.release('first');
    await expect.poll(landed('first')).toBe(true);
    expect(pageShows(editor, { withText: true })).toEqual([
      'one',
      'third',
      'fourth',
      'first',
      'second',
      'two',
    ]);
    await expect.poll(hasPendingCloudUploads).toBe(false);
  });
});

describe('files a Desktop synced folder writes land in the order they were selected', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/#/docs/note.md');
    vi.stubGlobal('fetch', () => {
      throw new Error('the Desktop upload reached the network instead of the synced folder');
    });
  });

  test.for(['drop', 'paste'] as const)(
    'a %s of images whose folder writes finish third, first, second',
    async (door) => {
      installClients(
        createDesktopClients({
          cloudServer:
            parseCloudServer('https://cloud.example') ?? expect.unreachable('the server parses'),
          ...createLocalEndpointStandIn().inputs,
        }),
      );
      const host = installDesktopCloudHost({ bound: true });
      onTestFinished(() => host.uninstall());
      enterBrain({
        brain: {
          host: 'cloud',
          account: {
            server:
              parseCloudServer('https://cloud.example') ?? expect.unreachable('the server parses'),
            accountId: 'account-a',
          },
          workspaceId: 'workspace-a',
          brainId:
            parseCloudBrainId(DESKTOP_CLOUD_BRAIN_ID) ?? expect.unreachable('the brain id parses'),
        },
        name: 'Cloud notes',
      });
      const answers = heldAnswers();
      host.answer(async (call) => {
        await answers.until(call.file.name);
        return { ok: true, path: `docs/${call.file.name}`, deduped: true };
      });
      const editor = mountUploadEditor();

      deliver(editor, door, selectedFiles('images'));
      await expect.poll(() => answers.asked.length).toBe(SELECTED.length);

      await releaseThirdFirstSecond(editor, answers);
    },
  );
});
