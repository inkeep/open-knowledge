import type { HocuspocusProvider } from '@hocuspocus/provider';
import type { CloudAssetWriteResult } from '@inkeep/openknowledge-core/desktop-bridge';
import { parseCloudBrainId, parseCloudServer } from '@inkeep/openknowledge-core/names';
import { cleanup } from '@testing-library/react';
import { Editor, Extension } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import * as Y from 'yjs';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import {
  DESKTOP_CLOUD_BRAIN_ID,
  type DesktopCloudHost,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import { toast } from '@/lib/toast';
import { renderedMessageText } from '@/test-utils/rendered-message.test-helper';
import {
  __resetCacheForTests,
  claimTiptapEditor,
  mountTiptapEditor,
  releaseTiptapEditor,
} from '../editor-cache.ts';
import { setEditorDocName } from '../extensions/doc-context.ts';
import { sharedExtensions } from '../extensions/shared.ts';
import { assetBytes, installTestCloudUploadQueue } from './cloud-lifecycle.test-helper.ts';
import { __resetCloudUploadQueueForTests } from './cloud-upload-queue.ts';
import { uploadAndInsert, uploadDecorationPlugin } from './index.ts';

const uploadDecoration = Extension.create({
  name: 'imageUploadDecoration',
  addProseMirrorPlugins: () => [uploadDecorationPlugin],
});

function noticeTitles(tone: 'error' | 'warning') {
  return vi
    .mocked(toast.show)
    .mock.calls.filter(([notice]) => notice.tone === tone)
    .map(([notice]) => renderedMessageText(notice.title));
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
  return host;
}

const LARGE_PAGE = { viewCount: 0, bytes: 9_000_000 };
const SMALL_PAGE = { viewCount: 0, bytes: 1_000 };

function mountPage(sizeStats: { viewCount: number; bytes: number }) {
  const container = document.createElement('div');
  document.body.appendChild(container);
  onTestFinished(() => container.remove());
  const entry = mountTiptapEditor({
    docName: 'docs/note',
    container,
    sizeStats,
    factory: (element) => {
      const editor = new Editor({
        element,
        extensions: [...sharedExtensions, uploadDecoration],
        content: '<p>body</p>',
      });
      setEditorDocName(editor, 'docs/note');
      const ydoc = new Y.Doc();
      return {
        editor,
        ydoc,
        ytext: ydoc.getText('source'),
        provider: { destroy: () => undefined } as unknown as HocuspocusProvider,
      };
    },
  });
  const owner = {};
  claimTiptapEditor(entry, owner);
  return { editor: entry.editor, leave: () => releaseTiptapEditor(entry, owner) };
}

beforeEach(() => {
  vi.spyOn(toast, 'show');
  window.history.replaceState(null, '', '/#/docs/note');
  installTestCloudUploadQueue();
  vi.stubGlobal('fetch', () => {
    throw new Error('the Desktop drop reached the network');
  });
});

afterEach(() => {
  cleanup();
  toast.clearAll();
  vi.mocked(toast.show).mockRestore();
  __resetCacheForTests();
  switchBrainScope({ brainPath: null });
  __resetCloudUploadQueueForTests();
  setBrowserBrainId(null);
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

const png = () => new File([assetBytes('png')], 'shot.png', { type: 'image/png' });

describe('a Desktop folder upload refused after the person left the page', () => {
  test('a parked page keeps its editor, and the refusal shows its notice', async () => {
    const host = showCloudBrainWithSyncedFolder();
    const page = mountPage(SMALL_PAGE);
    host.answer(() => {
      page.leave();
      return { ok: false, reason: 'disk' };
    });

    await uploadAndInsert(png(), page.editor, page.editor.state.selection.from);

    expect(host.writes).toHaveLength(1);
    expect(page.editor.isDestroyed).toBe(false);
    expect(noticeTitles('error')).toEqual(['The file could not be saved. Try again.']);
  });

  test.each<{ name: string; answer: () => CloudAssetWriteResult; title: string }>([
    {
      name: 'a disk refusal',
      answer: () => ({ ok: false, reason: 'disk' }),
      title: 'The file could not be saved. Try again.',
    },
    {
      name: 'a failed write call',
      answer: () => {
        throw new Error('ipc channel closed');
      },
      title: 'Upload failed',
    },
    {
      name: 'a case-clash name refusal',
      answer: () => ({
        ok: false,
        reason: 'name-refused',
        nameReason: 'case-clash',
        clashesWith: 'docs/Shot.png',
      }),
      title:
        'shot.png clashes with docs/Shot.png, whose name differs only by letter case or accents.',
    },
  ])('a page whose editor is destroyed on leave still shows $name', async ({ answer, title }) => {
    const host = showCloudBrainWithSyncedFolder();
    const page = mountPage(LARGE_PAGE);
    host.answer(() => {
      page.leave();
      return answer();
    });

    await uploadAndInsert(png(), page.editor, 0);

    expect(host.writes).toHaveLength(1);
    expect(page.editor.isDestroyed).toBe(true);
    expect(noticeTitles('error')).toEqual([title]);
  });
});
