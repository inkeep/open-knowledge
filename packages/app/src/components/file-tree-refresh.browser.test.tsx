import { cleanup, waitFor } from '@testing-library/react';
import type { MouseEventHandler, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { renderWithI18n } from '../../tests/foundation/render-with-i18n.test-helper';
import { namespaceListingResponse, parseNamespaceRequest } from './file-tree-namespace.test-helper';

type DocumentsChangedListener = (
  channels: string[],
  scope?: { readonly dirs?: readonly string[] },
) => void;

function PassThrough({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}

class StubModel {
  private readonly items = new Map<string, { isExpanded: () => boolean }>();

  getFocusedPath() {
    return null;
  }

  getFocusedIndex() {
    return -1;
  }

  getItemHeight() {
    return 24;
  }

  getSelectedPaths() {
    return [];
  }

  getItem(path: string) {
    return this.items.get(path) ?? null;
  }

  resetPaths(paths: string[]) {
    this.items.clear();
    for (const path of paths) {
      this.items.set(path, { isExpanded: () => false });
    }
  }

  subscribe() {
    return () => {};
  }

  onMutation() {
    return () => {};
  }

  isSearchOpen() {
    return false;
  }

  add() {}
  move() {}
  remove() {}
  focus() {}
}

let model = new StubModel();
let documentsChangedListener: DocumentsChangedListener | null = null;
let unsubscribeDocumentsChangedMock = vi.fn(() => {});
const namespaceRequests: string[] = [];
const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const namespaceRequest = parseNamespaceRequest(url, init);
  if (namespaceRequest) {
    namespaceRequests.push(
      namespaceRequest.kind === 'revisions'
        ? `revisions:${namespaceRequest.paths.join(',')}`
        : namespaceRequest.limit === 1
          ? `check:${namespaceRequest.parentPath}`
          : `children:${namespaceRequest.parentPath}`,
    );
    return namespaceListingResponse(namespaceRequest, [
      {
        kind: 'folder',
        path: 'archive',
        size: 0,
        modified: '2026-09-01T00:00:00.000Z',
        hasChildren: true,
      },
    ]);
  }
  if (/\/v1\/brains\/[^/]+$/.test(url)) {
    return new Response(
      JSON.stringify({
        kind: 'local',
        id: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
        name: 'Notes',
        folder: '/tmp/open-knowledge',
      }),
      { headers: { 'content-type': 'application/json' } },
    );
  }
  throw new Error(`unexpected fetch: ${url}`);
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
      activeDocName: 'notes/source.md',
      activeTarget: { kind: 'doc', target: 'notes/source.md', docName: 'notes/source.md' },
      closeTabs: () => {},
      closeDocument: () => {},
      isNewTabActive: false,
      openTarget: () => {},
      prewarm: () => {},
      reconcileLocalRemoval: async () => {},
      reconcileLocalRename: async () => {},
    }),
  };
});

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  return { ...actual, usePageList: () => pageListDouble() };
});

vi.doMock('./FileSidebarProvider', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./FileSidebarProvider')>();
  return { ...actual, useFileSidebar: () => ({ notifySidebarFileSelected: () => {} }) };
});

vi.doMock('@/hooks/use-conflicts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/use-conflicts')>();
  return {
    ...actual,
    useConflicts: () => ({
      conflicts: [],
      loading: false,
      error: null,
      refresh: () => {},
    }),
  };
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

vi.doMock('@/components/ui/button', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/button')>();
  return {
    ...actual,
    Button: ({ children, ...props }: { children?: ReactNode; [key: string]: unknown }) => (
      <button type="button" {...props}>
        {children}
      </button>
    ),
  };
});

vi.doMock('@/components/ui/dialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/dialog')>();
  return { ...actual, Dialog: PassThrough };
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

vi.doMock('@/components/NewItemDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/NewItemDialog')>();
  return { ...actual, NewItemDialog: () => null };
});

vi.doMock('@/components/use-selection-mirror', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/use-selection-mirror')>();
  return { ...actual, asDirectoryHandle: () => null, useSelectionMirror: () => {} };
});

vi.doMock('@pierre/trees', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@pierre/trees')>();
  return { ...actual, FILE_TREE_TAG_NAME: 'ok-file-tree', themeToTreeStyles: () => ({}) };
});

vi.doMock('@pierre/trees/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@pierre/trees/react')>();
  return {
    ...actual,
    useFileTree: () => ({ model }),
    FileTree: ({
      onClickCapture,
      onMouseMove,
      onMouseLeave,
    }: {
      onClickCapture?: MouseEventHandler<HTMLDivElement>;
      onMouseMove?: MouseEventHandler<HTMLDivElement>;
      onMouseLeave?: MouseEventHandler<HTMLDivElement>;
    }) => (
      <div
        data-testid="fake-pierre-tree"
        role="tree"
        onClickCapture={onClickCapture}
        onMouseMove={onMouseMove}
        onMouseLeave={onMouseLeave}
      />
    ),
  };
});

vi.doMock('@/lib/documents-events', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/documents-events')>();
  return {
    ...actual,
    emitDocumentsChanged: () => {},
    subscribeToDocumentsChanged: (listener: DocumentsChangedListener) => {
      documentsChangedListener = listener;
      return () => {
        if (documentsChangedListener === listener) {
          documentsChangedListener = null;
        }
        unsubscribeDocumentsChangedMock();
      };
    },
  };
});

const { FileTree } = await import('./FileTree');

describe('FileTree document-list refresh scheduling', () => {
  let setIntervalSpy: ReturnType<typeof vi.spyOn>;
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    model = new StubModel();
    documentsChangedListener = null;
    unsubscribeDocumentsChangedMock = vi.fn(() => {});
    namespaceRequests.length = 0;
    fetchMock.mockClear();
    vi.stubGlobal('fetch', fetchMock);
    setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    setIntervalSpy.mockRestore();
    consoleWarnSpy.mockRestore();
  });

  test('mount reads the root once, focus costs one check of the root, and only scoped files signals refetch', async () => {
    const { unmount } = renderWithI18n(<FileTree />);
    expect(setIntervalSpy).not.toHaveBeenCalled();
    setIntervalSpy.mockRestore();

    await waitFor(() =>
      expect([...namespaceRequests].sort()).toEqual(['children:', 'children:notes']),
    );
    expect(documentsChangedListener).not.toBeNull();

    window.dispatchEvent(new Event('focus'));
    await waitFor(() => expect(namespaceRequests.at(-1)).toBe('check:'));
    expect(namespaceRequests).toHaveLength(3);

    documentsChangedListener?.(['backlinks']);
    documentsChangedListener?.(['files'], { dirs: ['archive'] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(namespaceRequests).toHaveLength(3);

    documentsChangedListener?.(['files'], { dirs: [''] });
    await waitFor(() => expect(namespaceRequests).toHaveLength(4));
    expect(namespaceRequests.at(-1)).toBe('children:');

    documentsChangedListener?.(['files'], { dirs: ['created-elsewhere'] });
    await waitFor(() => expect(namespaceRequests).toHaveLength(5));
    expect(namespaceRequests.at(-1)).toBe('children:');

    unmount();

    expect(unsubscribeDocumentsChangedMock).toHaveBeenCalledTimes(1);
    expect(documentsChangedListener).toBeNull();
  });
});

expectPageListDoublesToConform('usePageList');
