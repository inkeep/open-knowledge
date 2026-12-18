import { MarkdownManager } from '@inkeep/openknowledge-core';
import { LINEAGE_DOC_ID_KEY } from '@inkeep/openknowledge-core/constants/doc-lifecycle';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { BRAIN_SETTINGS, createSettingsReader } from '@inkeep/openknowledge-core/settings';
import { CLOUD_UPLOAD_LIMITS } from '@inkeep/openknowledge-core/uploads';
import { cleanup } from '@testing-library/react';
import { Editor, Extension } from '@tiptap/core';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { BaseToaster } from '@/components/ui/base-toast';
import { subscribeAssetUploadStatuses } from '@/lib/asset-upload-status';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { removeDaemonUpload } from '@/lib/daemon-upload-actions';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { queryClient } from '@/lib/data/query-client';
import { readKey } from '@/lib/data/settings-keys';
import {
  DESKTOP_CLOUD_BRAIN_ID,
  DESKTOP_CLOUD_BRAIN_URL,
  type DesktopCloudHost,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import { toast } from '@/lib/toast';
import { setUploadLimits } from '@/lib/upload-limits-store';
import { documentItem } from '@/test-utils/file-items.test-helper';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { dispatchPaste } from '../clipboard/paste-event.test-helper.ts';
import { setEditorDocument, setEditorPath } from '../extensions/doc-context.ts';
import { sharedExtensions } from '../extensions/shared.ts';
import { assetBytes, installTestCloudUploadQueue } from './cloud-lifecycle.test-helper.ts';
import { __resetCloudUploadQueueForTests, hasPendingCloudUploads } from './cloud-upload-queue.ts';
import { uploadAndInsert, uploadDecorationPlugin } from './index.ts';

function publishedTitles(tone: 'error' | 'info') {
  return vi
    .mocked(toast.show)
    .mock.calls.filter(([notice]) => notice.tone === tone)
    .map(([notice]) => renderedMessageText(notice.title));
}

const uploadDecoration = Extension.create({
  name: 'imageUploadDecoration',
  addProseMirrorPlugins: () => [uploadDecorationPlugin],
});

const mdManager = new MarkdownManager({ extensions: sharedExtensions });

const editors: Editor[] = [];

function mountUploadEditor(): Editor {
  const element = document.createElement('div');
  document.body.appendChild(element);
  const editor = new Editor({
    element,
    extensions: [...sharedExtensions, uploadDecoration],
    content: '<p>body</p>',
  });
  setEditorPath(editor, 'docs/note.md');
  editors.push(editor);
  return editor;
}

function markdownOf(editor: Editor): string {
  return mdManager.serialize(editor.getJSON());
}

function skeletons(): NodeListOf<Element> {
  return document.querySelectorAll('[data-upload-widget="loading"]');
}

function fileDoors(editor: Editor) {
  return editor.extensionManager.extensions.find((extension) => extension.name === 'fileHandler')
    ?.options as {
    onDrop: (editor: Editor, files: File[], pos: number) => void;
  };
}

const OTHER_BRAIN_ID = '0195ca00-0000-7000-8000-0000000000d2';

function showCloudBrain(brainId: string, name: string): void {
  enterBrain({
    brain: {
      host: 'cloud',
      account: {
        server:
          parseCloudServer('https://cloud.example') ?? expect.unreachable('the server parses'),
        accountId: 'account-a',
      },
      workspaceId: 'workspace-a',
      brainId: parseCloudBrainId(brainId) ?? expect.unreachable('the brain id parses'),
    },
    name,
  });
}

function showCloudBrainWithSyncedFolder(): DesktopCloudHost {
  installClients(
    createDesktopClients({
      cloudServer:
        parseCloudServer('https://cloud.example') ?? expect.unreachable('the server parses'),
      ...createLocalEndpointStandIn().inputs,
    }),
  );
  const host = installDesktopCloudHost({ bound: true });
  onTestFinished(() => {
    host.uninstall();
  });
  showCloudBrain(DESKTOP_CLOUD_BRAIN_ID, 'Cloud notes');
  return host;
}

beforeEach(() => {
  vi.spyOn(toast, 'show');
  window.history.replaceState(null, '', '/#/docs/note.md');
  installTestCloudUploadQueue();
  vi.stubGlobal('fetch', () => {
    throw new Error('the Desktop drop reached the network instead of the synced folder');
  });
});

afterEach(() => {
  cleanup();
  toast.clearAll();
  vi.mocked(toast.show).mockRestore();
  for (const editor of editors.splice(0)) {
    editor.view.dom.parentElement?.remove();
    editor.destroy();
  }
  switchBrainScope({ brainPath: null });
  __resetCloudUploadQueueForTests();
  setBrowserBrainId(null);
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

describe('the Desktop paste and drop doors', () => {
  test('a paste reaches the Desktop write with the clipboard-paste intake and a drop without it, each handing the brain’s upload limits', async () => {
    const host = showCloudBrainWithSyncedFolder();
    const raised = { ...CLOUD_UPLOAD_LIMITS, maxSize: CLOUD_UPLOAD_LIMITS.maxSize * 2 };
    setUploadLimits(raised);
    host.answer({ ok: true, path: 'docs/image.png', deduped: true });
    const editor = mountUploadEditor();
    const png = () => new File([assetBytes('png')], 'image.png', { type: 'image/png' });

    dispatchPaste(editor, {}, [png()]);
    await vi.waitFor(() => expect(host.writes).toHaveLength(1));
    fileDoors(editor).onDrop(editor, [png()], editor.state.selection.from);
    await vi.waitFor(() => expect(host.writes).toHaveLength(2));

    expect(host.writes.map((write) => write.target.intake)).toEqual(['clipboard_paste', undefined]);
    expect(Object.hasOwn(host.writes[1]?.target ?? {}, 'intake')).toBe(false);
    expect(host.writes.map((write) => write.target.uploadLimits)).toEqual([raised, raised]);
    expect(host.writes.map((write) => write.target.projectUrl)).toEqual([
      DESKTOP_CLOUD_BRAIN_URL,
      DESKTOP_CLOUD_BRAIN_URL,
    ]);
  });

  test('a paste hands main the attachment folder the page has read for its brain, and none before the page has read it', async () => {
    const host = showCloudBrainWithSyncedFolder();
    host.answer({ ok: true, path: 'docs/image.png', deduped: true });
    const editor = mountUploadEditor();
    const png = () => new File([assetBytes('png')], 'image.png', { type: 'image/png' });
    const reading = await createSettingsReader({
      settings: BRAIN_SETTINGS,
      source: {
        load: async () => ({ kind: 'stored', values: { 'content.attachmentFolderPath': 'media' } }),
      },
    }).read({ canChange: true });
    onTestFinished(() => queryClient.clear());

    dispatchPaste(editor, {}, [png()]);
    await vi.waitFor(() => expect(host.writes).toHaveLength(1));
    queryClient.setQueryData(
      readKey('account-a', ['brains', 'settings', 'get'], { brainId: DESKTOP_CLOUD_BRAIN_ID }),
      reading,
    );
    dispatchPaste(editor, {}, [png()]);
    await vi.waitFor(() => expect(host.writes).toHaveLength(2));

    expect(host.writes.map((write) => write.target.attachmentFolder)).toEqual([
      undefined,
      reading.settings['content.attachmentFolderPath'],
    ]);
  });

  test('a drop the Desktop refuses because its window no longer shows the brain it was made in fails, and the page uploads nothing itself', async () => {
    const host = showCloudBrainWithSyncedFolder();
    host.answer({ ok: false, reason: 'not-cloud-window' });
    const editor = mountUploadEditor();
    const png = new File([assetBytes('png')], 'image.png', { type: 'image/png' });

    await uploadAndInsert(png, editor, editor.state.selection.from);

    expect(host.writes).toHaveLength(1);
    expect(publishedTitles('error')).toEqual(['Upload failed']);
    expect(skeletons()).toHaveLength(0);
    expect(markdownOf(editor)).toBe('body\n');
    expect(hasPendingCloudUploads()).toBe(false);
  });

  test('a lease on a dropped file names the brain the drop was made in, and its release still names that brain after the window shows another one', async () => {
    const host = showCloudBrainWithSyncedFolder();
    host.answer({ ok: true, path: 'docs/image.png', deduped: false });
    const editor = mountUploadEditor();
    fileDoors(editor).onDrop(
      editor,
      [new File([assetBytes('png')], 'image.png', { type: 'image/png' })],
      editor.state.selection.from,
    );
    await vi.waitFor(() => expect(host.leases).toEqual(['take docs/image.png docs/note.md']));
    host.emit({
      kind: 'status',
      relPath: 'docs/image.png',
      root: 'folder',
      status: { kind: 'waiting-for-connection' },
    });
    await vi.waitFor(() => expect(markdownOf(editor)).toContain('image.png'));

    switchBrainScope({ brainPath: `/brains/${OTHER_BRAIN_ID}` });
    showCloudBrain(OTHER_BRAIN_ID, 'Other notes');
    onTestFinished(subscribeAssetUploadStatuses(() => undefined));

    await vi.waitFor(() =>
      expect(host.leases).toEqual([
        'take docs/image.png docs/note.md',
        'release docs/image.png docs/note.md',
      ]),
    );
  });

  test('a Markdown file the Desktop wrote into the synced folder links to its page at once and follows no upload', async () => {
    const host = showCloudBrainWithSyncedFolder();
    host.answer({
      ok: true,
      path: 'docs/notes.md',
      deduped: false,
      page: true,
    });
    const editor = mountUploadEditor();

    await uploadAndInsert(new File(['# Notes\n'], 'notes.md'), editor, editor.state.selection.from);

    expect(publishedTitles('error')).toEqual([]);
    expect(skeletons()).toHaveLength(0);
    expect(markdownOf(editor)).toBe('[[docs/notes.md]]body\n');
    expect(host.leases).toEqual([]);
  });

  test.each([
    ['new', false],
    ['deduped', true],
  ] as const)(
    'a Markdown file the Desktop stored in the synced folder as a read-only file (%s) links to the file, not a page',
    async (_case, deduped) => {
      const host = showCloudBrainWithSyncedFolder();
      host.answer({ ok: true, path: 'docs/big.md', deduped });
      const editor = mountUploadEditor();

      await uploadAndInsert(new File(['# Big\n'], 'big.md'), editor, editor.state.selection.from);

      expect(publishedTitles('error')).toEqual([]);
      expect(skeletons()).toHaveLength(0);
      expect(markdownOf(editor)).toBe('[big.md](big.md)body\n');
    },
  );

  test('a Markdown file the Desktop leaves to the server because no folder is synced is imported as a page', async () => {
    const host = showCloudBrainWithSyncedFolder();
    host.answer({ ok: false, reason: 'not-bound' });
    const requested: string[] = [];
    installTestCloudUploadQueue({
      attachmentFolderPath: async () => './',
      importDocument: async (path) => {
        requested.push(path);
        return {
          ok: true,
          status: 201,
          value: documentItem(path),
        };
      },
    });
    const editor = mountUploadEditor();

    await uploadAndInsert(new File(['# Notes\n'], 'notes.md'), editor, editor.state.selection.from);

    expect(host.writes).toHaveLength(1);
    expect(requested).toEqual(['docs/notes.md']);
    expect(publishedTitles('error')).toEqual([]);
    expect(markdownOf(editor)).toBe('[[docs/notes.md]]body\n');
  });

  test('a Desktop case-clash refusal names the synced file the drop clashes with and inserts no link', async () => {
    const host = showCloudBrainWithSyncedFolder();
    host.answer({
      ok: false,
      reason: 'name-refused',
      nameReason: 'case-clash',
      clashesWith: 'docs/Photo.png',
    });
    const editor = mountUploadEditor();
    const tray = renderWithI18n(createElement(BaseToaster));

    await uploadAndInsert(
      new File([assetBytes('png')], 'photo.png', { type: 'image/png' }),
      editor,
      editor.state.selection.from,
    );

    expect(publishedTitles('error')).toHaveLength(1);
    expect(publishedTitles('error')[0]).toContain(
      'photo.png clashes with docs/Photo.png, whose name differs only by letter case or accents.',
    );
    const heading = await tray.findByRole('heading', {
      name: 'photo.png clashes with docs/Photo.png, whose name differs only by letter case or accents.',
    });
    expect(heading.querySelector('code')?.textContent).toBe('docs/Photo.png');
    expect(markdownOf(editor)).toBe('body\n');
  });
});

describe('an upload whose exact name already holds its bytes', () => {
  const REUSE_MSGID = 'Already at {assetContentPath} — reusing.';

  test('the Desktop folder write says the existing file is reused and links it', async () => {
    const host = showCloudBrainWithSyncedFolder();
    host.answer({ ok: true, path: 'docs/gate.png', deduped: true });
    const editor = mountUploadEditor();

    await uploadAndInsert(
      new File([assetBytes('png')], 'gate.png', { type: 'image/png' }),
      editor,
      editor.state.selection.from,
    );

    expect(host.writes).toHaveLength(1);
    expect(publishedTitles('info')).toEqual([
      REUSE_MSGID.replace('{assetContentPath}', 'docs/gate.png'),
    ]);
    expect(publishedTitles('error')).toEqual([]);
    expect(markdownOf(editor)).toContain('docs/gate.png');
  });

  test("the Desktop folder write names the dropping page's document id once the page has one", async () => {
    const host = showCloudBrainWithSyncedFolder();
    host.answer({ ok: true, path: 'docs/gate.png', deduped: true });
    const editor = mountUploadEditor();
    const page = new Y.Doc();
    setEditorDocument(editor, page);
    const drop = () =>
      uploadAndInsert(
        new File([assetBytes('png')], 'gate.png', { type: 'image/png' }),
        editor,
        editor.state.selection.from,
      );

    await drop();
    page.getMap('lifecycle').set(LINEAGE_DOC_ID_KEY, 'doc-dropping-page');
    await drop();

    expect(host.writes.map((write) => write.target.pageId)).toEqual([
      undefined,
      'doc-dropping-page',
    ]);
    expect(Object.hasOwn(host.writes[0]?.target ?? {}, 'pageId')).toBe(false);
  });
});

describe('Remove on a file dropped into the synced folder', () => {
  test('a Remove the window refuses keeps the link and says why', async () => {
    const host = showCloudBrainWithSyncedFolder();
    host.answer(() => {
      setTimeout(() =>
        host.emit({
          kind: 'created',
          root: 'folder',
          relPath: 'docs/shot.png',
          reservedPath: 'docs/shot.png',
          uploadId: 'u1',
          deduped: false,
        }),
      );
      return { ok: true, path: 'docs/shot.png', deduped: false };
    });
    host.answerRemove({ ok: false, reason: 'disk' });
    const editor = mountUploadEditor();
    await uploadAndInsert(
      new File([assetBytes('png')], 'shot.png', { type: 'image/png' }),
      editor,
      editor.state.selection.from,
    );
    const linked = markdownOf(editor);
    expect(linked).toContain('docs/shot.png');

    await removeDaemonUpload('docs/shot.png');

    expect(markdownOf(editor)).toBe(linked);
    expect(publishedTitles('error')).toEqual(["Folder sync couldn't do that. Try again."]);
  });
});
