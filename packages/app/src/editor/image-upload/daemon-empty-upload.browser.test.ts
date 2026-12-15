import { MarkdownManager } from '@inkeep/openknowledge-core';
import { Editor, Extension } from '@tiptap/core';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import {
  type DesktopCloudHost,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import type { Notice } from '@/lib/toast';
import { setEditorDocName } from '../extensions/doc-context.ts';
import { sharedExtensions } from '../extensions/shared.ts';
import { __resetCloudUploadQueueForTests } from './cloud-upload-queue.ts';
import { uploadAndInsert, uploadDecorationPlugin } from './index.ts';

const errors: string[] = [];

vi.mock('@/lib/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  return {
    ...actual,
    toast: {
      ...actual.toast,
      show: ({ title, tone }: Notice) => {
        if (tone === 'error' && typeof title === 'string') errors.push(title);
      },
    },
  };
});

const uploadDecoration = Extension.create({
  name: 'imageUploadDecoration',
  addProseMirrorPlugins: () => [uploadDecorationPlugin],
});

const mdManager = new MarkdownManager({ extensions: sharedExtensions });

let host: DesktopCloudHost;
let rendererFetches: string[];

function mountEditor(): Editor {
  const element = document.createElement('div');
  document.body.appendChild(element);
  const editor = new Editor({
    element,
    extensions: [...sharedExtensions, uploadDecoration],
    content: '<p>body</p>',
  });
  setEditorDocName(editor, 'docs/note');
  return editor;
}

beforeEach(() => {
  errors.length = 0;
  rendererFetches = [];
  window.history.replaceState(
    null,
    '',
    '/projects/12345678-1234-4234-8234-123456789012#/docs/note',
  );
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    rendererFetches.push(String(input));
    return new Response('unexpected', { status: 500 });
  });
});

afterEach(() => {
  host.uninstall();
  __resetCloudUploadQueueForTests();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

test('with a bound folder an empty .txt drop is handed to the Desktop write call and linked', async () => {
  host = installDesktopCloudHost({ bound: true });
  host.answer(() => {
    setTimeout(() =>
      host.emit({
        kind: 'created',
        root: 'folder',
        relPath: 'docs/empty.txt',
        reservedPath: 'docs/empty.txt',
        uploadId: 'u1',
        deduped: false,
      }),
    );
    return { ok: true, path: 'docs/empty.txt', deduped: false };
  });
  const editor = mountEditor();

  await uploadAndInsert(
    new File([], 'empty.txt', { type: 'text/plain' }),
    editor,
    editor.state.selection.from,
  );

  expect({ written: host.writes.map((write) => write.file.name), errors }).toEqual({
    written: ['empty.txt'],
    errors: [],
  });
  expect(mdManager.serialize(editor.getJSON())).toContain('empty.txt');
  expect(rendererFetches).toEqual([]);
  editor.destroy();
});

test('a refusal reason an older Desktop still sends shows the generic failure, never an object', async () => {
  host = installDesktopCloudHost({ bound: true });
  const legacyEmptyRefusal = { ok: false, reason: 'empty-file' };
  host.answer(legacyEmptyRefusal as unknown as Parameters<DesktopCloudHost['answer']>[0]);
  const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const editor = mountEditor();

  await uploadAndInsert(
    new File([], 'empty.txt', { type: 'text/plain' }),
    editor,
    editor.state.selection.from,
  );

  expect({ written: host.writes.map((write) => write.file.name), errors }).toEqual({
    written: ['empty.txt'],
    errors: ['Upload failed'],
  });
  expect(logged).toHaveBeenCalledWith(
    '[daemon-upload] the Desktop answered with an unknown refusal',
    'empty-file',
  );
  logged.mockRestore();
  editor.destroy();
});
