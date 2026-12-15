import { ALLOWED_IMAGE_MIME_TYPES } from '@inkeep/openknowledge-core/constants/upload';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { cleanup } from '@testing-library/react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { bindBrowserBrainPrincipal, setBrowserBrainId } from '@/lib/brain-capabilities';
import {
  brainAnswerFor,
  brainPrincipalOverStorageLimit,
} from '@/lib/brain-role-principal.test-helper';
import {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} from '@/lib/file-ops-capability-store';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import { documentIndexOf } from '../document-index';
import {
  assetBytes,
  installTestCloudUploadQueue,
  lifecycleCloud,
  uploadRefusal,
} from '../image-upload/cloud-lifecycle.test-helper.ts';
import { __resetCloudUploadQueueForTests } from '../image-upload/cloud-upload-queue.ts';
import { __resetPageListCacheForTests, setPageListCache } from '../page-list-cache';
import type { JsxComponentDescriptor } from '../registry/types.ts';

const pageList = pageListDouble({ assetPaths: new Set() });
vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return { ...actual, usePageList: () => pageList, useOptionalPageList: () => pageList };
});

const { PropPanel } = await import('./PropPanel');

const OUT_OF_ASSET_STORAGE = {
  type: 'error',
  title: 'This workspace is out of storage',
  description:
    "New assets can't be uploaded until there's room for them. Delete assets you no longer need, or upgrade the workspace plan.",
};

function expectOneLastingNotice(shown: { mock: { calls: unknown[][] } }) {
  expect(shown.mock.calls).toEqual([
    [expect.objectContaining({ lifetime: { kind: 'until-closed' } })],
  ]);
}

const descriptor: JsxComponentDescriptor = {
  name: 'Picture',
  surface: 'canonical',
  displayName: 'Picture',
  hasChildren: false,
  props: [
    {
      name: 'src',
      type: 'string',
      required: true,
      defaultValue: '',
      accept: ALLOWED_IMAGE_MIME_TYPES,
    },
  ],
  serialize: () => ({ type: 'paragraph', children: [] }),
  Component: () => null,
  reactNodePropNames: new Set(),
};

function listOpenNote() {
  __resetPageListCacheForTests();
  setPageListCache({
    pages: new Set(['docs/note']),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    documentIndex: documentIndexOf(
      new Map([['docs/note', storedDocumentPath('docs/note.md')]]),
      true,
    ),
  });
}

beforeEach(() => {
  setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload: true }, true);
  listOpenNote();
});

afterEach(() => {
  cleanup();
  toast.clearAll();
  __resetFileOpsCapabilityStoreForTests();
  __resetPageListCacheForTests();
  setBrowserBrainId(null);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('Upload from computer, while the workspace is out of storage for assets, says so and opens no file picker', async () => {
  renderWithI18n(<BaseToaster />);
  const shown = vi.spyOn(toast, 'show');
  const brainId = '12345678-1234-4234-8234-123456789012';
  window.history.replaceState(null, '', `/projects/${brainId}#/docs/note.md`);
  onTestFinished(() => window.history.replaceState(null, '', '/'));
  const principal = brainPrincipalOverStorageLimit('editor', 'assetStorage');
  const reread = vi.fn(async (_input: RequestInfo | URL) =>
    Response.json(brainAnswerFor(brainId, principal)),
  );
  vi.stubGlobal('fetch', reread);
  setBrowserBrainId(brainId);
  bindBrowserBrainPrincipal(principal);
  const { container } = renderWithI18n(
    <PropPanel descriptor={descriptor} values={{}} onChange={() => {}} />,
  );
  const input = container.querySelector('[data-prop-upload-input]');
  const trigger = container.querySelector('[data-prop-upload-trigger]');
  if (!(input instanceof HTMLInputElement) || !(trigger instanceof HTMLElement))
    throw new Error('the prop upload control did not render');
  let pickerOpenings = 0;
  input.addEventListener('click', (event) => {
    pickerOpenings++;
    event.preventDefault();
  });

  await userEvent.click(trigger);
  await vi.waitFor(() => expect(reread).toHaveBeenCalledOnce());

  expect(pickerOpenings).toBe(0);
  await vi.waitFor(() => expect(shownNotices()).toEqual([OUT_OF_ASSET_STORAGE]));
  expectOneLastingNotice(shown);
});

test('Upload from computer, refused by the cloud for storage after the picker opened, shows the out-of-storage notice', async () => {
  renderWithI18n(<BaseToaster />);
  const shown = vi.spyOn(toast, 'show');
  window.history.replaceState(
    null,
    '',
    '/projects/12345678-1234-4234-8234-123456789012#/docs/note.md',
  );
  onTestFinished(() => {
    __resetCloudUploadQueueForTests();
    window.history.replaceState(null, '', '/');
  });
  installTestCloudUploadQueue();
  listOpenNote();
  const cloud = lifecycleCloud({
    refuseCreate: () =>
      uploadRefusal('urn:openknowledge:error:storage-limit-reached', {
        reason: 'storage_limit_reached',
      }),
  });
  vi.stubGlobal('fetch', cloud.fetch);
  const { container } = renderWithI18n(
    <PropPanel descriptor={descriptor} values={{}} onChange={() => {}} />,
  );
  const input = container.querySelector('[data-prop-upload-input]');
  if (!(input instanceof HTMLInputElement))
    throw new Error('the prop upload control did not render');

  await userEvent.upload(input, new File([assetBytes('png')], 'photo.png', { type: 'image/png' }));

  await vi.waitFor(() => expect(shownNotices()).toEqual([OUT_OF_ASSET_STORAGE]));
  expectOneLastingNotice(shown);
});
