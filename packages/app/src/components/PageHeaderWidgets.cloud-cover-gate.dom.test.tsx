import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { i18n } from '@lingui/core';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Activity } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { documentIndexOf } from '@/editor/document-index';
import {
  assetBytes,
  installOfflineCloudUploadQueue,
  installTestCloudUploadQueue,
  lifecycleCloud,
  TEST_UPLOADS,
} from '@/editor/image-upload/cloud-lifecycle.test-helper';
import { __resetCloudUploadQueueForTests } from '@/editor/image-upload/cloud-upload-queue';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} from '@/lib/file-ops-capability-store';
import { PageCoverWidget } from './PageHeaderWidgets';

i18n.load('en', {});
i18n.activate('en');

const CLOUD_BRAIN_PATHNAME = '/acme/knowledge-base';
const LOCAL_PATHNAME = '/';
const OPEN_DOC_HASH = '#/notes.md';

const fetchUrls: string[] = [];

function makeFetchMock() {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    fetchUrls.push(url);
    return new Response(
      JSON.stringify({ ok: true, src: 'cover.png', path: 'assets/cover.png', deduped: false }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  });
}

function openNotesPageAt(pathname: string): void {
  window.history.replaceState(null, '', `${pathname}${OPEN_DOC_HASH}`);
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
  render(<PageCoverWidget keyName="cover" value="" onCommit={onCommit} />);
  return onCommit;
}

function coverFileInput(): HTMLInputElement {
  const input = document.querySelector('input[type="file"]');
  if (!(input instanceof HTMLInputElement)) throw new Error('cover file input not rendered');
  return input;
}

function pickCoverFile() {
  fireEvent.change(coverFileInput(), {
    target: { files: [new File([assetBytes('png')], 'cover.png', { type: 'image/png' })] },
  });
}

const COVER_UPLOAD_REFUSED = "Cover images can't be uploaded on this server.";

function offerUpload(upload: boolean) {
  __resetFileOpsCapabilityStoreForTests();
  setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload }, true);
}

describe('PageCoverWidget uploads a cover on a cloud project host', () => {
  beforeEach(() => {
    fetchUrls.length = 0;
    globalThis.fetch = makeFetchMock() as unknown as typeof fetch;
  });

  afterEach(() => {
    cleanup();
    __resetCloudUploadQueueForTests();
    __resetPageListCacheForTests();
    window.history.replaceState(null, '', LOCAL_PATHNAME);
  });

  test('a cloud project uploads the cover through the upload lifecycle and commits the reserved path', async () => {
    const cloud = lifecycleCloud({ folder: 'assets' });
    globalThis.fetch = cloud.fetch;
    installTestCloudUploadQueue();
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

  test('a cloud project opens the file picker from the same button', async () => {
    renderCoverWidgetAt(CLOUD_BRAIN_PATHNAME);
    const opened = vi.spyOn(coverFileInput(), 'click');
    fireEvent.click(screen.getByTestId('page-cover-upload'));
    expect(opened).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('a local host opens the file picker from the same button', async () => {
    renderCoverWidgetAt(LOCAL_PATHNAME);
    const opened = vi.spyOn(coverFileInput(), 'click');
    fireEvent.click(screen.getByTestId('page-cover-upload'));
    expect(opened).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('a local host uploads the same file and commits the returned path', async () => {
    const cloud = lifecycleCloud({ folder: 'assets' });
    globalThis.fetch = cloud.fetch;
    installTestCloudUploadQueue();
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
  afterEach(() => {
    cleanup();
    __resetCloudUploadQueueForTests();
    __resetPageListCacheForTests();
    window.history.replaceState(null, '', LOCAL_PATHNAME);
  });

  test('a cover still waiting when its page is switched away is committed once the tab is back online', async () => {
    openNotesPageAt(CLOUD_BRAIN_PATHNAME);
    const cloud = lifecycleCloud({ folder: 'assets' });
    const offline = installOfflineCloudUploadQueue(cloud.fetch);
    const onCommit = vi.fn();
    const view = (mode: 'visible' | 'hidden') => (
      <Activity mode={mode}>
        <PageCoverWidget keyName="cover" value="" onCommit={onCommit} />
      </Activity>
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
    fetchUrls.length = 0;
    globalThis.fetch = makeFetchMock() as unknown as typeof fetch;
    offerUpload(false);
  });

  afterEach(() => {
    cleanup();
    offerUpload(true);
    __resetPageListCacheForTests();
    window.history.replaceState(null, '', LOCAL_PATHNAME);
  });

  test('the upload button leaves the file picker closed and says why', () => {
    renderCoverWidgetAt(CLOUD_BRAIN_PATHNAME);
    const opened = vi.spyOn(coverFileInput(), 'click');

    fireEvent.click(screen.getByTestId('page-cover-upload'));

    expect(opened).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toBe(COVER_UPLOAD_REFUSED);
  });

  test('a file selected anyway is neither uploaded nor committed', async () => {
    const onCommit = renderCoverWidgetAt(CLOUD_BRAIN_PATHNAME);

    pickCoverFile();

    expect((await screen.findByRole('alert')).textContent).toBe(COVER_UPLOAD_REFUSED);
    expect(fetchUrls).toEqual([]);
    expect(onCommit).not.toHaveBeenCalled();
  });
});
