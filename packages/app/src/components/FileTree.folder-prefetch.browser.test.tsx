import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { createElement, useLayoutEffect, useRef } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { emitDocumentsChanged } from '@/lib/documents-events';
import { parkPointerInCorner } from '../../tests/foundation/color-contrast.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { namespaceListingResponse, parseNamespaceRequest } from './file-tree-namespace.test-helper';
import type { FileEntry } from './file-tree-utils';

const MODIFIED = '2026-10-14T00:00:00.000Z';
const FOLDER_ROW_PATH = 'archive/';
const DOCUMENTS: FileEntry[] = [
  { kind: 'folder', path: 'archive', size: 0, modified: MODIFIED, hasChildren: true },
  { kind: 'document', documentPath: 'archive/old.md', docExt: '.md', size: 1, modified: MODIFIED },
  { kind: 'document', documentPath: 'readme.md', docExt: '.md', size: 1, modified: MODIFIED },
];

let listedDocuments: FileEntry[] = [];
let listingRevision = 1;

class StubItem {
  expanded = false;
  selected = false;
  constructor(
    readonly path: string,
    private readonly directory: boolean,
  ) {}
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
  startRenaming = vi.fn(() => {});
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
    for (const path of paths) {
      this.items.set(path, new StubItem(path, path.endsWith('/')));
    }
  }
  add(path: string) {
    this.items.set(path, new StubItem(path, path.endsWith('/')));
  }
  move() {}
  remove() {}
  subscribe() {
    return () => {};
  }
  onMutation() {
    return () => {};
  }
  isSearchOpen() {
    return false;
  }
}

let model = new StubModel();

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

vi.doMock('next-themes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('next-themes')>();
  return { ...actual, useTheme: () => ({ resolvedTheme: 'light' }) };
});

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    useDocumentContext: () => ({
      activePath: 'notes/other.md',
      activeTarget: { kind: 'doc', target: 'notes/other.md', documentPath: 'notes/other.md' },
      closeTabs: () => {},
      closeDocument: () => {},
      isNewTabActive: false,
      openTarget: () => {},
      prewarm: () => {},
      reconcileLocalRemoval: async () => {},
      reconcileLocalRename: async () => {},
      setSkillsSidebar: () => {},
    }),
  };
});

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return { ...actual, usePageList: () => pageListDouble({ addPage: () => {} }) };
});

vi.doMock('./FileSidebarProvider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./FileSidebarProvider')>();
  return { ...actual, useFileSidebar: () => ({ notifySidebarFileSelected: () => {} }) };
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
    useHandoffDispatch: () => ({ dispatch: async () => ({ ok: true as const }) }),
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
  return { ...actual, DeleteConfirmationDialog: () => null };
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
    for (const path of [FOLDER_ROW_PATH, 'readme.md']) {
      const row = document.createElement('div');
      row.setAttribute('data-type', 'item');
      row.setAttribute('data-item-path', path);
      row.setAttribute('data-item-type', path.endsWith('/') ? 'folder' : 'file');
      if (path.endsWith('/')) row.setAttribute('aria-expanded', 'false');
      const content = document.createElement('div');
      content.setAttribute('data-item-section', 'content');
      content.textContent = path;
      row.appendChild(content);
      const action = document.createElement('div');
      action.setAttribute('data-item-section', 'action');
      row.appendChild(action);
      shadow.append(row);
    }
  }, []);

  return createElement('ok-file-tree', { ref: hostRef });
}

vi.doMock('@pierre/trees/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@pierre/trees/react')>();
  return {
    ...actual,
    useFileTree: () => ({ model }),
    FileTree: ({
      onClickCapture,
    }: {
      onClickCapture?: (event: unknown) => void;
      [key: string]: unknown;
    }) => (
      <div
        data-testid="fake-pierre-tree"
        role="tree"
        onClickCapture={onClickCapture as never}
        data-file-tree-virtualized-root=""
      >
        <PierreTreeShadowRows />
      </div>
    ),
  };
});

const { FileTree } = await import('./FileTree');

function childrenRequests(fetchSpy: ReturnType<typeof vi.spyOn>, parentPath: string): number {
  return fetchSpy.mock.calls.filter(([input, init]) => {
    const request = parseNamespaceRequest(String(input), init as RequestInit | undefined);
    return request?.kind === 'children' && request.parentPath === parentPath;
  }).length;
}

describe('FileTree folder prefetch on hover', () => {
  let fetchSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    model = new StubModel();
    listedDocuments = [];
    listingRevision = 1;
    fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const namespaceRequest = parseNamespaceRequest(url, init);
      if (namespaceRequest)
        return namespaceListingResponse(namespaceRequest, listedDocuments, {
          revision: listingRevision,
        });
      if (/\/v1\/brains\/[^/]+$/.test(url)) {
        return jsonResponse({
          kind: 'local',
          id: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
          name: 'Notes',
          folder: '/tmp/open-knowledge',
        });
      }
      return jsonResponse({});
    });
  });

  afterEach(() => {
    fetchSpy.mockRestore();
    cleanup();
  });

  test('a tree that starts empty fetches a folder ahead once rows arrive and the pointer rests on it', async () => {
    await parkPointerInCorner(userEvent);
    renderWithI18n(<FileTree />);
    await screen.findByText('No files yet.');
    expect(screen.queryByTestId('fake-pierre-tree')).toBeNull();

    listingRevision = 2;
    listedDocuments = DOCUMENTS;
    act(() => emitDocumentsChanged(['files']));
    const content = await waitFor(() => {
      const found = document
        .querySelector('ok-file-tree')
        ?.shadowRoot?.querySelector<HTMLElement>(
          `[data-item-path="${FOLDER_ROW_PATH}"] [data-item-section="content"]`,
        );
      if (!found) throw new Error('folder row not rendered');
      return found;
    });
    expect(childrenRequests(fetchSpy, 'archive')).toBe(0);

    await userEvent.hover(content);

    await waitFor(() => expect(childrenRequests(fetchSpy, 'archive')).toBe(1));
  });
});

expectPageListDoublesToConform('usePageList');
