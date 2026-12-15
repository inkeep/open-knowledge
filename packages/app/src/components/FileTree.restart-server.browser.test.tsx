import type { DocumentListEntry } from '@inkeep/openknowledge-core';
import {
  parseCloudBrainId,
  parseCloudServer,
  parseDeviceBrainId,
} from '@inkeep/openknowledge-core/names';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { userEvent } from 'vitest/browser';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { setBrowserBrainId } from '@/lib/brain-capabilities';
import { enterBrain, switchBrainScope } from '@/lib/brain-scope';
import { createDesktopClients } from '@/lib/data/clients/desktop-clients';
import { installClients } from '@/lib/data/clients/installed-clients';
import { createLocalEndpointStandIn } from '@/lib/data/clients/local-endpoint-stand-in.test-helper';
import { enterListedBrain } from '@/lib/shown-brain-listing.test-helper';
import { renderWithPersonalSettings } from '@/test-utils/personal-settings.test-helper';
import {
  applyTheme,
  colorContrastOf,
  THEMES,
} from '../../tests/foundation/color-contrast.test-helper';
import { namespaceListingResponse, parseNamespaceRequest } from './file-tree-namespace.test-helper';

function PassThrough({ children }: { children?: ReactNode }) {
  return <>{children}</>;
}

let listingFails = false;
let listingStatus = 200;
let listingDocuments: DocumentListEntry[] = [];

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function docEntry(path: string): DocumentListEntry {
  return {
    kind: 'document',
    docName: path,
    docExt: '.md',
    size: 1,
    modified: '2026-08-18T00:00:00.000Z',
  };
}

function makeFetchMock() {
  return vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const namespaceRequest = parseNamespaceRequest(url, init);
    if (namespaceRequest) {
      if (listingFails) throw new TypeError('Failed to fetch');
      if (listingStatus !== 200)
        return jsonResponse(
          { defined: false, code: 'INTERNAL_SERVER_ERROR', message: 'Internal server error' },
          500,
        );
      return namespaceListingResponse(namespaceRequest, listingDocuments);
    }
    if (/\/v1\/brains\/[^/]+$/.test(url)) {
      return jsonResponse({
        kind: 'local',
        id: 'brn_01jcx3r7m8e9fq2v5w6yz0abcd',
        name: 'Notes',
        folder: '/tmp/ok',
      });
    }
    return jsonResponse({ ok: true });
  });
}

const restartServer = vi.fn(async () => ({ ok: true as const }));
const CLOUD_BRAIN_ID = '0195ca00-0000-7000-8000-000000000001';

function issued<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('a fixture value was refused');
  return value;
}

function installClientsThroughFetch() {
  installClients(
    createDesktopClients({
      ...createLocalEndpointStandIn().inputs,
      cloudServer: issued(parseCloudServer('https://cloud.example')),
      fetch: (url, init) => globalThis.fetch(url, init),
    }),
  );
}

function installBridge() {
  (window as unknown as { okDesktop?: unknown }).okDesktop = {
    platform: 'darwin',
    windowKind: 'main',
    config: {},
    restartServer,
  };
  installClientsThroughFetch();
  enterListedBrain({
    brain: {
      host: 'device',
      brainId: issued(parseDeviceBrainId('3f2504e0-4f89-41d3-9a0c-0305e82c3301')),
    },
    server: 'http://127.0.0.1:5200',
    name: 'ok',
    folder: '/tmp/ok',
  });
}

function installCloudBridge() {
  (window as unknown as { okDesktop?: unknown }).okDesktop = {
    platform: 'darwin',
    windowKind: 'main',
    config: {},
    restartServer,
    cloud: {},
  };
  installClientsThroughFetch();
  enterBrain({
    brain: {
      host: 'cloud',
      account: { server: issued(parseCloudServer('https://cloud.example')), accountId: 'usr_ada' },
      workspaceId: 'workspace',
      brainId: issued(parseCloudBrainId(CLOUD_BRAIN_ID)),
    },
    name: 'Cloud brain',
  });
}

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
    for (const path of paths) this.items.set(path, new StubItem(path, path.endsWith('/')));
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
  add(path: string) {
    this.items.set(path, new StubItem(path, path.endsWith('/')));
  }
  move() {}
  remove() {}
}

const model = new StubModel();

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
vi.doMock('@/components/ui/base-button', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/base-button')>();
  return {
    ...actual,
    Button: ({ children, ...props }: { children?: ReactNode; [k: string]: unknown }) => (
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
vi.doMock('@/components/ui/base-dropdown-menu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ui/base-dropdown-menu')>();
  return {
    ...actual,
    DropdownMenu: PassThrough,
    DropdownMenuCheckboxItem: PassThrough,
    DropdownMenuContent: PassThrough,
    DropdownMenuItem: PassThrough,
    DropdownMenuSeparator: () => <hr />,
    DropdownMenuSub: PassThrough,
    DropdownMenuSubContent: PassThrough,
    DropdownMenuSubTrigger: PassThrough,
    DropdownMenuTrigger: PassThrough,
  };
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
vi.doMock('@pierre/trees/react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@pierre/trees/react')>();
  return {
    ...actual,
    useFileTree: () => ({ model }),
    FileTree: ({ header }: { header?: ReactNode }) => (
      <div data-testid="fake-pierre-tree" role="tree">
        {header}
      </div>
    ),
  };
});

const { FileTree } = await import('./FileTree');

const RESTART_LABEL = /restart server/i;

describe('FileTree unreachable-server restart action', () => {
  let consoleWarnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    listingFails = false;
    listingStatus = 200;
    listingDocuments = [];
    restartServer.mockClear();
    globalThis.fetch = makeFetchMock() as unknown as typeof fetch;
    consoleWarnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    consoleWarnSpy.mockRestore();
    switchBrainScope({ brainPath: null });
    (window as unknown as { okDesktop?: unknown }).okDesktop = undefined;
  });

  test('desktop cloud tree shows reconnecting, then recovers after online without a click or restart advice', async () => {
    installCloudBridge();
    listingFails = true;
    renderWithPersonalSettings(<FileTree />);
    expect(await screen.findByText('Reconnecting…')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: RESTART_LABEL })).toBeNull();
    listingFails = false;
    listingDocuments = [docEntry('recovered.md')];
    act(() => window.dispatchEvent(new Event('online')));
    await screen.findByTestId('fake-pierre-tree');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('Reconnecting…')).toBeNull();
  });

  test('omits the restart action when the server answered with an error', async () => {
    installBridge();
    listingStatus = 500;
    renderWithPersonalSettings(<FileTree />);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent ?? '').toContain('Internal server error');
    expect(screen.queryByRole('button', { name: RESTART_LABEL })).toBeNull();
  });

  test('pressing the action restarts this brain through the desktop bridge', async () => {
    installBridge();
    listingFails = true;
    renderWithPersonalSettings(<FileTree />);

    const restart = await screen.findByRole('button', { name: RESTART_LABEL });
    await userEvent.click(restart);

    await waitFor(() => expect(restartServer).toHaveBeenCalledTimes(1));
    expect(restartServer).toHaveBeenCalledWith();
  });

  test('offers the restart action alongside the header notice on a populated tree', async () => {
    installBridge();
    listingDocuments = [docEntry('notes/a.md')];
    renderWithPersonalSettings(<FileTree />);

    await screen.findByTestId('fake-pierre-tree');
    expect(screen.queryByRole('button', { name: RESTART_LABEL })).toBeNull();

    listingFails = true;
    window.dispatchEvent(new Event('focus'));

    await waitFor(() =>
      expect((screen.getByRole('alert').textContent ?? '').includes('Could not reach server')).toBe(
        true,
      ),
    );
    const restart = await screen.findByRole('button', { name: RESTART_LABEL });
    expect(screen.getByRole('alert').contains(restart)).toBe(false);
  });

  test('browser cloud tree shows reconnecting, then recovers after online without a click or restart advice', async () => {
    window.history.replaceState(null, '', `/projects/${CLOUD_BRAIN_ID}/`);
    setBrowserBrainId(CLOUD_BRAIN_ID);
    onTestFinished(() => {
      window.history.replaceState(null, '', '/');
      setBrowserBrainId(null);
    });
    listingFails = true;
    renderWithPersonalSettings(<FileTree />);
    expect(await screen.findByText('Reconnecting…')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByRole('button', { name: RESTART_LABEL })).toBeNull();
    listingFails = false;
    listingDocuments = [docEntry('recovered.md')];
    act(() => window.dispatchEvent(new Event('online')));
    await screen.findByTestId('fake-pierre-tree');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('Reconnecting…')).toBeNull();
  });

  test('offers the restart action on the unreachable-server empty state', async () => {
    installBridge();
    listingFails = true;
    renderWithPersonalSettings(<FileTree />);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent ?? '').toContain('Could not reach server');
    expect(await screen.findByRole('button', { name: RESTART_LABEL })).toBeTruthy();
  });

  test('omits the restart action when there is no bridge to restart through', async () => {
    listingFails = true;
    renderWithPersonalSettings(<FileTree />);

    const alert = await screen.findByRole('alert');
    expect(alert.textContent ?? '').toContain('Could not reach server');
    expect(screen.queryByRole('button', { name: RESTART_LABEL })).toBeNull();
  });

  test('a restart already in flight disables the action instead of spawning twice', async () => {
    installBridge();
    listingFails = true;
    const restartReply = Promise.withResolvers<{ ok: true }>();
    onTestFinished(() => restartReply.resolve({ ok: true }));
    restartServer.mockImplementationOnce(() => restartReply.promise);
    renderWithPersonalSettings(<FileTree />);

    const restart = await screen.findByRole('button', { name: RESTART_LABEL });
    await userEvent.click(restart);
    expect((restart as HTMLButtonElement).disabled).toBe(true);

    await userEvent.click(restart, { force: true });
    expect(restartServer).toHaveBeenCalledTimes(1);

    restartReply.resolve({ ok: true });
    await waitFor(() => expect((restart as HTMLButtonElement).disabled).toBe(false));
  });
});

describe('FileTree empty-tree notices', () => {
  beforeEach(() => {
    listingFails = false;
    listingStatus = 200;
    listingDocuments = [];
    globalThis.fetch = makeFetchMock() as unknown as typeof fetch;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    applyTheme('light');
    switchBrainScope({ brainPath: null });
    (window as unknown as { okDesktop?: unknown }).okDesktop = undefined;
  });

  function renderInSidebar() {
    renderWithPersonalSettings(
      <div className="bg-sidebar text-sidebar-foreground">
        <FileTree />
      </div>,
    );
  }

  test.each(THEMES)('keeps a failed listing readable in the %s theme', async (theme) => {
    applyTheme(theme);
    installBridge();
    listingStatus = 500;
    renderInSidebar();

    const report = await colorContrastOf(await screen.findByRole('alert'));

    expect(report.checked.length, 'the error has a computed contrast result').toBeGreaterThan(0);
    expect(report.failing).toEqual([]);
    expect(report.undetermined).toEqual([]);
  });

  test.each(THEMES)('keeps the reconnecting notice readable in the %s theme', async (theme) => {
    applyTheme(theme);
    installCloudBridge();
    listingFails = true;
    renderInSidebar();

    const report = await colorContrastOf(await screen.findByText('Reconnecting…'));

    expect(report.checked.length, 'the notice has a computed contrast result').toBeGreaterThan(0);
    expect(report.failing).toEqual([]);
    expect(report.undetermined).toEqual([]);
  });
});

expectPageListDoublesToConform('usePageList');
