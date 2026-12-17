import { CLOUD_SEARCH_OPEN_EVENT } from '@inkeep/openknowledge-core/cloud-request-headers';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import { isMacOS } from '@tiptap/core';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { setBrainRuntime } from '@/lib/runtime-profile';
import {
  __resetServerCapabilitiesStoreForTests,
  setAdvertisedServerCapabilities,
} from '@/lib/server-capabilities-store';
import { renderWithI18n } from '../tests/foundation/render-with-i18n.test-helper';

const SEARCH_NAME = /^Search(\s|$)/;

type DocTarget = { kind: 'doc'; target: string; documentPath: string };

const activeTarget: DocTarget = { kind: 'doc', target: 'page-a.md', documentPath: 'page-a.md' };
const openTargetTransitionMock = vi.fn(
  (_target: DocTarget, _options: { deliberate?: boolean }) => {},
);

vi.doMock('@/lib/perf', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    mark: () => {},
    ProfilerBoundary: ({ children }: { children: ReactNode }) => children,
  };
});

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    DocumentProvider: ({ children }: { children: ReactNode }) => children,
    useDocumentContext: () => ({
      activeProvider: null,
      collabUrl: undefined,
      activePath: activeTarget.documentPath,
      activeNewTabId: null,
      activeTabId: activeTarget.documentPath,
      activeTarget,
      clearTarget: () => {},
      promoteAllPreviewTabs: () => {},
      syncOpenTabsWithKnownTargets: () => {},
      tabSessionLoaded: true,
      openTabs: [],
      closeDocument: () => {},
    }),
    useDocumentTransition: () => ({ openTargetTransition: openTargetTransitionMock }),
    useOpenBlobRunner: () => null,
  };
});

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<object>();
  const listedFiles = () =>
    pageListDouble({
      pages: new Set(['page-a.md', 'page-b.md']),
      assetPaths: new Set(['copperkite.png']),
    });
  return {
    ...actual,
    PageListProvider: ({ children }: { children: ReactNode }) => children,
    usePageList: listedFiles,
    useOptionalPageList: listedFiles,
  };
});

vi.doMock('@/components/navigation-targets', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    resolveNavigationTarget: (documentPath: string): DocTarget => ({
      kind: 'doc',
      target: documentPath,
      documentPath,
    }),
    downgradeFolderIndexForHashNav: (target: DocTarget) => target,
    withLargeFileOpenGuard: (target: DocTarget) => target,
  };
});

vi.doMock('@/components/handoff/TerminalLaunchContext', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, TerminalLaunchProvider: ({ children }: { children: ReactNode }) => children };
});

vi.doMock('@/lib/api-config', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    fetchApiConfig: () =>
      Promise.resolve({
        status: 'ok' as const,
        config: { collabUrl: null, previewUrl: null, port: 0, singleFile: false },
      }),
  };
});

vi.doMock('@/lib/use-server-keepalive', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, useServerKeepalive: () => {} };
});

vi.doMock('@/lib/single-file-mode', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    SingleFileModeProvider: ({ children }: { children: ReactNode }) => children,
    useSingleFileMode: () => false,
  };
});

vi.doMock('@/components/ConnectingBanner', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, ConnectingBanner: () => null };
});
vi.doMock('@/components/SystemDocSubscriber', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, SystemDocSubscriber: () => null };
});
vi.doMock('@/editor/EditorLifecycleFlush', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, EditorLifecycleFlush: () => null };
});
vi.doMock('@/editor/BackgroundThrottleReporter', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, BackgroundThrottleReporter: () => null };
});
vi.doMock('@/editor/StaleTabReloadPrompt', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, StaleTabReloadPrompt: () => null };
});
vi.doMock('@/components/handoff/useHandoffDispatch', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, useHandoffDispatch: () => ({ dispatch: async () => {} }) };
});
vi.doMock('@/components/NewItemDialog', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, NewItemDialog: () => null };
});
vi.doMock('@/components/FileSidebar', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, FileSidebar: () => null };
});
vi.doMock('@/components/EditorPane', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, EditorPane: () => <div data-testid="editor-pane" /> };
});
vi.doMock('@/components/FileSidebarProvider', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    FileSidebarProvider: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  };
});

const { App } = await import('./App');

const PALETTE = { name: 'Workspace Command Palette' } as const;

function recordPaletteSearchOpens(): string[] {
  const steps: string[] = [];
  const record = (event: Event) => {
    const surface = event instanceof CustomEvent ? event.detail?.surface : 'no detail';
    const shown = screen.queryByRole('dialog', PALETTE) ? 'shown' : 'not shown';
    steps.push(`search open: ${surface}, palette ${shown}`);
  };
  window.addEventListener(CLOUD_SEARCH_OPEN_EVENT, record);
  onTestFinished(() => window.removeEventListener(CLOUD_SEARCH_OPEN_EVENT, record));
  return steps;
}

async function renderApp(): Promise<void> {
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <App />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  await waitFor(() => expect(openTargetTransitionMock).toHaveBeenCalled());
}

async function pressPaletteShortcut(): Promise<void> {
  await userEvent.keyboard('{ControlOrMeta>}k{/ControlOrMeta}');
}

beforeEach(() => {
  openTargetTransitionMock.mockClear();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ items: [], skills: [], truncated: false })),
  );
  window.history.replaceState(null, '', `${window.location.pathname}#/page-a.md`);
  setBrainRuntime(true);
});

afterEach(() => {
  cleanup();
  switchBrainScope(getBrainScope());
  queryClient.clear();
  __resetServerCapabilitiesStoreForTests();
  setBrainRuntime(false);
  window.history.replaceState(null, '', window.location.pathname);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('the first palette shortcut of a page load records one search open before the palette shows', async () => {
  const steps = recordPaletteSearchOpens();
  await renderApp();

  await pressPaletteShortcut();

  expect(await screen.findByRole('dialog', PALETTE)).toBeTruthy();
  expect(steps).toEqual(['search open: command-palette, palette not shown']);
});

test('once the palette has loaded, the shortcut records one search open per opening and none on closing', async () => {
  const steps = recordPaletteSearchOpens();
  await renderApp();
  await pressPaletteShortcut();
  await screen.findByRole('dialog', PALETTE);

  await pressPaletteShortcut();
  await waitFor(() => expect(screen.queryByRole('dialog', PALETTE)).toBeNull());
  expect(steps).toHaveLength(1);

  await pressPaletteShortcut();
  await screen.findByRole('dialog', PALETTE);
  expect(steps).toEqual([
    'search open: command-palette, palette not shown',
    'search open: command-palette, palette not shown',
  ]);
});

test('a palette shortcut that reaches both the app and the loaded palette at once records one search open', async () => {
  const steps = recordPaletteSearchOpens();
  await renderApp();
  await pressPaletteShortcut();
  await screen.findByRole('dialog', PALETTE);
  await pressPaletteShortcut();
  await waitFor(() => expect(screen.queryByRole('dialog', PALETTE)).toBeNull());

  act(() => {
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'k', metaKey: isMacOS(), ctrlKey: !isMacOS() }),
    );
  });

  expect(await screen.findByRole('dialog', PALETTE)).toBeTruthy();
  expect(steps).toEqual([
    'search open: command-palette, palette not shown',
    'search open: command-palette, palette not shown',
  ]);
});

test('the header Search button records one search open before the palette shows', async () => {
  const steps = recordPaletteSearchOpens();
  await renderApp();

  await userEvent.click(
    within(screen.getByRole('banner', { name: 'Application' })).getByRole('button', {
      name: SEARCH_NAME,
    }),
  );

  expect(await screen.findByRole('dialog', PALETTE)).toBeTruthy();
  expect(steps).toEqual(['search open: command-palette, palette not shown']);
});

test('a palette closed by search going away stays closed when search returns, and its next opening records once', async () => {
  setAdvertisedServerCapabilities({ search: { query: true } });
  const steps = recordPaletteSearchOpens();
  await renderApp();
  await pressPaletteShortcut();
  await screen.findByRole('dialog', PALETTE);

  act(() => setAdvertisedServerCapabilities({ search: { query: false } }));
  await waitFor(() => expect(screen.queryByRole('dialog', PALETTE)).toBeNull());
  act(() => setAdvertisedServerCapabilities({ search: { query: true } }));
  expect(screen.queryByRole('dialog', PALETTE)).toBeNull();
  expect(steps).toHaveLength(1);

  await pressPaletteShortcut();
  await screen.findByRole('dialog', PALETTE);
  expect(steps).toEqual([
    'search open: command-palette, palette not shown',
    'search open: command-palette, palette not shown',
  ]);
});

test('the open palette keeps its filename query when the first search advertisement is false', async () => {
  await renderApp();
  const header = page.getByRole('banner', { name: 'Application' });
  const search = header.getByRole('button', { name: SEARCH_NAME });
  await expect.element(search).toBeVisible();
  const searchButton = search.element();
  searchButton.focus();
  await expect.element(search).toHaveFocus();
  await pressPaletteShortcut();

  const palette = page.getByRole('dialog', PALETTE);
  const input = palette.getByRole('combobox');
  await input.fill('page-b');
  await expect.element(input).toHaveValue('page-b');
  act(() => setAdvertisedServerCapabilities({ search: { query: false } }));

  expect(searchButton.isConnected).toBe(false);
  await expect.element(palette).toBeVisible();
  await expect.element(input).toHaveValue('page-b');
  await expect.element(palette.getByRole('option', { name: /\bpage-b\b/ })).toBeVisible();
});

test('a fresh palette shortcut shows commands and file-name matches without server search', async () => {
  setAdvertisedServerCapabilities({ search: { query: false }, linkGraph: true });
  await renderApp();

  const header = page.getByRole('banner', { name: 'Application' });
  const settings = header.getByRole('button', { name: 'Settings', exact: true });
  await expect.element(settings).toBeVisible();
  settings.element().focus();
  await expect.element(settings).toHaveFocus();
  expect(header.getByRole('button', { name: SEARCH_NAME }).query()).toBeNull();

  await pressPaletteShortcut();

  const palette = page.getByRole('dialog', PALETTE);
  await expect.element(palette).toHaveLength(1);
  await expect.element(palette.getByRole('option', { name: /^Open graph\b/ })).toBeVisible();

  await userEvent.fill(palette.getByRole('combobox'), 'page-b');
  await expect.element(palette.getByRole('option', { name: /\bpage-b\b/ })).toBeVisible();
});

test('the files-only palette matches a stored image by filename', async () => {
  setAdvertisedServerCapabilities({ search: { query: false } });
  await renderApp();
  await pressPaletteShortcut();
  const palette = page.getByRole('dialog', PALETTE);
  await palette.getByRole('combobox').fill('copperkite');
  await expect.element(palette.getByRole('option', { name: /copperkite\.png/ })).toBeVisible();
});
