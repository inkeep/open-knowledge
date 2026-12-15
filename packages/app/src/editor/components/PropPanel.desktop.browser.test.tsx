import type { PropDef } from '@inkeep/openknowledge-core';
import { ALLOWED_IMAGE_MIME_TYPES } from '@inkeep/openknowledge-core/constants/upload';
import { CLOUD_ASSET_LINK_WAIT_MS } from '@inkeep/openknowledge-core/desktop-bridge';
import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  loneFileDigest,
  parseCloudBrainId,
  parseCloudServer,
} from '@inkeep/openknowledge-core/names';
import { act, fireEvent } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { PageCoverWidget } from '@/components/PageHeaderWidgets';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { documentIndexOf } from '@/editor/document-index';
import { assetBytes } from '@/editor/image-upload/cloud-lifecycle.test-helper.ts';
import { __resetPageListCacheForTests, setPageListCache } from '@/editor/page-list-cache';
import { enterBrain, enterLoneFile, switchBrainScope } from '@/lib/brain-scope';
import {
  DESKTOP_CLOUD_BRAIN_ID,
  type DesktopCloudHost,
  installDesktopCloudHost,
} from '@/lib/desktop-cloud-host.test-helper.ts';
import {
  __resetFileOpsCapabilityStoreForTests,
  DISK_FILE_OPS_CAPABILITIES,
  setFileOpsCapabilities,
} from '@/lib/file-ops-capability-store.ts';
import { SingleFileModeProvider } from '@/lib/single-file-mode';
import { toast } from '@/lib/toast';
import { renderWithI18n } from '../../../tests/foundation/render-with-i18n.test-helper';
import type { JsxComponentDescriptor } from '../registry/types.ts';

const pageList = pageListDouble({ assetPaths: new Set() });
vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return { ...actual, usePageList: () => pageList, useOptionalPageList: () => pageList };
});

const { PropPanel } = await import('./PropPanel');

const LONE_FILE_PATH = '/Users/someone/Desktop/notes.md';
const LONE_FILE_DIGEST = await loneFileDigest(LONE_FILE_PATH);

function makeDescriptor(props: PropDef[]): JsxComponentDescriptor {
  return {
    name: 'TestDescriptor',
    surface: 'canonical',
    displayName: 'TestDescriptor',
    hasChildren: false,
    props,
    serialize: () => ({ type: 'paragraph', children: [] }),
    Component: () => null,
    reactNodePropNames: new Set(),
  };
}

function pickFile(input: Element | null, file: File): void {
  if (!(input instanceof HTMLInputElement)) throw new Error('Upload picker absent');
  const transfer = new DataTransfer();
  transfer.items.add(file);
  input.files = transfer.files;
  fireEvent.change(input);
}

afterEach(() => {
  switchBrainScope({ brainPath: null });
  Reflect.deleteProperty(window, 'okDesktop');
  vi.restoreAllMocks();
});

test.each(['cover', 'property'] as const)(
  'the %s picker of a desktop lone-file window says to open the folder and uploads nothing',
  async (surface) => {
    const fetch = vi.spyOn(globalThis, 'fetch');
    const error = vi.spyOn(toast, 'show');
    const onChange = vi.fn();
    Object.defineProperty(window, 'okDesktop', {
      configurable: true,
      writable: true,
      value: { windowKind: 'lone-file' },
    });
    enterLoneFile(
      {
        origin: 'http://127.0.0.1:4310',
        documentName: 'notes',
        fileName: 'notes.md',
        path: LONE_FILE_PATH,
      },
      LONE_FILE_DIGEST,
    );
    const view = renderWithI18n(
      <SingleFileModeProvider>
        {surface === 'cover' ? (
          <PageCoverWidget keyName="cover" value="" onCommit={onChange} />
        ) : (
          <PropPanel
            descriptor={makeDescriptor([
              { name: 'src', type: 'string', required: true, accept: ALLOWED_IMAGE_MIME_TYPES },
            ])}
            values={{ src: '' }}
            onChange={onChange}
          />
        )}
      </SingleFileModeProvider>,
    );

    pickFile(
      view.container.querySelector('input[type="file"]'),
      new File(['asset'], 'photo.png', { type: 'image/png' }),
    );

    const message = 'Close this preview, then open the folder to upload files';
    await vi.waitFor(() => {
      if (surface === 'cover') expect(view.getByText(message)).toBeDefined();
      else expect(error).toHaveBeenCalledWith({ title: message, tone: 'error' });
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(onChange).not.toHaveBeenCalled();
  },
);

describe('PropPanel — a Desktop drop through the prop upload control', () => {
  const LOCAL = 'Q&A 100%/image.png';
  const RESERVED = 'Q&A 100%/pasted-20261005-120000.png';
  const LOCAL_SRC = '/Q%26A 100%25/image.png';
  const RESERVED_SRC = '/Q%26A 100%25/pasted-20261005-120000.png';
  let host: DesktopCloudHost;
  let changes: unknown[];

  beforeEach(() => {
    changes = [];
    window.history.replaceState(null, '', '/#/docs/note.md');
    setFileOpsCapabilities({ ...DISK_FILE_OPS_CAPABILITIES, upload: true }, true);
    host = installDesktopCloudHost({ bound: true });
    host.answer({ ok: true, path: LOCAL, deduped: false });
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
    vi.useRealTimers();
    host.uninstall();
    __resetFileOpsCapabilityStoreForTests();
    __resetPageListCacheForTests();
    window.history.replaceState(null, '', '/');
  });

  function SrcPanel() {
    const [values, setValues] = useState<Record<string, unknown>>({});
    return (
      <PropPanel
        descriptor={makeDescriptor([
          {
            name: 'src',
            type: 'string',
            required: true,
            defaultValue: '',
            accept: ALLOWED_IMAGE_MIME_TYPES,
          },
        ])}
        values={values}
        onChange={(name, value) => {
          changes.push(value);
          setValues((prev) => ({ ...prev, [name]: value }));
        }}
      />
    );
  }

  function pickSrcFile(container: HTMLElement): void {
    pickFile(
      container.querySelector('[data-prop-upload-input]'),
      new File([assetBytes('png')], 'image.png', { type: 'image/png' }),
    );
  }

  async function untilWaitingForCreated(): Promise<void> {
    await vi.waitFor(() => expect(host.statusListenerCount()).toBe(1));
  }

  function created(): void {
    host.emit({
      kind: 'created',
      relPath: LOCAL,
      root: 'folder',
      reservedPath: RESERVED,
      uploadId: 'u1',
      deduped: false,
    });
  }

  test('a prop upload resolves at the daemon’s created event with the reserved path', async () => {
    const { container } = renderWithI18n(<SrcPanel />);
    pickSrcFile(container);
    await untilWaitingForCreated();
    expect(changes).toEqual([]);

    await act(async () => created());

    expect(changes).toEqual([RESERVED_SRC]);
    expect((container.querySelector('input#prop-src') as HTMLInputElement).value).toBe(
      RESERVED_SRC,
    );
  });

  test('a prop set to the local path at the wait budget follows the reserved path when it arrives', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { container } = renderWithI18n(<SrcPanel />);
    pickSrcFile(container);
    await untilWaitingForCreated();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS);
    });
    expect(changes).toEqual([LOCAL_SRC]);

    await act(async () => created());

    expect(changes).toEqual([LOCAL_SRC, RESERVED_SRC]);
  });

  test('a prop the author edited after the wait budget keeps the author’s value', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const { container } = renderWithI18n(<SrcPanel />);
    pickSrcFile(container);
    await untilWaitingForCreated();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(CLOUD_ASSET_LINK_WAIT_MS);
    });
    const field = container.querySelector('input#prop-src') as HTMLInputElement;
    fireEvent.change(field, { target: { value: 'https://example.com/chosen.png' } });
    fireEvent.blur(field);

    await act(async () => created());

    expect(changes).toEqual([LOCAL_SRC, 'https://example.com/chosen.png']);
    expect(field.value).toBe('https://example.com/chosen.png');
  });
});
