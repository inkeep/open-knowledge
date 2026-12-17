import { CLOUD_ASSET_LINK_WAIT_MS } from '@inkeep/openknowledge-core/desktop-bridge';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { act, cleanup, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { documentIndexOf } from '@/editor/document-index';
import { assetBytes } from '@/editor/image-upload/cloud-lifecycle.test-helper';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import {
  answerAsAnEmptyCloudBrain,
  type DesktopCloudHost,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} from '@/lib/file-ops-capability-store';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { PageCoverWidget } from './PageHeaderWidgets';

const LOCAL = 'docs/image.png';
const RESERVED = 'docs/pasted-20261005-120000.png';
const PIXEL_PNG =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

let host: DesktopCloudHost;
let commits: string[];
let setCoverElsewhere: (value: string) => void = () => undefined;
let previousUrl: string;

function CoverRow() {
  const [value, setValue] = useState('');
  setCoverElsewhere = setValue;
  return (
    <PageCoverWidget
      keyName="cover"
      value={value}
      onCommit={(next) => {
        commits.push(next);
        setValue(next);
      }}
    />
  );
}

async function pickCover(): Promise<void> {
  const input = document.querySelector('input[type="file"]');
  expect.assert(input instanceof HTMLInputElement);
  const picked = new DataTransfer();
  picked.items.add(new File([assetBytes('png')], 'image.png', { type: 'image/png' }));
  await act(async () => {
    input.files = picked.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  expect(host.writes.map(({ file }) => file.name)).toEqual(['image.png']);
  expect(host.statusListenerCount()).toBe(1);
}

function created(reservedPath: string): void {
  host.emit({
    kind: 'created',
    relPath: LOCAL,
    root: 'folder',
    reservedPath,
    uploadId: 'u1',
    deduped: false,
  });
}

function coverInput(): HTMLInputElement {
  const input = screen.getByTestId('page-cover-widget');
  expect.assert(input instanceof HTMLInputElement);
  return input;
}

beforeEach(() => {
  commits = [];
  previousUrl = window.location.href;
  window.history.replaceState(window.history.state, '', '#/docs/note.md');
  __resetFileOpsCapabilityStoreForTests();
  setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload: true });
  host = installDesktopCloudHost({
    bound: true,
    endpoint: answerAsAnEmptyCloudBrain(createLocalEndpointStandIn(), () => PIXEL_PNG),
  });
  host.answer({ ok: true, path: LOCAL, deduped: false });
  setPageListCache({
    pages: new Set(['docs/note']),
    folderPaths: new Set(),
    pagesBySlug: new Map(),
    documentIndex: documentIndexOf(
      new Map([['docs/note', storedDocumentPath('docs/note.md')]]),
      true,
    ),
  });
});

afterEach(() => {
  cleanup();
  host.uninstall();
  __resetFileOpsCapabilityStoreForTests();
  __resetPageListCacheForTests();
  window.history.replaceState(window.history.state, '', previousUrl);
});

test('a cover set while the daemon creates the upload in time commits the reserved path only', async () => {
  renderWithI18n(<CoverRow />);
  await pickCover();

  await act(async () => created(RESERVED));

  expect(commits).toEqual([`/${RESERVED}`]);
  expect(coverInput().value).toBe(`/${RESERVED}`);
});

describe('a cover set before the daemon created the upload', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function setAtTheBudget(): Promise<void> {
    renderWithI18n(<CoverRow />);
    await pickCover();
    expect(commits).toEqual([]);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS);
    });
    expect(commits).toEqual([`/${LOCAL}`]);
  }

  test('is updated to the reserved path when the daemon creates it later', async () => {
    await setAtTheBudget();

    await act(async () => created(RESERVED));

    expect(commits).toEqual([`/${LOCAL}`, `/${RESERVED}`]);
    expect(coverInput().value).toBe(`/${RESERVED}`);
  });

  test('is left alone when the cover was changed meanwhile', async () => {
    await setAtTheBudget();
    const otherCover = new URL('/app-icon-192.png', window.location.origin).href;
    act(() => setCoverElsewhere(otherCover));

    await act(async () => created(RESERVED));

    expect(commits).toEqual([`/${LOCAL}`]);
    expect(coverInput().value).toBe(otherCover);
  });

  test('is no longer followed once the property row is gone', async () => {
    await setAtTheBudget();
    cleanup();

    await act(async () => created(RESERVED));

    expect(commits).toEqual([`/${LOCAL}`]);
  });
});
