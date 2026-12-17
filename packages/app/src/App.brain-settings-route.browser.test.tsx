import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, screen } from '@testing-library/react';
import { type ReactNode, useEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { pageListDouble } from '@/components/page-list-double.test-helper';
import { TooltipProvider } from '@/components/ui/tooltip';
import type { FetchApiConfigResult } from '@/lib/api-config';
import { getBrainScope, switchBrainScope } from '@/lib/brain-scope';
import { queryClient } from '@/lib/data/query-client';
import { installSettingsApi, type SettingsApiFake } from '@/lib/data/settings-api.test-helper';
import { fakeSettingsPlace } from '@/lib/data/settings-section-harness.test-helper';
import { setBrainRuntime } from '@/lib/runtime-profile';
import { renderWithI18n } from '../tests/foundation/render-with-i18n.test-helper';

type DocTarget = { kind: 'doc'; target: string; documentPath: string };

const activeTarget: DocTarget = { kind: 'doc', target: 'loose', documentPath: 'loose' };

const served = { singleFile: false };
const apiConfigAnswers: Promise<FetchApiConfigResult>[] = [];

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
    useDocumentTransition: () => ({ openTargetTransition: () => {} }),
  };
});

vi.doMock('@/components/PageListContext', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    PageListProvider: ({ children }: { children: ReactNode }) => children,
    usePageList: () => pageListDouble({ pages: new Set([activeTarget.documentPath]) }),
    useOptionalPageList: () => pageListDouble({ pages: new Set([activeTarget.documentPath]) }),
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

vi.doMock('@/lib/api-config', async (importOriginal) => {
  const actual = await importOriginal<object>();
  const { setServedSingleFile } = await import('@/lib/local-single-file-host');
  const answerConfig = () => {
    setServedSingleFile(served.singleFile);
    const answer = Promise.resolve<FetchApiConfigResult>({
      status: 'ok',
      config: { collabUrl: null, previewUrl: null, port: 0, singleFile: served.singleFile },
    });
    apiConfigAnswers.push(answer);
    return answer;
  };
  return { ...actual, fetchApiConfig: answerConfig, readSharedApiConfig: answerConfig };
});

vi.doMock('@/lib/use-server-keepalive', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, useServerKeepalive: () => {} };
});

vi.doMock('@/settings/today/connection', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    windowSettingsPlace: () => fakeSettingsPlace({ host: 'device', brainId: 'local' }),
  };
});

vi.doMock('@/components/FileTree', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return {
    ...actual,
    FileTree: ({ ref }: { ref?: (handle: unknown) => void }) => {
      useEffect(() => {
        ref?.({
          collapseAll: () => {},
          expandAll: () => {},
          getFolderState: () => ({ folderCount: 0, expandedCount: 0 }),
          isCreationTargetCleared: () => false,
          startCreating: () => {},
          subscribe: () => () => {},
        });
        return () => ref?.(null);
      }, [ref]);
      return <div>Project tree</div>;
    },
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
vi.doMock('@/components/NewItemDialog', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, NewItemDialog: () => null };
});
vi.doMock('@/components/ConflictsSection', async (importOriginal) => {
  const actual = await importOriginal<object>();
  return { ...actual, ConflictsSection: () => null };
});

vi.doMock('@/components/EditorPane', async (importOriginal) => {
  const actual = await importOriginal<object>();
  const { useAttachFileListHost, useFileListHost } = await import('@/components/FileListHost');
  function EditorPane() {
    const host = useFileListHost();
    const [slot, setSlot] = useState<HTMLElement | null>(null);
    useAttachFileListHost(host, slot);
    return (
      <div data-testid="editor-pane">
        <div ref={setSlot} />
      </div>
    );
  }
  return { ...actual, EditorPane };
});

const { App } = await import('./App');
const { closeBrainSettingsPanel } = await import('@/settings/today/brain-settings-panel-store');

let settingsApi: SettingsApiFake | undefined;

async function openWindow({ singleFile }: { readonly singleFile: boolean }): Promise<void> {
  served.singleFile = singleFile;
  const { innerWidth, innerHeight } = window;
  onTestFinished(() => page.viewport(innerWidth, innerHeight));
  await page.viewport(1280, 900);
  renderWithI18n(
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <App />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  expect(await screen.findByTestId('editor-pane')).toBeTruthy();
  await act(async () => {
    await vi.waitFor(() => expect(apiConfigAnswers).toHaveLength(1));
    await Promise.all(apiConfigAnswers);
  });
}

beforeEach(() => {
  apiConfigAnswers.length = 0;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(null, { status: 204 })),
  );
  settingsApi = installSettingsApi({
    brainSettings: { local: { stored: { 'validation.links': 'off' } } },
  });
  window.history.replaceState(null, '', `${window.location.pathname}#/loose`);
  setBrainRuntime(true);
});

afterEach(() => {
  cleanup();
  closeBrainSettingsPanel();
  queryClient.clear();
  localStorage.clear();
  setBrainRuntime(false);
  switchBrainScope(getBrainScope());
  window.history.replaceState(null, '', window.location.pathname);
  settingsApi?.uninstall();
  settingsApi = undefined;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('the route to Broken internal links', () => {
  test('a folder window opens its brain settings from the Files toolbar at the brain’s level', async () => {
    await openWindow({ singleFile: false });
    expect(screen.getByText('Project tree')).toBeTruthy();

    await userEvent.click(screen.getByRole('button', { name: 'Brain settings' }));

    const dialog = await screen.findByRole('dialog', { name: 'Brain settings' });
    const control = await screen.findByRole('combobox', { name: 'Broken internal links' });
    expect(dialog.contains(control)).toBe(true);
    expect(control.querySelector('[data-slot="select-value"]')?.textContent).toBe("Don't show");
    expect(screen.queryAllByText('Broken internal links')).not.toEqual([]);
  });

  test('a single-file window offers no brain settings and no Broken internal links control', async () => {
    await openWindow({ singleFile: true });

    expect(screen.queryByText('Project tree')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Brain settings' })).toBeNull();
    await userEvent.keyboard('{ControlOrMeta>},{/ControlOrMeta}');
    expect(screen.queryByRole('dialog', { name: 'Brain settings' })).toBeNull();
  });

  test('a single-file browser window can open the palette without a Settings command', async () => {
    await openWindow({ singleFile: true });

    await userEvent.keyboard('{ControlOrMeta>}k{/ControlOrMeta}');
    const palette = page.getByRole('dialog', { name: 'Workspace Command Palette' });
    await expect.element(palette.getByRole('combobox')).toBeVisible();
    expect(palette.getByRole('option', { name: /^Settings\b/ }).query()).toBeNull();
  });

  test('a folder window can open brain settings from the shortcut and the palette', async () => {
    await openWindow({ singleFile: false });

    await userEvent.keyboard('{ControlOrMeta>},{/ControlOrMeta}');
    const settings = page.getByRole('dialog', { name: 'Brain settings' });
    await expect
      .element(settings.getByRole('combobox', { name: 'Broken internal links' }))
      .toBeVisible();
    await settings.getByRole('button', { name: 'Close', exact: true }).click();
    await expect.element(settings).not.toBeInTheDocument();

    await userEvent.keyboard('{ControlOrMeta>}k{/ControlOrMeta}');
    const palette = page.getByRole('dialog', { name: 'Workspace Command Palette' });
    await palette.getByRole('option', { name: /^Settings\b/ }).click();
    await expect
      .element(settings.getByRole('combobox', { name: 'Broken internal links' }))
      .toBeVisible();
  });
});
