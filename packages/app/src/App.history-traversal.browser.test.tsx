import { storedDocumentPath } from '@inkeep/openknowledge-core/document-path';
import {
  CLOUD_WEB_SHELL_META_CONTENT,
  LAUNCHER_SHELL_META_NAME,
} from '@inkeep/openknowledge-core/launcher-shell';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import {
  documentViewOfTarget,
  type ResolvedNavigationTarget,
} from '@/components/navigation-targets';
import { expectPageListDoublesToConform } from '@/components/page-list-contract.test-helper';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import {
  createEmptyEditorWorkspace,
  type EditorWorkspaceState,
  type TabOpenDisposition,
  transitionEditorWorkspace,
} from '@/editor/editor-panes';
import { skillFileTabId, tabIdForNavigationTarget } from '@/editor/editor-tabs';
import { previewOpenDisposition } from '@/editor/preview-open-disposition';
import {
  hashFromDocPath,
  hashFromSkillFile,
  hashFromSkillPreview,
  hashFromStudioPath,
  hashFromThreadId,
  pushHashWithoutNavigation,
  type SkillPreviewHashTarget,
} from '@/lib/doc-hash';
import { __resetLocalMenuActionBusForTests } from '@/lib/local-menu-action-bus';
import { setBrainRuntime } from '@/lib/runtime-profile';
import {
  clearUnresolvedPageAddress,
  useUnresolvedPageAddress,
} from '@/lib/unresolved-page-address';
import { PersonalSettingsTestProvider } from '@/test-utils/personal-settings.test-helper';

function pageHash(path: string, anchor?: string | null): string {
  return hashFromDocPath(storedDocumentPath(path), anchor);
}

function AppProviders({ children }: { children: ReactNode }) {
  return (
    <PersonalSettingsTestProvider settings={{ 'editor.previewTabs': previewTabsEnabled }}>
      <TooltipProvider>{children}</TooltipProvider>
    </PersonalSettingsTestProvider>
  );
}

interface OpenOptions {
  disposition?: TabOpenDisposition;
  tabBehavior?: 'append' | 'replace-active';
  consumeActiveNewTab?: boolean;
  preserveActiveTarget?: boolean;
  deliberate?: boolean;
  sidebarActivation?: 'automatic' | 'deliberate';
}

const SKILL_PREVIEW: SkillPreviewHashTarget = {
  flavor: 'builtin',
  source: 'bundled/skills/project',
  name: 'project',
  subtitle: '',
  level: 'project',
};

function previewTarget(preview: SkillPreviewHashTarget): ResolvedNavigationTarget {
  return {
    kind: 'skill-preview',
    target: `${preview.flavor}/${preview.source}/${preview.name}`,
    ...preview,
  };
}

const SKILL_PREVIEW_TARGET = previewTarget(SKILL_PREVIEW);

const EXPLORE_PREVIEW: SkillPreviewHashTarget = {
  flavor: 'explore',
  source: 'inkeep/open-knowledge-skills',
  name: 'trip-log',
  subtitle: 'inkeep/open-knowledge-skills',
  level: 'project',
};

const SKILL_PREVIEW_TAB_ID = tabIdForNavigationTarget(SKILL_PREVIEW_TARGET);
const EXPLORE_PREVIEW_TAB_ID = tabIdForNavigationTarget(previewTarget(EXPLORE_PREVIEW));

let workspace: EditorWorkspaceState = createEmptyEditorWorkspace();
let sidebarActivation: OpenOptions['sidebarActivation'];

function focusedPane() {
  const found = workspace.panes.find((candidate) => candidate.id === workspace.focusedPaneId);
  if (!found) throw new Error('no focused pane');
  return found;
}

function openTabIds(): string[] {
  return [...focusedPane().openTabs];
}

function previewTabId(): string | null {
  return focusedPane().previewTabId;
}

function activePreviewPath(): string | undefined {
  const target = focusedPane().activeTarget;
  if (target?.kind !== 'skill-preview') throw new Error('no skill preview is active');
  return target.path;
}

function applyOpen(target: ResolvedNavigationTarget, options: OpenOptions = {}) {
  const tabId = tabIdForNavigationTarget(target);
  if (!tabId) throw new Error(`no tab id for ${target.target}`);
  const pane = focusedPane();
  const activeTarget = pane.activeTarget;
  const activePath =
    activeTarget?.kind === 'skill-file' || activeTarget?.kind === 'skill-preview'
      ? (activeTarget.path ?? null)
      : null;
  const targetPath =
    target.kind === 'skill-file' || target.kind === 'skill-preview' ? (target.path ?? null) : null;
  if (
    options.preserveActiveTarget &&
    pane.activeTabId === tabId &&
    activeTarget?.kind === target.kind &&
    activeTarget.target === target.target &&
    activePath === targetPath &&
    documentViewOfTarget(activeTarget) === documentViewOfTarget(target)
  ) {
    return;
  }
  sidebarActivation =
    options.sidebarActivation ?? (options.deliberate === false ? 'automatic' : 'deliberate');
  const transition = transitionEditorWorkspace(workspace, {
    type: 'open-target',
    paneId: workspace.focusedPaneId,
    tabId,
    target,
    disposition:
      options.disposition ?? (options.tabBehavior === 'replace-active' ? 'preview' : 'permanent'),
    consumeActiveNewTab: options.consumeActiveNewTab ?? true,
    existingTabBehavior: 'activate-owner',
  });
  workspace = transition.workspace;
}

function clickDocRow(documentPath: string, previewTabsEnabled: boolean) {
  const disposition = previewOpenDisposition(previewTabsEnabled);
  applyOpen(
    { kind: 'doc', target: documentPath, documentPath },
    { disposition, consumeActiveNewTab: true },
  );
  pushHashWithoutNavigation(pageHash(documentPath), disposition);
}

function clickSkillPreviewRow(preview: SkillPreviewHashTarget, previewTabsEnabled: boolean) {
  const disposition = previewOpenDisposition(previewTabsEnabled);
  applyOpen(previewTarget(preview), { disposition });
  pushHashWithoutNavigation(hashFromSkillPreview(preview), disposition);
}

let pages = new Set<string>();
let previewTabsEnabled = true;

vi.doMock('@/comments/v1-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/comments/v1-client')>();
  return {
    ...actual,
    readCommentThread: async () => ({ ok: true, value: { path: 'page-b.md' } }),
  };
});

vi.doMock('@/lib/perf', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/perf')>();
  return {
    ...actual,
    mark: () => {},
    ProfilerBoundary: ({ children }: { children: ReactNode }) => children,
  };
});

vi.doMock('@/editor/DocumentContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/DocumentContext')>();
  return {
    ...actual,
    DocumentProvider: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    useDocumentContext: () => ({
      activeProvider: null,
      activePath:
        focusedPane().activeTarget?.kind === 'doc' ? focusedPane().activeTarget?.target : null,
      activeTabId: focusedPane().activeTabId,
      activeTarget: focusedPane().activeTarget,
      clearTarget: () => {},
      promoteAllPreviewTabs: () => {
        workspace = transitionEditorWorkspace(workspace, {
          type: 'promote-all-previews',
        }).workspace;
      },
      syncOpenTabsWithKnownTargets: () => {},
      tabSessionLoaded: true,
      openTabs: openTabIds(),
      closeDocument: () => {},
    }),
    useDocumentTransition: () => ({
      openTargetTransition: (target: ResolvedNavigationTarget, options?: OpenOptions) =>
        applyOpen(target, options),
    }),
  };
});

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/PageListContext')>();
  const list = () => pageListDouble({ pages });
  return {
    ...actual,
    PageListProvider: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    usePageList: list,
    useOptionalPageList: list,
  };
});

vi.doMock('@/components/navigation-targets', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/navigation-targets')>();
  return {
    ...actual,
    resolveNavigationTarget: (documentPath: string) => ({
      kind: 'doc' as const,
      target: documentPath,
      documentPath,
    }),
    downgradeFolderIndexForHashNav: (target: ResolvedNavigationTarget) => target,
    withLargeFileOpenGuard: (target: ResolvedNavigationTarget) => target,
  };
});

vi.doMock('@/lib/api-config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api-config')>();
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
  const actual = await importOriginal<typeof import('@/lib/use-server-keepalive')>();
  return { ...actual, useServerKeepalive: () => {} };
});
vi.doMock('@/lib/single-file-mode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/single-file-mode')>();
  return {
    ...actual,
    SingleFileModeProvider: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    useSingleFileMode: () => false,
  };
});
vi.doMock('@/components/ConnectingBanner', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ConnectingBanner')>();
  return { ...actual, ConnectingBanner: () => null };
});
vi.doMock('@/components/SystemDocSubscriber', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/SystemDocSubscriber')>();
  return { ...actual, SystemDocSubscriber: () => null };
});
vi.doMock('@/editor/EditorLifecycleFlush', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/EditorLifecycleFlush')>();
  return { ...actual, EditorLifecycleFlush: () => null };
});
vi.doMock('@/editor/BackgroundThrottleReporter', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/BackgroundThrottleReporter')>();
  return {
    ...actual,
    BackgroundThrottleReporter: () => null,
  };
});
vi.doMock('@/editor/StaleTabReloadPrompt', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/editor/StaleTabReloadPrompt')>();
  return { ...actual, StaleTabReloadPrompt: () => null };
});
vi.doMock('@/components/CommandPalette', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/CommandPalette')>();
  return { ...actual, CommandPalette: () => null };
});
vi.doMock('@/components/NewItemDialog', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/NewItemDialog')>();
  return {
    ...actual,
    isNewItemShortcut: () => false,
    NewItemDialog: () => null,
  };
});
vi.doMock('@/components/FileSidebar', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/FileSidebar')>();
  return { ...actual, FileSidebar: () => null };
});
vi.doMock('@/components/EditorPane', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/EditorPane')>();
  return { ...actual, EditorPane: () => <main /> };
});
vi.doMock('@/components/FileSidebarProvider', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    FileSidebarProvider: ({ children }: { children: ReactNode }) => <section>{children}</section>,
  };
});

const { App } = await import('./App');

describe('history traversal and the preview tab slot', () => {
  beforeEach(() => {
    workspace = createEmptyEditorWorkspace();
    sidebarActivation = undefined;
    pages = new Set(['page-a.md', 'page-b.md', 'page-c.md']);
    previewTabsEnabled = true;
    window.history.replaceState(null, '', window.location.pathname);
    globalThis.fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 204 }))) as never;
  });

  afterEach(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    cleanup();
    __resetLocalMenuActionBusForTests();
    vi.restoreAllMocks();
  });

  test.each([
    { from: 'startup', automatic: true },
    { from: 'an explicit navigation', automatic: false },
  ])(
    'a comment link from $from preserves sidebar activation intent after rewriting',
    async ({ automatic }) => {
      const link = hashFromThreadId('linked-comment');
      window.history.replaceState(null, '', automatic ? link : pageHash('page-a.md'));
      render(<App />, { wrapper: AppProviders });
      if (!automatic) {
        await waitFor(() => expect(focusedPane().activeTabId).toBe('page-a.md'));
        window.location.hash = link;
      }

      await waitFor(() => expect(window.location.hash).toBe('#/page-b.md'));
      await waitFor(() => expect(focusedPane().activeTabId).toBe('page-b.md'));
      expect(sidebarActivation).toBe(automatic ? 'automatic' : 'deliberate');
    },
  );

  test('three sidebar preview clicks keep the strip at one tab', async () => {
    const view = render(<App />, { wrapper: AppProviders });
    for (const doc of ['page-a.md', 'page-b.md', 'page-c.md']) {
      clickDocRow(doc, true);
      view.rerender(<App />);
    }
    await waitFor(() => expect(window.location.hash).toBe('#/page-c.md'));

    expect(openTabIds()).toEqual(['page-c.md']);
    expect(previewTabId()).toBe('page-c.md');
  });

  test('back to a doc opened as a preview reuses the preview slot instead of appending', async () => {
    const view = render(<App />, { wrapper: AppProviders });
    for (const doc of ['page-a.md', 'page-b.md', 'page-c.md']) {
      clickDocRow(doc, true);
      view.rerender(<App />);
    }
    expect(openTabIds()).toEqual(['page-c.md']);

    window.history.back();
    await waitFor(() => expect(window.location.hash).toBe('#/page-b.md'));
    view.rerender(<App />);

    await waitFor(() => expect(openTabIds()).toEqual(['page-b.md']));
    expect(previewTabId()).toBe('page-b.md');

    window.history.back();
    await waitFor(() => expect(window.location.hash).toBe('#/page-a.md'));
    view.rerender(<App />);

    await waitFor(() => expect(openTabIds()).toEqual(['page-a.md']));
    expect(previewTabId()).toBe('page-a.md');
  });

  test('a re-render between a traversal popstate and its hashchange reuses the preview slot', async () => {
    const view = render(<App />, { wrapper: AppProviders });
    for (const doc of ['page-a.md', 'page-b.md', 'page-c.md']) {
      clickDocRow(doc, true);
      view.rerender(<App />);
    }
    expect(openTabIds()).toEqual(['page-c.md']);

    const rerenderMidTraversal = () => {
      window.removeEventListener('popstate', rerenderMidTraversal);
      view.rerender(<App />);
    };
    window.addEventListener('popstate', rerenderMidTraversal);

    window.history.back();
    await waitFor(() => expect(window.location.hash).toBe('#/page-b.md'));
    view.rerender(<App />);

    await waitFor(() => expect(openTabIds()).toEqual(['page-b.md']));
    expect(previewTabId()).toBe('page-b.md');

    clickDocRow('page-c.md', true);
    view.rerender(<App />);
    await waitFor(() => expect(openTabIds()).toEqual(['page-c.md']));
  });

  test('a skill preview stays one reusable tab across a click away and back', async () => {
    const view = render(<App />, { wrapper: AppProviders });

    clickSkillPreviewRow(SKILL_PREVIEW, true);
    view.rerender(<App />);
    await waitFor(() => expect(openTabIds()).toEqual([SKILL_PREVIEW_TAB_ID]));

    clickDocRow('page-a.md', true);
    view.rerender(<App />);
    await waitFor(() => expect(openTabIds()).toEqual(['page-a.md']));

    window.history.back();
    await waitFor(() => expect(window.location.hash).toBe(hashFromSkillPreview(SKILL_PREVIEW)));
    view.rerender(<App />);

    await waitFor(() => expect(openTabIds()).toEqual([SKILL_PREVIEW_TAB_ID]));
    expect(previewTabId()).toBe(SKILL_PREVIEW_TAB_ID);
  });

  test('a bundle file clicked inside a preview moves the selection on the same tab', async () => {
    const view = render(<App />, { wrapper: AppProviders });

    clickSkillPreviewRow(EXPLORE_PREVIEW, true);
    view.rerender(<App />);
    await waitFor(() => expect(openTabIds()).toEqual([EXPLORE_PREVIEW_TAB_ID]));
    expect(activePreviewPath()).toBeUndefined();

    window.location.hash = hashFromSkillPreview({
      ...EXPLORE_PREVIEW,
      path: 'references/gear.md',
    });

    await waitFor(() => expect(activePreviewPath()).toBe('references/gear.md'));
    view.rerender(<App />);
    expect(openTabIds()).toEqual([EXPLORE_PREVIEW_TAB_ID]);
  });

  test('back to a doc whose tab is still open activates it without appending', async () => {
    previewTabsEnabled = false;
    const view = render(<App />, { wrapper: AppProviders });

    clickDocRow('page-a.md', false);
    view.rerender(<App />);
    clickDocRow('page-b.md', false);
    view.rerender(<App />);
    expect(openTabIds()).toEqual(['page-a.md', 'page-b.md']);

    window.history.back();
    await waitFor(() => expect(window.location.hash).toBe('#/page-a.md'));
    view.rerender(<App />);

    expect(openTabIds()).toEqual(['page-a.md', 'page-b.md']);
  });

  test('with preview tabs off, back to a closed doc appends instead of taking a slot', async () => {
    const view = render(<App />, { wrapper: AppProviders });

    clickDocRow('page-a.md', true);
    view.rerender(<App />);
    clickDocRow('page-b.md', true);
    view.rerender(<App />);
    expect(openTabIds()).toEqual(['page-b.md']);

    previewTabsEnabled = false;
    view.rerender(<App />);
    await waitFor(() => expect(previewTabId()).toBeNull());

    window.history.back();
    await waitFor(() => expect(window.location.hash).toBe('#/page-a.md'));
    view.rerender(<App />);

    await waitFor(() => expect(openTabIds()).toEqual(['page-b.md', 'page-a.md']));
    expect(previewTabId()).toBeNull();
  });
  test('promotes preview tabs when the setting changes from enabled to disabled', async () => {
    const view = render(<App />, { wrapper: AppProviders });
    clickDocRow('page-a.md', true);
    view.rerender(<App />);
    await waitFor(() => expect(previewTabId()).toBe('page-a.md'));

    previewTabsEnabled = false;
    view.rerender(<App />);
    await waitFor(() => expect(previewTabId()).toBeNull());
    expect(openTabIds()).toEqual(['page-a.md']);
  });

  test('opens a stored preview hash entry as a permanent tab while preview tabs are disabled', async () => {
    previewTabsEnabled = false;
    const view = render(<App />, { wrapper: AppProviders });
    clickDocRow('page-a.md', false);
    view.rerender(<App />);
    pushHashWithoutNavigation(pageHash('page-b.md'), 'preview');
    view.rerender(<App />);
    await waitFor(() => expect(openTabIds()).toEqual(['page-a.md', 'page-b.md']));
    await waitFor(() => expect(previewTabId()).toBeNull());
  });
});

function UnresolvedAddressProbe() {
  return <output data-testid="unresolved-address">{useUnresolvedPageAddress() ?? ''}</output>;
}

describe('skill file addresses on the Cloud web app', () => {
  beforeEach(() => {
    workspace = createEmptyEditorWorkspace();
    pages = new Set(['page-a.md']);
    window.history.replaceState(null, '', window.location.pathname);
    globalThis.fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 204 }))) as never;
    const marker = document.createElement('meta');
    marker.name = LAUNCHER_SHELL_META_NAME;
    marker.content = CLOUD_WEB_SHELL_META_CONTENT;
    document.head.prepend(marker);
    setBrainRuntime(true);
    onTestFinished(() => {
      marker.remove();
      setBrainRuntime(false);
    });
  });

  afterEach(() => {
    cleanup();
    __resetLocalMenuActionBusForTests();
    vi.restoreAllMocks();
  });

  test('a brain skill file opens and a Global skill file shows the not-found state', async () => {
    const brainFile = { scope: 'project' as const, name: 'triage', path: 'scripts/run.sh' };
    render(
      <>
        <App />
        <UnresolvedAddressProbe />
      </>,
      { wrapper: AppProviders },
    );

    window.location.hash = hashFromSkillFile(brainFile);
    await waitFor(() => expect(openTabIds()).toEqual([skillFileTabId(brainFile)]));
    expect(screen.getByTestId('unresolved-address').textContent).toBe('');

    window.location.hash = hashFromSkillFile({
      scope: 'global',
      name: 'notes',
      path: 'SKILL.md',
    });
    await waitFor(() =>
      expect(screen.getByTestId('unresolved-address').textContent).toBe('not-found'),
    );
    expect(openTabIds()).toEqual([skillFileTabId(brainFile)]);
  });
});

function activeDocAndView(): string {
  const target = focusedPane().activeTarget;
  return target?.kind === 'doc' ? `${target.documentPath} in ${target.view ?? 'plain'}` : '';
}

describe('Skills Studio addresses', () => {
  const SKILL = '.claude/skills/triage/SKILL.md';
  const REFERENCE = '.claude/skills/triage/references/checklist.md';

  function markCloudWeb() {
    const marker = document.createElement('meta');
    marker.name = LAUNCHER_SHELL_META_NAME;
    marker.content = CLOUD_WEB_SHELL_META_CONTENT;
    document.head.prepend(marker);
    setBrainRuntime(true);
    onTestFinished(() => {
      marker.remove();
      setBrainRuntime(false);
    });
  }

  function renderApp() {
    render(
      <>
        <App />
        <UnresolvedAddressProbe />
      </>,
      { wrapper: AppProviders },
    );
  }

  beforeEach(() => {
    workspace = createEmptyEditorWorkspace();
    pages = new Set(['page-a.md', SKILL, REFERENCE]);
    window.history.replaceState(null, '', window.location.pathname);
    globalThis.fetch = vi.fn(() => Promise.resolve(new Response(null, { status: 204 }))) as never;
  });

  afterEach(() => {
    cleanup();
    clearUnresolvedPageAddress();
    __resetLocalMenuActionBusForTests();
    vi.restoreAllMocks();
  });

  test.each([
    { host: 'a host that resolves page links loosely', cloudWeb: false },
    { host: 'the Cloud web app', cloudWeb: true },
  ])(
    "on $host, a skill's Studio address opens it in Skills Studio and its file address opens it plain",
    async ({ cloudWeb }) => {
      if (cloudWeb) markCloudWeb();
      renderApp();

      window.location.hash = hashFromStudioPath(SKILL);
      await waitFor(() => expect(activeDocAndView()).toBe(`${SKILL} in studio`));
      expect(openTabIds()).toEqual([SKILL]);

      workspace = createEmptyEditorWorkspace();
      window.location.hash = pageHash(SKILL);
      await waitFor(() => expect(activeDocAndView()).toBe(`${SKILL} in plain`));
    },
  );

  test.each([
    { host: 'a host that resolves page links loosely', cloudWeb: false },
    { host: 'the Cloud web app', cloudWeb: true },
  ])(
    'on $host, a Studio address naming no listed page shows the not-found state and opens nothing',
    async ({ cloudWeb }) => {
      if (cloudWeb) markCloudWeb();
      renderApp();

      window.location.hash = hashFromStudioPath('.claude/skills/missing/SKILL.md');

      await waitFor(() =>
        expect(screen.getByTestId('unresolved-address').textContent).toBe('not-found'),
      );
      expect(openTabIds()).toEqual([]);
    },
  );

  test('back and forward between the two addresses of one SKILL.md switch its one tab between the views', async () => {
    renderApp();
    window.location.hash = hashFromStudioPath(SKILL);
    await waitFor(() => expect(activeDocAndView()).toBe(`${SKILL} in studio`));
    window.location.hash = pageHash(SKILL);
    await waitFor(() => expect(activeDocAndView()).toBe(`${SKILL} in plain`));

    window.history.back();
    await waitFor(() => expect(activeDocAndView()).toBe(`${SKILL} in studio`));
    expect(window.location.hash).toBe(hashFromStudioPath(SKILL));
    expect(openTabIds()).toEqual([SKILL]);

    window.history.forward();
    await waitFor(() => expect(activeDocAndView()).toBe(`${SKILL} in plain`));
    expect(openTabIds()).toEqual([SKILL]);
  });

  test('a Studio address naming another file of a skill opens it at its file address', async () => {
    renderApp();

    window.location.hash = hashFromStudioPath(REFERENCE);

    await waitFor(() => expect(window.location.hash).toBe(pageHash(REFERENCE)));
    await waitFor(() => expect(activeDocAndView()).toBe(`${REFERENCE} in plain`));
  });
});

expectPageListDoublesToConform('useOptionalPageList', 'usePageList');
