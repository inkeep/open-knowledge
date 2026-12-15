import { CLOUD_ASSET_LINK_WAIT_MS } from '@inkeep/openknowledge-core/desktop-bridge';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import { i18n } from '@lingui/core';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { documentIndexOf } from '@/editor/document-index';
import { assetBytes } from '@/editor/image-upload/cloud-lifecycle.test-helper';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import {
  type DesktopCloudHost,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper';
import {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} from '@/lib/file-ops-capability-store';
import { PageCoverWidget } from './PageHeaderWidgets';

i18n.load('en', {});
i18n.activate('en');

const LOCAL = 'docs/image.png';
const RESERVED = 'docs/pasted-20261005-120000.png';

let host: DesktopCloudHost;
let commits: string[];
let setCoverElsewhere: (value: string) => void = () => undefined;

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

function pickCover(): void {
  const input = document.querySelector('input[type="file"]');
  if (!(input instanceof HTMLInputElement)) throw new Error('cover file input not rendered');
  fireEvent.change(input, {
    target: { files: [new File([assetBytes('png')], 'image.png', { type: 'image/png' })] },
  });
}

async function untilWaitingForCreated(): Promise<void> {
  for (let turn = 0; turn < 50 && host.statusListenerCount() === 0; turn++) {
    await Promise.resolve();
  }
  expect(host.statusListenerCount()).toBe(1);
}

function created(reservedPath: string): void {
  host.emit({ kind: 'created', relPath: LOCAL, reservedPath, uploadId: 'u1', deduped: false });
}

function coverInput(): HTMLInputElement {
  return screen.getByTestId('page-cover-widget') as HTMLInputElement;
}

beforeEach(() => {
  commits = [];
  window.history.replaceState(null, '', '/#/docs/note.md');
  __resetFileOpsCapabilityStoreForTests();
  setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload: true }, true);
  host = installDesktopCloudHost({ bound: true });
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
  window.history.replaceState(null, '', '/');
});

test('a cover set while the daemon creates the upload in time commits the reserved path only', async () => {
  render(<CoverRow />);
  pickCover();
  await untilWaitingForCreated();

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
    render(<CoverRow />);
    pickCover();
    await untilWaitingForCreated();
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
    act(() => setCoverElsewhere('https://example.com/other.png'));

    await act(async () => created(RESERVED));

    expect(commits).toEqual([`/${LOCAL}`]);
    expect(coverInput().value).toBe('https://example.com/other.png');
  });

  test('is no longer followed once the property row is gone', async () => {
    await setAtTheBudget();
    cleanup();

    await act(async () => created(RESERVED));

    expect(commits).toEqual([`/${LOCAL}`]);
  });
});
