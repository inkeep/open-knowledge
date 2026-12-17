import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { I18nProvider } from '@lingui/react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Activity } from 'react';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import { page } from 'vitest/browser';
import { documentIndexOf } from '@/editor/document-index';
import {
  assetBytes,
  installOfflineCloudUploadQueue,
  installTestCloudUploadQueue,
  lifecycleCloud,
  TEST_UPLOADS,
} from '@/editor/image-upload/cloud-lifecycle.test-helper';
import {
  __resetCloudUploadQueueForTests,
  type CloudUploadQueue,
} from '@/editor/image-upload/cloud-upload-queue';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { setBrowserBrainEntryAccess, setBrowserBrainId } from '@/lib/brain-capabilities';
import {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} from '@/lib/file-ops-capability-store';
import { i18n } from '@/lib/i18n';
import { PageCoverWidget } from './PageHeaderWidgets';

const CLOUD_BRAIN_PATHNAME = '/acme/knowledge-base';
const LOCAL_PATHNAME = '/';
const OPEN_DOC_HASH = '#/notes.md';

let uploadQueue: CloudUploadQueue | undefined;

beforeEach(({ onTestFinished }) => {
  const url = window.location.href;
  const state = window.history.state;
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    throw new Error('Unexpected fetch from the cover widget');
  });
  const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);

  onTestFinished(() => {
    cleanup();
    uploadQueue?.stopAll();
    uploadQueue = undefined;
    __resetCloudUploadQueueForTests();
    __resetPageListCacheForTests();
    __resetFileOpsCapabilityStoreForTests();
    setBrowserBrainId(null);
    window.history.replaceState(state, '', url);
    fetch.mockRestore();
    online.mockRestore();
  });
});

function openNotesPageAt(pathname: string): void {
  window.history.replaceState(null, '', `${pathname}${OPEN_DOC_HASH}`);
  if (pathname === CLOUD_BRAIN_PATHNAME) {
    setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
  }
  setPageListCache({
    pages: new Set(['notes.md']),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    documentIndex: documentIndexOf(new Map([['notes.md', storedDocumentPath('notes.md')]]), true),
  });
}

function renderCoverWidgetAt(pathname: string) {
  openNotesPageAt(pathname);
  const onCommit = vi.fn();
  render(
    <I18nProvider i18n={i18n}>
      <PageCoverWidget keyName="cover" value="" onCommit={onCommit} />
    </I18nProvider>,
  );
  return onCommit;
}

function coverFileInput(): HTMLInputElement {
  const input = document.querySelector('input[type="file"]');
  if (!(input instanceof HTMLInputElement)) throw new Error('cover file input not rendered');
  return input;
}

function pickCoverFile() {
  const input = coverFileInput();
  const data = new DataTransfer();
  data.items.add(new File([assetBytes('png')], 'cover.png', { type: 'image/png' }));
  input.files = data.files;
  fireEvent.change(input);
}

const COVER_UPLOAD_REFUSED = "Cover images can't be uploaded on this server.";

describe('PageCoverWidget uploads a cover on a cloud project host', () => {
  test('a cloud project uploads the cover through the upload lifecycle and commits the reserved path', async () => {
    const cloud = lifecycleCloud({ folder: 'assets' });
    vi.mocked(globalThis.fetch).mockImplementation(cloud.fetch);
    uploadQueue = installTestCloudUploadQueue();
    const onCommit = renderCoverWidgetAt(CLOUD_BRAIN_PATHNAME);
    pickCoverFile();
    await waitFor(() => expect(onCommit).toHaveBeenCalledWith('/assets/cover.png'));
    expect(cloud.routes).toEqual([
      `POST ${TEST_UPLOADS}`,
      `PUT ${TEST_UPLOADS}/u1/parts/1`,
      `POST ${TEST_UPLOADS}/u1/complete`,
    ]);
    expect(cloud.createBodies[0]).toMatchObject({
      target: { kind: 'new', name: 'cover.png', parentDocumentPath: 'notes.md' },
    });
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('a cloud project opens the file picker from the same button', async ({ onTestFinished }) => {
    renderCoverWidgetAt(CLOUD_BRAIN_PATHNAME);
    const opened = vi.spyOn(coverFileInput(), 'click');
    onTestFinished(() => {
      opened.mockRestore();
    });
    await page.getByRole('button', { name: 'Upload cover' }).click();
    expect(opened).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('a local host opens the file picker from the same button', async ({ onTestFinished }) => {
    renderCoverWidgetAt(LOCAL_PATHNAME);
    const opened = vi.spyOn(coverFileInput(), 'click');
    onTestFinished(() => {
      opened.mockRestore();
    });
    await page.getByRole('button', { name: 'Upload cover' }).click();
    expect(opened).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('a local host uploads the same file and commits the returned path', async () => {
    const cloud = lifecycleCloud({ folder: 'assets' });
    vi.mocked(globalThis.fetch).mockImplementation(cloud.fetch);
    uploadQueue = installTestCloudUploadQueue();
    const onCommit = renderCoverWidgetAt(LOCAL_PATHNAME);
    pickCoverFile();
    await waitFor(() => expect(onCommit).toHaveBeenCalledWith('/assets/cover.png'));
    expect(cloud.routes).toEqual([
      `POST ${TEST_UPLOADS}`,
      `PUT ${TEST_UPLOADS}/u1/parts/1`,
      `POST ${TEST_UPLOADS}/u1/complete`,
    ]);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('PageCoverWidget in a Web tab that went offline', () => {
  test('a cover still waiting when its page is switched away is committed once the tab is back online', async () => {
    openNotesPageAt(CLOUD_BRAIN_PATHNAME);
    const cloud = lifecycleCloud({ folder: 'assets' });
    const offline = installOfflineCloudUploadQueue(cloud.fetch);
    uploadQueue = offline.queue;
    const onCommit = vi.fn();
    const view = (mode: 'visible' | 'hidden') => (
      <I18nProvider i18n={i18n}>
        <Activity mode={mode}>
          <PageCoverWidget keyName="cover" value="" onCommit={onCommit} />
        </Activity>
      </I18nProvider>
    );
    const { rerender } = render(view('visible'));
    pickCoverFile();
    await screen.findByTestId('page-cover-waiting');

    rerender(view('hidden'));
    act(() => offline.goOnline());

    await waitFor(() => expect(onCommit).toHaveBeenCalledWith('/assets/cover.png'));
    rerender(view('visible'));
    expect(screen.queryByTestId('page-cover-waiting')).toBeNull();
  });
});

describe('PageCoverWidget refuses a cover upload the server withholds', () => {
  beforeEach(() => {
    setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload: false });
  });

  test('the upload button leaves the file picker closed and says why', async ({
    onTestFinished,
  }) => {
    renderCoverWidgetAt(CLOUD_BRAIN_PATHNAME);
    const opened = vi.spyOn(coverFileInput(), 'click');
    onTestFinished(() => {
      opened.mockRestore();
    });

    await page.getByRole('button', { name: 'Upload cover' }).click();

    expect(opened).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe(COVER_UPLOAD_REFUSED);
  });

  test('a file selected anyway is neither uploaded nor committed', async () => {
    const onCommit = renderCoverWidgetAt(CLOUD_BRAIN_PATHNAME);

    pickCoverFile();

    expect((await screen.findByRole('alert')).textContent).toBe(COVER_UPLOAD_REFUSED);
    expect(globalThis.fetch).not.toHaveBeenCalled();
    expect(onCommit).not.toHaveBeenCalled();
  });
});
