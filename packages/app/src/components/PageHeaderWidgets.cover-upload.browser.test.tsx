import { assetNameShapeRefusalOf } from '@inkeep/openknowledge-core/asset-naming';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { cleanup, screen } from '@testing-library/react';
import { Editor } from '@tiptap/core';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { BaseToaster } from '@/components/ui/base-toast';
import { shownNotices } from '@/components/ui/base-toast.test-helper';
import { registerEditor, unregisterEditor } from '@/editor/active-editor';
import { documentIndexOf } from '@/editor/document-index';
import { sharedExtensions } from '@/editor/extensions/shared';
import {
  assetBytes,
  installOfflineCloudUploadQueue,
  installTestCloudUploadQueue,
  lifecycleCloud,
  uploadRefusal,
} from '@/editor/image-upload/cloud-lifecycle.test-helper';
import {
  __resetCloudUploadQueueForTests,
  cloudUploadQueue,
  hasPendingCloudUploads,
} from '@/editor/image-upload/cloud-upload-queue';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import {
  bindBrowserBrainPrincipal,
  setBrowserBrainEntryAccess,
  setBrowserBrainId,
} from '@/lib/brain-capabilities';
import { brainPrincipalOverStorageLimit } from '@/lib/brain-role-principal.test-helper';
import {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} from '@/lib/file-ops-capability-store';
import { toast } from '@/lib/toast';
import { publishListedDocuments } from '@/test-utils/listed-documents.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { PageCoverWidget } from './PageHeaderWidgets';

const BRAIN_PATH = '/projects/12345678-1234-4234-8234-123456789012';

let previousUrl = '';
let page: Editor;

beforeEach(() => {
  previousUrl = window.location.href;
  window.history.replaceState(null, '', `${BRAIN_PATH}#/docs/note.md`);
  setPageListCache({
    pages: new Set(['docs/note']),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    documentIndex: documentIndexOf(
      new Map([['docs/note', storedDocumentPath('docs/note.md')]]),
      true,
    ),
  });
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
  setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload: true }, true);
  page = new Editor({ element: document.createElement('div'), extensions: sharedExtensions });
  registerEditor('docs/note', page);
});

afterEach(async () => {
  cleanup();
  unregisterEditor('docs/note', page);
  const cancelledOnLeave = hasPendingCloudUploads() ? vi.spyOn(toast, 'show') : undefined;
  if (!page.isDestroyed) page.destroy();
  try {
    if (cancelledOnLeave !== undefined)
      await vi.waitFor(() =>
        expect(cancelledOnLeave).toHaveBeenCalledWith(expect.objectContaining({ tone: 'warning' })),
      );
  } finally {
    toast.clearAll();
    __resetCloudUploadQueueForTests();
    __resetFileOpsCapabilityStoreForTests();
    __resetPageListCacheForTests();
    window.history.replaceState(null, '', previousUrl);
    setBrowserBrainEntryAccess(null);
    setBrowserBrainId(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});

function renderOfflineCover() {
  const cloud = lifecycleCloud({ folder: 'docs' });
  const { goOnline } = installOfflineCloudUploadQueue(cloud.fetch);
  const onCommit = vi.fn();
  const { container } = renderWithI18n(
    <PageCoverWidget keyName="cover" value="" onCommit={onCommit} />,
  );
  const input = container.querySelector('input[type="file"]');
  if (!(input instanceof HTMLInputElement)) throw new Error('the cover file input did not render');
  return { input, onCommit, routes: cloud.routes, goOnline };
}

function pick(input: HTMLInputElement, fileName = 'cover.png') {
  const picked = new DataTransfer();
  picked.items.add(new File([assetBytes('png')], fileName, { type: 'image/png' }));
  input.files = picked.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

const jobPhases = () => [...cloudUploadQueue().jobs().values()].map((job) => job.phase.kind);

async function untilWaiting() {
  await expect.poll(jobPhases).toEqual(['waiting']);
  await expect
    .poll(() => screen.queryByTestId('page-cover-waiting')?.textContent)
    .toBe('Waiting to upload');
}

test('while a cover upload waits for a connection, neither the upload button nor the cover preview starts another', async () => {
  const { input } = renderOfflineCover();
  let pickerOpenings = 0;
  input.addEventListener('click', (event) => {
    pickerOpenings++;
    event.preventDefault();
  });
  pick(input);
  await untilWaiting();

  for (const control of [
    screen.getByRole('button', { name: 'Uploading cover' }),
    screen.getByRole('button', { name: 'Replace cover' }),
  ]) {
    expect(control.getAttribute('aria-disabled')).toBe('true');
    await userEvent.click(control, { force: true });
  }
  expect(pickerOpenings).toBe(0);
  expect(jobPhases()).toEqual(['waiting']);
});

test.each(['Upload cover', 'Replace cover'])(
  'the %s control keeps keyboard focus while the upload it started waits',
  async (name) => {
    const { input } = renderOfflineCover();
    const control = screen.getByRole('button', { name });
    control.focus();
    expect(document.activeElement).toBe(control);

    pick(input);
    await untilWaiting();

    expect(document.activeElement).toBe(control);
  },
);

test('the cover announces waiting for a connection through a status region that is there before it starts', async () => {
  const { input } = renderOfflineCover();
  const status = document.querySelector('[data-page-cover-status]');
  if (!(status instanceof HTMLElement)) throw new Error('the cover status region is not mounted');
  expect(status.getAttribute('role')).toBe('status');
  expect(status.textContent).toBe('');

  pick(input);
  await untilWaiting();

  expect(status.isConnected).toBe(true);
  expect(status.textContent).toBe('Waiting to upload');
  expect(screen.getByRole('status')).toBe(status);
});

test('a picked cover says Waiting to upload, sends nothing, and is committed once the tab is back online', async () => {
  const { input, onCommit, routes, goOnline } = renderOfflineCover();
  pick(input);
  await untilWaiting();

  const status = screen.getByRole('status');
  expect(status).toBeVisible();
  expect(status.textContent).toBe('Waiting to upload');
  expect(
    screen.queryByRole('button', {
      name: /try again|retry|reveal|show in folder|open containing folder/i,
    }),
  ).toBeNull();
  expect(routes).toEqual([]);

  goOnline();

  await expect.poll(() => onCommit.mock.calls).toEqual([['/docs/cover.png']]);
  await expect.poll(() => screen.queryByTestId('page-cover-waiting')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
});

test('the cover upload button, while the workspace is out of storage for assets, says so and opens no file picker', async () => {
  renderWithI18n(<BaseToaster />);
  const principal = brainPrincipalOverStorageLimit('editor', 'assetStorage');
  const reread = vi.fn(async (_input: RequestInfo | URL) => Response.json(principal));
  vi.stubGlobal('fetch', reread);
  setBrowserBrainId('12345678-1234-4234-8234-123456789012');
  bindBrowserBrainPrincipal(principal);
  const { container } = renderWithI18n(
    <PageCoverWidget keyName="cover" value="" onCommit={vi.fn()} />,
  );
  const input = container.querySelector('input[type="file"]');
  if (!(input instanceof HTMLInputElement)) throw new Error('the cover file input did not render');
  let pickerOpenings = 0;
  input.addEventListener('click', (event) => {
    pickerOpenings++;
    event.preventDefault();
  });

  await userEvent.click(screen.getByRole('button', { name: 'Upload cover' }));
  await vi.waitFor(() => expect(reread).toHaveBeenCalledOnce());

  expect(pickerOpenings).toBe(0);
  await vi.waitFor(() =>
    expect(shownNotices().map(({ type, title }) => ({ type, title }))).toEqual([
      { type: 'error', title: 'This workspace is out of storage' },
    ]),
  );
});

test('a cover refusal shows where the filename with a trailing space ends', async () => {
  window.history.replaceState(null, '', '/#/docs/note.md');
  const fileName = 'cover.png ';
  expect(assetNameShapeRefusalOf(fileName, 'posix')).toBe('trailing-space');
  const cloud = lifecycleCloud({
    refuseCreate: () =>
      uploadRefusal('urn:openknowledge:error:asset-name-refused', {
        nameReason: 'trailing_space',
      }),
  });
  vi.stubGlobal('fetch', cloud.fetch);
  installTestCloudUploadQueue();
  publishListedDocuments({ 'docs/note': 'docs/note.md' });
  const { container } = renderWithI18n(
    <PageCoverWidget keyName="cover" value="" onCommit={vi.fn()} />,
  );
  const input = container.querySelector('input[type="file"]');
  if (!(input instanceof HTMLInputElement)) throw new Error('the cover file input did not render');
  pick(input, fileName);
  const alert = await screen.findByRole('alert');
  expect(alert.innerText).toBe(
    '“cover.png ” ends in a space, which a file name cannot. Rename the file and add it again.',
  );
  expect(cloud.createBodies[0]?.target).toMatchObject({ kind: 'new', name: fileName });
});
