import { act, cleanup, screen } from '@testing-library/react';
import { Editor, Extension } from '@tiptap/core';
import { createElement } from 'react';
import { afterEach, beforeAll, beforeEach, expect, onTestFinished, test } from 'vitest';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { dynamicActivate } from '@/lib/activate-locale';
import { setBrowserBrainEntryAccess } from '@/lib/brain-capabilities';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { setEditorDocName } from '../extensions/doc-context.ts';
import { sharedExtensions } from '../extensions/shared.ts';
import { assetBytes, lifecycleCloud, testUploadClient } from './cloud-lifecycle.test-helper.ts';
import { __resetCloudUploadQueueForTests, createCloudUploadQueue } from './cloud-upload-queue.ts';
import { uploadAndInsert, uploadDecorationPlugin } from './index.ts';
import {
  expectRefusalShown,
  refusalResponse,
  UPLOAD_REFUSAL_CASES,
} from './upload-refusal-cases.test-helper.ts';

const BRAIN_PAGE = '/projects/12345678-1234-4234-8234-123456789012#/docs/note.md';

let previousUrl = '';
let editor: Editor | null = null;

beforeAll(async () => {
  await dynamicActivate('fr');
  await dynamicActivate('en');
});

beforeEach(() => {
  previousUrl = window.location.href;
  window.history.replaceState(null, '', BRAIN_PAGE);
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
  renderWithI18n(createElement(BaseToaster));
  onTestFinished(() => dynamicActivate('en'));
});

afterEach(() => {
  if (editor?.isDestroyed === false) editor.destroy();
  editor = null;
  cleanup();
  toast.clearAll();
  document.body.replaceChildren();
  __resetCloudUploadQueueForTests();
  window.history.replaceState(null, '', previousUrl);
  setBrowserBrainEntryAccess(null);
});

function mountPage(): Editor {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const mounted = new Editor({
    element: host,
    extensions: [
      ...sharedExtensions,
      Extension.create({
        name: 'imageUploadDecoration',
        addProseMirrorPlugins: () => [uploadDecorationPlugin],
      }),
    ],
    content: '<p>body</p>',
  });
  setEditorDocName(mounted, 'docs/note.md');
  return mounted;
}

function imageSources(page: Editor): string[] {
  const sources: string[] = [];
  page.state.doc.descendants((node) => {
    if (node.type.name !== 'jsxComponent') return true;
    const props = node.attrs.props as Record<string, unknown>;
    if (typeof props.src === 'string') sources.push(props.src);
    return true;
  });
  return sources;
}

test('a linked upload that fails after its editor closed still says why, and its link stays', async () => {
  const refusal = UPLOAD_REFUSAL_CASES.find((candidate) => candidate.name === 'rate');
  if (refusal === undefined) throw new Error('expected a refusal answered at a part');
  const partAnswer = Promise.withResolvers<void>();
  const partSent = Promise.withResolvers<void>();
  const cloud = lifecycleCloud();
  const queue = createCloudUploadQueue({
    client: testUploadClient(async (input, init) => {
      if (init.method !== 'PUT') return cloud.fetch(input, init);
      partSent.resolve();
      await partAnswer.promise;
      return refusalResponse(refusal);
    }),
    sleep: async () => undefined,
  });
  __resetCloudUploadQueueForTests(queue);
  const page = mountPage();
  editor = page;

  const finished = uploadAndInsert(
    new File([assetBytes('png')], refusal.fileName, { type: 'image/png' }),
    page,
    page.state.selection.from,
  );
  await partSent.promise;
  expect(imageSources(page)).toEqual([`/docs/${refusal.fileName}`]);

  page.destroy();
  partAnswer.resolve();
  await act(() => finished);

  const notices = shownNotices();
  expect(notices).toHaveLength(1);
  const [failure] = notices;
  expect(failure?.type).toBe('error');
  if (!failure?.title) throw new Error('expected an upload failure');
  expectRefusalShown(refusal, {
    title: failure.title,
    description: failure.description ?? undefined,
  });
  const notice = screen.getByRole('dialog', { name: failure.title });
  await act(() => dynamicActivate('fr'));
  expect(notice).toHaveAccessibleDescription(
    'Patientez un instant, puis ajoutez à nouveau le fichier.',
  );
  expect(imageSources(page)).toEqual([`/docs/${refusal.fileName}`]);
});

test('the limit and next step on an open editor’s upload refusal follow the language', async () => {
  const refusal = UPLOAD_REFUSAL_CASES.find((candidate) => candidate.name === 'too large');
  if (!refusal) throw new Error('expected a size refusal');
  __resetCloudUploadQueueForTests(
    createCloudUploadQueue({
      client: testUploadClient(async () => refusalResponse(refusal)),
    }),
  );
  const page = mountPage();
  editor = page;
  await act(() =>
    uploadAndInsert(
      new File([assetBytes('png')], 'clip.mov', { type: 'image/png' }),
      page,
      page.state.selection.from,
    ),
  );
  const notice = screen.getByRole('dialog', {
    name: 'clip.mov is larger than the 5 GiB upload limit.',
  });
  await act(() => dynamicActivate('fr'));
  expect(notice).toHaveAccessibleName("clip.mov dépasse la limite d'envoi de 5 Gio.");
  expect(notice).toHaveAccessibleDescription(
    'Choisissez un fichier plus petit, ou réduisez celui-ci et ajoutez-le à nouveau.',
  );
});
