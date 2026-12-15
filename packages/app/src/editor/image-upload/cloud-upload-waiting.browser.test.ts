import { Editor, Extension } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import { afterEach, beforeEach, describe, expect, onTestFinished, test } from 'vitest';
import { page } from 'vitest/browser';
import { dynamicActivate } from '@/lib/activate-locale';
import { setBrowserBrainEntryAccess } from '@/lib/brain-capabilities';
import {
  applyTheme,
  colorContrastOf,
  THEMES,
} from '../../../tests/foundation/color-contrast.test-helper';
import { setEditorDocName } from '../extensions/doc-context.ts';
import { assetBytes, installOfflineCloudUploadQueue } from './cloud-lifecycle.test-helper.ts';
import { __resetCloudUploadQueueForTests } from './cloud-upload-queue.ts';
import { uploadAndInsert, uploadDecorationPlugin } from './index.ts';

const BRAIN_PAGE = '/projects/12345678-1234-4234-8234-123456789012#/docs/note';

let previousUrl = '';
let editor: Editor | null = null;

beforeEach(() => {
  previousUrl = window.location.href;
  window.history.replaceState(null, '', BRAIN_PAGE);
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
});

afterEach(() => {
  editor?.destroy();
  editor = null;
  document.body.replaceChildren();
  __resetCloudUploadQueueForTests();
  applyTheme('light');
  window.history.replaceState(null, '', previousUrl);
  setBrowserBrainEntryAccess(null);
});

function mountPage(): Editor {
  const host = document.createElement('div');
  host.className = 'bg-background text-foreground';
  document.body.appendChild(host);
  const mounted = new Editor({
    element: host,
    extensions: [
      StarterKit,
      Extension.create({
        name: 'imageUploadDecoration',
        addProseMirrorPlugins: () => [uploadDecorationPlugin],
      }),
    ],
    content: '<p>body</p>',
  });
  setEditorDocName(mounted, 'docs/note');
  return mounted;
}

function waitingSkeleton(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[data-upload-widget="waiting"]');
}

describe('a Web drop waiting for the connection', () => {
  test('updates the waiting upload text and accessible name when the language changes', async () => {
    onTestFinished(() => dynamicActivate('en'));
    await dynamicActivate('en');
    const { queue } = installOfflineCloudUploadQueue();
    const mounted = mountPage();
    editor = mounted;
    const doc = mounted.state.doc;
    const finished = uploadAndInsert(
      new File([assetBytes('png')], 'gate.png', { type: 'image/png' }),
      mounted,
      mounted.state.selection.from,
    );
    onTestFinished(async () => {
      queue.stopAll();
      await finished;
    });

    const waiting = page.getByRole('status', { name: 'Waiting to upload', exact: true });
    await expect.element(waiting).toHaveTextContent('Waiting to upload');
    const widget = waiting.element();

    await dynamicActivate('fr');

    expect(page.getByRole('status').element()).toBe(widget);
    expect(mounted.state.doc.eq(doc)).toBe(true);
    expect.soft(widget).toHaveTextContent('En attente d’envoi');
    expect.soft(widget).toHaveAccessibleName('En attente d’envoi');
  });

  test.each(THEMES)('reads its status at AA contrast in the %s theme', async (theme) => {
    applyTheme(theme);
    installOfflineCloudUploadQueue();
    editor = mountPage();
    void uploadAndInsert(
      new File([assetBytes('png')], 'gate.png', { type: 'image/png' }),
      editor,
      editor.state.selection.from,
    );
    await expect.poll(waitingSkeleton).not.toBeNull();
    const skeleton = waitingSkeleton();
    if (skeleton === null) throw new Error('the waiting skeleton left the page');

    const report = await colorContrastOf(skeleton);

    expect(report.checked.some((html) => html.includes('Waiting to upload'))).toBe(true);
    expect(report.failing).toEqual([]);
    expect(report.undetermined).toEqual([]);
  });
});
