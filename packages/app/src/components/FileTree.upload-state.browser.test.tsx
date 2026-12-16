import { cleanup, screen, waitFor } from '@testing-library/react';
import { createElement, type ReactNode, useLayoutEffect, useRef } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import type { Notice } from '@/lib/toast';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { namespaceListingResponse, parseNamespaceRequest } from './file-tree-namespace.test-helper';

vi.mock('@/lib/brain-api-fetch', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/brain-api-fetch')>()),
  callBrainFiles: (await import('@/test-utils/brain-api-fetch.test-helper')).callBrainFilesByFetch,
}));

const CLOUD_BRAIN_PATHNAME = '/acme/knowledge-base';
const CLOUD_BRAIN_ID = '0195ca00-0000-7000-8000-000000000001';
const MODIFIED = '2026-10-01T00:00:00.000Z';
const UPLOADING_MESSAGE = 'This file is still uploading. Try again once it finishes.';
const LISTED_DOCUMENTS = [
  { kind: 'asset', path: 'clip.mp4', assetExt: 'mp4', state: 'uploading', modified: MODIFIED },
  { kind: 'asset', path: 'draft.pdf', assetExt: 'pdf', state: 'incomplete', modified: MODIFIED },
  { kind: 'asset', path: 'logo.png', assetExt: 'png', size: 4, modified: MODIFIED },
];

interface RecordedRequest {
  readonly url: string;
  readonly body: unknown;
}

const mutationRequests: RecordedRequest[] = [];

function problemResponse(type: string, title: string, status: number): Response {
  return new Response(JSON.stringify({ type, title, status }), {
    status,
    headers: { 'content-type': 'application/problem+json' },
  });
}

function makeFetchMock() {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url === 'brain:moveItem' || url === 'brain:deleteItem') {
      mutationRequests.push({ url, body: JSON.parse(String(init?.body)) });
      return problemResponse(
        'urn:openknowledge:error:asset-uploading',
        'The file is still uploading.',
        409,
      );
    }
    const namespaceRequest = parseNamespaceRequest(url, init);
    if (namespaceRequest)
      return namespaceListingResponse(namespaceRequest, LISTED_DOCUMENTS as never);
    if (/\/v1\/brains\/[^/]+$/.test(url))
      return Response.json({
        kind: 'local',
        id: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
        name: 'Notes',
        folder: '/tmp/ok',
      });
    return Response.json({ ok: true });
  });
}

class StubItem {
  expanded = false;
  selected = false;
  readonly path: string;
  private readonly directory: boolean;

  constructor(path: string, directory: boolean) {
    this.path = path;
    this.directory = directory;
  }
  getPath() {
    return this.path;
  }
  isDirectory() {
    return this.directory;
  }
  isExpanded() {
    return this.expanded;
  }
  expand() {
    this.expanded = true;
  }
  collapse() {
    this.expanded = false;
  }
  isSelected() {
    return this.selected;
  }
  select() {
    this.selected = true;
  }
  deselect() {
    this.selected = false;
  }
  focus() {}
}

class StubModel {
  focusedPath: string | null = null;
  selectedPaths: string[] = [];
  items = new Map<string, StubItem>();
  listeners = new Set<() => void>();
  startRenaming = vi.fn(() => {});
  notify() {
    for (const listener of this.listeners) listener();
  }
  getFocusedPath() {
    return this.focusedPath;
  }
  getFocusedIndex() {
    return -1;
  }
  getItemHeight() {
    return 24;
  }
  getSelectedPaths() {
    return this.selectedPaths;
  }
  getItem(path: string) {
    return this.items.get(path) ?? null;
  }
  resetPaths(paths: string[]) {
    this.items.clear();
    for (const path of paths) this.items.set(path, new StubItem(path, path.endsWith('/')));
    this.notify();
  }
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  onMutation() {
    return () => {};
  }
  isSearchOpen() {
    return false;
  }
  add(path: string) {
    this.items.set(path, new StubItem(path, path.endsWith('/')));
    this.notify();
  }
  move() {}
  remove() {}
}

const model = new StubModel();
let capturedOptions: { renaming?: { onRename?: (event: RenameEvent) => void } } | null = null;

interface RenameEvent {
  sourcePath: string;
  destinationPath: string;
  isFolder: boolean;
}

const errorNotices = vi.fn<(notice: Notice) => void>();
vi.doMock('@/lib/toast', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/toast')>();
  return {
    ...actual,
    toast: {
      ...actual.toast,

      show: (notice: Notice) => {
        if (notice.tone === 'error') errorNotices(notice);
        return actual.toast.show(notice);
      },
    },
  };
});
vi.doMock('next-themes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next-themes')>();
  return { ...actual, useTheme: () => ({ resolvedTheme: 'light' }) };
});
vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useDocumentContext: () => ({
      activeDocName: null,
      activeTarget: null,
      closeTabs: vi.fn(() => {}),
      closeDocument: vi.fn(() => {}),
      isNewTabActive: false,
      openTarget: vi.fn(() => {}),
      prewarm: () => {},
      reconcileLocalRemoval: vi.fn(async () => {}),
      reconcileLocalRename: vi.fn(async () => {}),
    }),
  };
});
vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return { ...actual, usePageList: () => pageListDouble({ addPage: vi.fn(() => {}) }) };
});
vi.doMock('./FileSidebarProvider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./FileSidebarProvider')>();
  return { ...actual, useFileSidebar: () => ({ notifySidebarFileSelected: vi.fn(() => {}) }) };
});
vi.doMock('./handoff/useInstalledAgents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./handoff/useInstalledAgents')>();
  return { ...actual, useInstalledAgents: () => ({ states: {} }) };
});
vi.doMock('./handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./handoff/useHandoffDispatch')>();
  return {
    ...actual,
    buildFolderHandoffInput: () => null,
    buildHandoffInput: () => null,
    useHandoffDispatch: () => ({ dispatch: vi.fn(async () => ({ ok: true as const })) }),
  };
});
vi.doMock('./handoff/OpenInAgentContextSubmenu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./handoff/OpenInAgentContextSubmenu')>();
  return { ...actual, OpenInAgentContextSubmenu: () => null };
});
vi.doMock('./sidebar-hover-prewarm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./sidebar-hover-prewarm')>();
  return { ...actual, cancelHoverPrewarm: () => {}, scheduleHoverPrewarm: () => {} };
});
vi.doMock('@/components/ui/skeleton', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/skeleton')>();
  return {
    ...actual,
    Skeleton: ({ className }: { className?: string }) => <span className={className} />,
  };
});
vi.doMock('@/components/DeleteConfirmationDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/DeleteConfirmationDialog')>();
  return {
    ...actual,
    DeleteConfirmationDialog: ({ onDelete }: { onDelete: () => void }) => (
      <button type="button" onClick={onDelete}>
        Confirm delete
      </button>
    ),
  };
});
vi.doMock('@/components/use-selection-mirror', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/use-selection-mirror')>();
  return {
    ...actual,
    asDirectoryHandle: (item: StubItem | null) => (item?.isDirectory() ? item : null),
    useSelectionMirror: () => {},
  };
});
vi.doMock('@pierre/trees', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@pierre/trees')>();
  return { ...actual, FILE_TREE_TAG_NAME: 'ok-file-tree', themeToTreeStyles: () => ({}) };
});

function PierreTreeShadowRows() {
  const hostRef = useRef<HTMLElement | null>(null);
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' });
    const renderRows = () => {
      shadow.replaceChildren(
        ...[...model.items.keys()].map((path) => {
          const row = document.createElement('div');
          row.dataset.type = 'item';
          row.dataset.itemPath = path;
          row.tabIndex = -1;
          const content = document.createElement('div');
          content.dataset.itemSection = 'content';
          content.textContent = path;
          row.append(content);
          return row;
        }),
      );
    };
    renderRows();
    return model.subscribe(renderRows);
  }, []);
  return createElement('ok-file-tree', { ref: hostRef });
}

vi.doMock('@pierre/trees/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@pierre/trees/react')>();
  return {
    ...actual,
    useFileTree: (options: typeof capturedOptions) => {
      capturedOptions = options;
      return { model };
    },
    FileTree: ({ header }: { header?: ReactNode }) => (
      <div data-testid="fake-pierre-tree" role="tree">
        {header}
        <PierreTreeShadowRows />
      </div>
    ),
  };
});

const { FileTree } = await import('./FileTree');
const { setBrowserBrainId, setBrowserBrainEntryAccess } = await import('@/lib/brain-capabilities');

function shadowRow(path: string): HTMLElement | null {
  return (
    document
      .querySelector('ok-file-tree')
      ?.shadowRoot?.querySelector<HTMLElement>(`[data-item-path="${path}"]`) ?? null
  );
}

function rowOf(path: string): HTMLElement {
  const row = shadowRow(path);
  if (!row) throw new Error(`row ${path} not rendered`);
  return row;
}

function markOf(path: string) {
  return rowOf(path).querySelector<HTMLElement>('[data-ok-status-mark]')?.dataset.okStatusMark;
}

async function renderTree(): Promise<void> {
  window.history.replaceState(null, '', CLOUD_BRAIN_PATHNAME);
  setBrowserBrainId(CLOUD_BRAIN_ID);
  setBrowserBrainEntryAccess({ canEdit: true, canComment: true });
  renderWithI18n(<FileTree />);
  await waitFor(() => {
    if (!shadowRow('clip.mp4') || !shadowRow('draft.pdf') || !shadowRow('logo.png'))
      throw new Error('tree rows not rendered');
  });
}

describe('FileTree upload states', () => {
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    mutationRequests.length = 0;
    model.items.clear();
    model.listeners.clear();
    model.focusedPath = null;
    model.selectedPaths = [];
    capturedOptions = null;
    window.location.hash = '';
    globalThis.fetch = makeFetchMock() as unknown as typeof fetch;
    errorNotices.mockClear();
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    window.history.replaceState(null, '', '/');
    setBrowserBrainId(null);
    consoleWarnSpy.mockRestore();
  });

  test('an uploading row and a row whose upload did not finish each carry their own mark', async () => {
    await renderTree();

    await waitFor(() => expect(markOf('clip.mp4')).toBe('spinner'));
    expect(markOf('draft.pdf')).toBe('red');
    expect(rowOf('draft.pdf').getAttribute('aria-description')).toBe(
      'Upload it again to keep it in the brain.',
    );
    expect(markOf('logo.png')).toBeUndefined();
    expect(shadowRow('clip.mp4')?.getAttribute('data-ok-upload-state')).toBe('uploading');
    expect(shadowRow('draft.pdf')?.getAttribute('data-ok-upload-state')).toBe('unfinished');
    expect(shadowRow('logo.png')?.hasAttribute('data-ok-upload-state')).toBe(false);
  });

  test('renaming a file the listing shows uploading shows the still-uploading message and sends nothing', async () => {
    await renderTree();
    await waitFor(() => expect(capturedOptions?.renaming?.onRename).toBeDefined());

    capturedOptions?.renaming?.onRename?.({
      sourcePath: 'clip.mp4',
      destinationPath: 'renamed.mp4',
      isFolder: false,
    });

    await waitFor(() =>
      expect(errorNotices).toHaveBeenCalledWith(
        expect.objectContaining({ title: UPLOADING_MESSAGE }),
      ),
    );
    expect(mutationRequests).toEqual([]);
  });

  test('deleting a file the listing shows uploading shows the still-uploading message without asking to confirm, and sends nothing', async () => {
    await renderTree();
    model.selectedPaths = ['clip.mp4'];
    await userEvent.click(rowOf('clip.mp4'));

    await userEvent.keyboard('{Delete}');

    await waitFor(() =>
      expect(errorNotices).toHaveBeenCalledWith(
        expect.objectContaining({ title: UPLOADING_MESSAGE }),
      ),
    );
    expect(screen.queryByRole('button', { name: 'Confirm delete' })).toBeNull();
    expect(mutationRequests).toEqual([]);
  });
});

expectPageListDoublesToConform('usePageList');
